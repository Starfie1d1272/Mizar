//! Bounded loopback requests and runtime identity for native Companion callers.
use crate::startup_log::DesktopLog;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Bytes, client::conn::http1, Request, Uri};
use hyper_util::rt::TokioIo;
use std::io::Read;
use std::net::SocketAddr;
use std::time::{Duration, Instant};
use tokio::{net::TcpStream, runtime};

fn io_failure(log: &DesktopLog, phase: &str, error: &std::io::Error, summary: &str) -> String {
    log.event(
        "production_finish",
        "failure",
        Some(&format!(
            "phase={phase}; os_code={:?}; cause={error:?}",
            error.raw_os_error()
        )),
    );
    summary.into()
}
pub(crate) fn request(
    log: &DesktopLog,
    method: &str,
    path: &str,
    body: &str,
    deadline: Instant,
) -> Result<(u16, serde_json::Value), String> {
    request_with_identity(log, method, path, body, deadline, None)
}

fn request_failure(token: Option<&str>, production_summary: &'static str) -> &'static str {
    if token.is_some() {
        "本场收尾请求未完成。请重试；再次失败时查看诊断。"
    } else {
        production_summary
    }
}

const RESPONSE_LIMIT: usize = 64 * 1024;
const COMPANION_ADDRESS: SocketAddr = SocketAddr::V4(std::net::SocketAddrV4::new(
    std::net::Ipv4Addr::LOCALHOST,
    3000,
));
const INVALID_RESPONSE: &str =
    "收尾服务响应无法解析，游戏和备份仍保留。请查看诊断，处理后再次退出。";

pub(crate) fn request_with_identity(
    log: &DesktopLog,
    method: &str,
    path: &str,
    body: &str,
    deadline: Instant,
    token: Option<&str>,
) -> Result<(u16, serde_json::Value), String> {
    run_exchange(log, COMPANION_ADDRESS, method, path, body, deadline, token)
}

fn run_exchange(
    log: &DesktopLog,
    address: SocketAddr,
    method: &str,
    path: &str,
    body: &str,
    deadline: Instant,
    token: Option<&str>,
) -> Result<(u16, serde_json::Value), String> {
    let execute = || {
        // No pooling, proxy or redirect support. A connection belongs to exactly
        // this call and the caller's absolute deadline, including the response body.
        let runtime = runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(|error| {
                io_failure(
                    log,
                    "http_runtime",
                    &error,
                    request_failure(token, INVALID_RESPONSE),
                )
            })?;
        runtime.block_on(exchange(log, address, method, path, body, deadline, token))
    };
    if runtime::Handle::try_current().is_ok() {
        // Some native callers execute on the Tauri async runtime (including its
        // blocking workers). A nested block_on there may panic or deadlock.
        // Keep the public synchronous contract using a joined, short-lived thread.
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .spawn_scoped(scope, execute)
                .map_err(|error| {
                    io_failure(
                        log,
                        "http_thread",
                        &error,
                        request_failure(token, INVALID_RESPONSE),
                    )
                })?
                .join()
                .map_err(|_| request_failure(token, INVALID_RESPONSE).to_owned())?
        })
    } else {
        execute()
    }
}

async fn exchange(
    log: &DesktopLog,
    address: SocketAddr,
    method: &str,
    path: &str,
    body: &str,
    deadline: Instant,
    token: Option<&str>,
) -> Result<(u16, serde_json::Value), String> {
    let timed_out = || request_failure(token, "制作收尾超时，请重试。").to_owned();
    let invalid = || request_failure(token, INVALID_RESPONSE).to_owned();
    if deadline <= Instant::now() {
        return Err(timed_out());
    }
    // Only an origin-form request target is accepted, even though the TCP peer
    // is fixed. The private header cannot be sent to a redirected authority.
    let uri: Uri = path.parse().map_err(|_| invalid())?;
    if !path.starts_with('/')
        || path.starts_with("//")
        || uri.scheme().is_some()
        || uri.authority().is_some()
    {
        return Err(invalid());
    }
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "127.0.0.1:3000")
        .header("content-type", "application/json")
        .header("connection", "close");
    request = match token {
        Some(token) => request.header("x-runtime-token", token),
        None => request.header("origin", "http://127.0.0.1:3000"),
    };
    let request = request
        .body(Full::new(Bytes::copy_from_slice(body.as_bytes())))
        .map_err(|_| invalid())?;
    let exchange = async {
        let connect_deadline = deadline.min(Instant::now() + Duration::from_secs(1));
        let stream = tokio::time::timeout_at(connect_deadline.into(), TcpStream::connect(address))
            .await
            .map_err(|_| timed_out())?
            .map_err(|error| {
                io_failure(
                    log,
                    "tcp_connect",
                    &error,
                    request_failure(token, "无法连接制作服务，游戏与备份仍保留。"),
                )
            })?;
        let (mut sender, connection) = http1::Builder::new()
            .max_buf_size(RESPONSE_LIMIT)
            .max_header_size(RESPONSE_LIMIT)
            .handshake(TokioIo::new(stream))
            .await
            .map_err(|_| invalid())?;
        let _connection = tokio::spawn(connection);
        let response = sender.send_request(request).await.map_err(|error| {
            // Hyper may expose request/header values in diagnostic causes.
            // Classify without logging input, private headers or response bytes.
            log.event(
                "production_finish",
                "failure",
                Some(&format!(
                    "phase=http_response; parse={}; incomplete={}; timeout={}",
                    error.is_parse(),
                    error.is_incomplete_message(),
                    error.is_timeout()
                )),
            );
            invalid()
        })?;
        let status = response.status().as_u16();
        let payload = Limited::new(response.into_body(), RESPONSE_LIMIT)
            .collect()
            .await
            .map_err(|_| {
                log.event(
                    "production_finish",
                    "failure",
                    Some("phase=http_body; incomplete_or_too_large"),
                );
                invalid()
            })?
            .to_bytes();
        let value = serde_json::from_slice(&payload).map_err(|error: serde_json::Error| {
            log.event(
                "production_finish",
                "failure",
                Some(&format!(
                    "phase=response_json; category={:?}; line={}; column={}",
                    error.classify(),
                    error.line(),
                    error.column()
                )),
            );
            invalid()
        })?;
        Ok((status, value))
    };
    tokio::time::timeout_at(deadline.into(), exchange)
        .await
        .map_err(|_| timed_out())?
}

