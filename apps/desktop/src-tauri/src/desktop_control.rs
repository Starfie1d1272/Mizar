//! Private, process-lifetime native control endpoint. It does not own production state.
use crate::{cs2_host, gsi_host, preparation_gate, startup_log::DesktopLog};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{convert::Infallible, io, net::TcpListener, sync::Arc, time::Duration};
use tauri::Manager;
use tokio::{
    sync::{oneshot, Semaphore},
    task::JoinHandle,
};

const BODY_LIMIT: usize = 4096;

pub(crate) struct DesktopControl {
    listener: TcpListener,
    endpoint: String,
    token: Arc<str>,
}

pub(crate) struct RunningControl {
    stop: Option<oneshot::Sender<()>>,
    tasks: Option<JoinHandle<()>>,
}

impl Drop for RunningControl {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(tasks) = self.tasks.take() {
            tasks.abort();
        }
    }
}

impl DesktopControl {
    pub(crate) fn bind() -> Result<Self, String> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .map_err(|error| format!("无法建立本机桌面控制接口：{error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let mut token = [0u8; 32];
        getrandom::fill(&mut token).map_err(|_| "无法生成本机桌面控制身份。")?;
        let token = token
            .into_iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
            .into();
        Ok(Self {
            listener,
            endpoint: format!("127.0.0.1:{port}"),
            token,
        })
    }

    pub(crate) fn configure_child(&self, command: &mut std::process::Command) {
        command
            .env("MIZAR_NATIVE_CONTROL_ADDRESS", &self.endpoint)
            .env("MIZAR_NATIVE_CONTROL_TOKEN", self.token.as_ref());
    }

    pub(crate) fn start(self, app: tauri::AppHandle) -> io::Result<RunningControl> {
        let _runtime = tauri::async_runtime::handle().inner().enter();
        let listener = tokio::net::TcpListener::from_std(self.listener)?;
        let token = self.token;
        let endpoint = self.endpoint;
        let (stop, mut shutdown) = oneshot::channel();
        // A separate cancellation slot is reserved after authentication; ordinary
        // slow operations must not keep cancellation behind a game startup.
        let in_flight = Arc::new(Semaphore::new(8));
        let connections = Arc::new(Semaphore::new(32));
        let tasks = tokio::spawn(async move {
            let mut peers = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    _ = &mut shutdown => break,
                    Some(_) = peers.join_next(), if !peers.is_empty() => {},
                    result = listener.accept() => {
                        let Ok((stream, address)) = result else { break; };
                        if !address.ip().is_loopback() { continue; }
                        let Ok(connection) = connections.clone().try_acquire_owned() else { continue; };
                        let app = app.clone();
                        let token = token.clone();
                        let endpoint = endpoint.clone();
                        let in_flight = in_flight.clone();
                        peers.spawn(async move {
                            let _connection = connection;
                            let service = service_fn(|request| handle(request, app.clone(), &token, &endpoint, &in_flight));
                            let _ = http1::Builder::new().keep_alive(false)
                                .timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(2))
                                .max_headers(16)
                                .serve_connection(TokioIo::new(stream), service).await;
                        });
                    }
                }
            }
        });
        Ok(RunningControl {
            stop: Some(stop),
            tasks: Some(tasks),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preparation {
    id: String,
    revision: Option<String>,
    preserve: Option<bool>,
    resume: Option<bool>,
    external_pid: Option<u32>,
    external_created: Option<String>,
    executable: Option<String>,
}

fn authorized(request: &Request<Incoming>, token: &str, endpoint: &str) -> bool {
    request
        .headers()
        .get("host")
        .is_some_and(|value| value.as_bytes() == endpoint.as_bytes())
        && !request.headers().contains_key("origin")
        && !request.headers().contains_key("sec-fetch-site")
        && request
            .headers()
            .get("x-mizar-native-control")
            .is_some_and(|value| {
                value.as_bytes().len() == token.len()
                    && value
                        .as_bytes()
                        .iter()
                        .zip(token.bytes())
                        .fold(0u8, |state, (actual, expected)| state | (actual ^ expected))
                        == 0
            })
}

fn response(status: StatusCode, value: Value) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("cache-control", "no-store")
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(value.to_string())))
        .expect("fixed headers")
}

fn string_error(value: impl std::fmt::Display) -> String {
    value.to_string()
}
fn json_result(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(string_error)
}