pub(crate) fn private_json(
    log: &DesktopLog,
    method: &str,
    path: &str,
    body: &serde_json::Value,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let token = runtime_token(log)?;
    let payload = if method == "GET" {
        String::new()
    } else {
        body.to_string()
    };
    let (status, value) = request_with_identity(
        log,
        method,
        path,
        &payload,
        Instant::now() + timeout,
        Some(&token),
    )?;
    if status != 200 {
        return Err(value["message"]
            .as_str()
            .unwrap_or("本地服务未确认操作，请重试。")
            .to_owned());
    }
    Ok(value)
}

pub(crate) fn runtime_token(log: &DesktopLog) -> Result<String, String> {
    let failure = "本地服务身份校验失败。请重新打开 Mizar；再次失败时查看诊断。";
    let file = std::fs::File::open(log.state_root.join("data/runtime.json"))
        .map_err(|error| io_failure(log, "runtime_read", &error, failure))?;
    let mut bytes = Vec::new();
    file.take(64 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| io_failure(log, "runtime_read", &error, failure))?;
    if bytes.len() > 64 * 1024 {
        log.event(
            "production_finish",
            "failure",
            Some("phase=runtime_read; size_limit_exceeded"),
        );
        return Err(failure.into());
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|error| {
        // Never format JSON errors with input values or include the private state.
        log.event(
            "production_finish",
            "failure",
            Some(&format!(
                "phase=runtime_json; category={:?}; line={}; column={}",
                error.classify(),
                error.line(),
                error.column()
            )),
        );
        failure
    })?;
    value["controlToken"]
        .as_str()
        .filter(|token| token.len() == 64 && token.bytes().all(|c| c.is_ascii_hexdigit()))
        .map(str::to_owned)
        .ok_or_else(|| {
            log.event(
                "production_finish",
                "failure",
                Some("phase=runtime_identity; invalid_token_shape"),
            );
            failure.into()
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener, thread};

    #[test]
    fn loopback_transport_has_private_identity_bounded_body_and_total_deadline() {
        let state = std::env::temp_dir().join(format!(
            "mizar-http-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let log = DesktopLog::new(&state, Some(state.clone())).unwrap();
        let token = "a".repeat(64);
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let expected_token = token.clone();
        let server = thread::spawn(move || {
            for i in 0..4 {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut bytes = Vec::new();
                // The fixture only inspects request headers; production uses Hyper.
                while !bytes.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                }
                let headers = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
                if i == 0 {
                    assert!(headers.contains(&format!("x-runtime-token: {expected_token}")));
                    assert!(!headers.contains("origin:"));
                    // A redirect response is returned to the caller, never followed.
                    socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/private\r\nContent-Length: 2\r\n\r\n{}").unwrap();
                } else if i == 1 {
                    assert!(headers.contains("origin: http://127.0.0.1:3000"));
                    assert!(!headers.contains("x-runtime-token:"));
                    socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n").unwrap();
                } else if i == 2 {
                    socket
                        .write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                                RESPONSE_LIMIT + 1
                            )
                            .as_bytes(),
                        )
                        .unwrap();
                    let _ = socket.write_all(&vec![b' '; RESPONSE_LIMIT + 1]);
                } else {
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{")
                        .unwrap();
                    thread::sleep(Duration::from_millis(500));
                    let _ = socket.write_all(b"}");
                }
            }
        });
        let deadline = || Instant::now() + Duration::from_secs(3);
        let outer = runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let redirect = outer
            .block_on(async {
                run_exchange(
                    &log,
                    address,
                    "GET",
                    "/private",
                    "",
                    deadline(),
                    Some(&token),
                )
            })
            .unwrap();
        assert_eq!(redirect.0, 302);
        let chunked = run_exchange(&log, address, "GET", "/public", "", deadline(), None).unwrap();
        assert_eq!(chunked, (200, serde_json::json!({})));
        assert!(run_exchange(&log, address, "GET", "/large", "", deadline(), None).is_err());
        let before = Instant::now();
        assert!(run_exchange(
            &log,
            address,
            "GET",
            "/slow",
            "",
            before + Duration::from_millis(150),
            None
        )
        .is_err());
        assert!(before.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
        drop(log);
        let _ = std::fs::remove_dir_all(state);
    }
}