async fn handle(
    request: Request<Incoming>,
    app: tauri::AppHandle,
    token: &str,
    endpoint: &str,
    in_flight: &Arc<Semaphore>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    if !authorized(&request, token, endpoint) {
        return Ok(response(
            StatusCode::FORBIDDEN,
            json!({"error":"native_control_denied"}),
        ));
    }
    let route = request.uri().path().to_owned();
    if request.method() != Method::POST
        || request.uri().query().is_some()
        || !matches!(
            route.as_str(),
            "/preparation/game"
                | "/preparation/game-status"
                | "/preparation/replace-status"
                | "/preparation/panels"
                | "/preparation/present-game"
                | "/preparation/observer"
                | "/preparation/obs-launch"
                | "/preparation/replace"
                | "/preparation/launch"
                | "/preparation/gsi"
                | "/preparation/gsi-status"
                | "/preparation/camera"
                | "/preparation/cancel"
                | "/workspace/finish"
        )
    {
        return Ok(response(
            StatusCode::NOT_FOUND,
            json!({"error":"not_found"}),
        ));
    }
    let Ok(Ok(body)) = tokio::time::timeout(
        Duration::from_secs(2),
        Limited::new(request.into_body(), BODY_LIMIT).collect(),
    )
    .await
    else {
        return Ok(response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"error":"invalid_request"}),
        ));
    };
    if route == "/workspace/finish" {
        // Separate from preparation capacity: finishing must be available
        // while a native preparation action is still settling.
        let outcome = match serde_json::from_slice(&body.to_bytes()) {
            Ok(input) => crate::production_exit::finish_native_workspace(app, input)
                .await
                .and_then(json_result),
            Err(_) => {
                return Ok(response(
                    StatusCode::BAD_REQUEST,
                    json!({"error":"invalid_request"}),
                ))
            }
        };
        return Ok(match outcome {
            Ok(value) => response(StatusCode::OK, value),
            Err(message) => response(StatusCode::CONFLICT, json!({"message": message})),
        });
    }
    let input: Preparation = match serde_json::from_slice::<Preparation>(&body.to_bytes()) {
        Ok(input)
            if (1..=64).contains(&input.id.len())
                && input
                    .id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') =>
        {
            input
        }
        _ => {
            return Ok(response(
                StatusCode::BAD_REQUEST,
                json!({"error":"invalid_request"}),
            ))
        }
    };
    if route == "/preparation/cancel" {
        // Fence the commit immediately. Cleanup is performed by the owner only
        // after its in-flight native operation is settled.
        return Ok(
            match preparation_gate::cancel_preparation(&app, &input.id) {
                Ok(()) => response(StatusCode::OK, Value::Null),
                Err(message) => response(StatusCode::CONFLICT, json!({"message":message})),
            },
        );
    }
    let Ok(_slot) = in_flight.try_acquire() else {
        return Ok(response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error":"native_control_busy"}),
        ));
    };
    let outcome = execute(&route, app, input).await;
    Ok(match outcome {
        Ok(value) => response(StatusCode::OK, value),
        Err(message) => response(StatusCode::CONFLICT, json!({"message": message})),
    })
}

async fn execute(route: &str, app: tauri::AppHandle, input: Preparation) -> Result<Value, String> {
    let id = input.id;
    preparation_gate::check_preparation(&app, Some(&id))?;
    let get_revision = || {
        input
            .revision
            .clone()
            .ok_or("准备状态已变化，请重试。".to_owned())
    };
    match route {
        "/preparation/panels" => {
            crate::workspace_presentation::panels(app, id).await?;
            Ok(Value::Null)
        }
        "/preparation/present-game" => {
            let epoch = app
                .state::<crate::host_state::HostState>()
                .entry_panel
                .lock()
                .map_err(|_| "工作台窗口状态不可用。")?
                .as_ref()
                .filter(|(owner, _)| owner == &id)
                .map(|(_, epoch)| *epoch);
            if let Some(epoch) = epoch {
                crate::workspace_presentation::finish_preparation(app, id, epoch).await?;
            }
            Ok(Value::Null)
        }
        "/preparation/observer" => {
            crate::observer_workspace::start_prepared(app, id, get_revision()?).await
        }
        "/preparation/game" => cs2_host::status(app).await,
        "/preparation/game-status" => cs2_host::preparation_status(app, id).await,
        "/preparation/replace-status" => cs2_host::preflight(app).await,
        "/preparation/obs-launch" => {
            let path = input.executable.ok_or("未找到 OBS 可执行文件。")?;
            let log = app.state::<DesktopLog>().inner().clone();
            crate::obs_configuration::launch_managed(path, log, None).await?;
            Ok(Value::Null)
        }
        "/preparation/replace" => {
            let revision = get_revision()?;
            json_result(
                cs2_host::replace(
                    app,
                    input.external_pid,
                    input.external_created,
                    revision,
                    id,
                    None,
                )
                .await?,
            )
        }
        "/preparation/launch" if input.resume.is_some() => {
            cs2_host::launch_mulnx(
                app,
                Some(true),
                input.preserve,
                input.resume.filter(|value| *value),
                Some(id),
                None,
            )
            .await
        }
        "/preparation/launch" => {
            json_result(cs2_host::start(app, input.preserve, Some(id), None, None, None).await?)
        }
        "/preparation/gsi-status" => {
            gsi_host::status(app.state::<DesktopLog>().inner().clone()).await
        }
        "/preparation/gsi" => {
            let log = app.state::<DesktopLog>().inner().clone();
            gsi_host::ensure(app, log, Some(id), None).await
        }
        "/preparation/camera" => cs2_host::begin_camera(app, get_revision()?, id).await,
        _ => Err("桌面准备动作无效。".into()),
    }
}
