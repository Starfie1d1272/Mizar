use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

thread_local! { static TASK_CONTEXT: std::cell::RefCell<Value> = const { std::cell::RefCell::new(Value::Null) }; }
struct TaskContextGuard(Value);
impl Drop for TaskContextGuard {
    fn drop(&mut self) {
        TASK_CONTEXT.with(|slot| {
            slot.replace(self.0.take());
        });
    }
}
fn diagnostic_uuid(value: Option<&str>) -> Option<&str> {
    value.filter(|text| {
        text.len() == 36
            && text.bytes().enumerate().all(|(i, byte)| {
                if [8, 13, 18, 23].contains(&i) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
    })
}
fn uuid_v4(seed: &str) -> String {
    use sha2::{Digest, Sha256};
    let entropy = format!("{:x}", Sha256::digest(seed.as_bytes()));
    format!(
        "{}-{}-4{}-8{}-{}",
        &entropy[..8],
        &entropy[8..12],
        &entropy[13..16],
        &entropy[17..20],
        &entropy[20..32]
    )
}
pub const LOG_LIMIT: u64 = 5 * 1024 * 1024;
const TOTAL_LIMIT: u64 = 25 * 1024 * 1024;
#[derive(Clone)]
pub struct DesktopLog {
    inner: Arc<Mutex<LogFile>>,
    started: Instant,
    pub directory: PathBuf,
    pub state_root: PathBuf,
    pub session_id: String,
}
struct LogFile {
    directory: PathBuf,
    identity: Value,
    sequence: u64,
    rotations: u64,
    desktop: Option<(String, BufWriter<File>, u64)>,
    document: Option<(String, BufWriter<File>, u64)>,
}
impl Drop for LogFile {
    fn drop(&mut self) {
        if let Some((_, file, _)) = &mut self.desktop {
            let _ = file.flush();
        }
        if let Some((_, file, _)) = &mut self.document {
            let _ = file.flush();
        }
    }
}
fn normalized(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                output.pop();
            }
            other => output.push(other.as_os_str()),
        }
    }
    output
}

fn is_payload(state: &Path, payload: &Path) -> bool {
    // The product is Windows-only; case differences must not bypass the payload boundary.
    let state = state.to_string_lossy().to_lowercase();
    let payload = payload.to_string_lossy().to_lowercase();
    state == payload || state.starts_with(&format!("{payload}{}", std::path::MAIN_SEPARATOR))
}

pub fn writable_root(root: &Path, override_path: Option<PathBuf>) -> io::Result<PathBuf> {
    let default = if let Some(path) = override_path {
        path
    } else if root.join("installed.flag").is_file() {
        PathBuf::from(
            std::env::var_os("LOCALAPPDATA")
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "用户数据目录不可用。"))?,
        )
        .join("Mizar")
    } else {
        root.join("state")
    };
    let state = normalized(&default);
    if !state.is_absolute() || is_payload(&state, &normalized(&root.join("resources"))) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "运行数据目录必须是程序资源目录以外的绝对路径。",
        ));
    }
    fs::create_dir_all(&state)?;
    let state = state.canonicalize()?;
    if let Ok(payload) = root.join("resources").canonicalize() {
        if is_payload(&state, &payload) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "运行数据目录不能位于程序资源目录内。",
            ));
        }
    }
    Ok(state)
}

fn credential_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    [
        "password",
        "passwd",
        "token",
        "secret",
        "credential",
        "authorization",
        "cookie",
        "streamkey",
        "apikey",
    ]
    .iter()
    .any(|word| key.contains(word))
}

/// Preserve technical context while removing credentials embedded in text.
pub(crate) fn redact_text(text: &str) -> String {
    use regex::Regex;
    use std::sync::LazyLock;
    static BEARER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)\b(Bearer|Basic)\s+[^\s\"',}]+"#).unwrap());
    static COOKIE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?im)(\b(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n]*").unwrap());
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)\b((?:[a-z0-9_-]*(?:password|passwd|token|secret|credential)|authorization|cookie|set-cookie|api[_-]?key|stream[_-]?key|ticket)[\"']?\s*[:=]\s*)(?:\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'|[^\s,;}&?#]+)"#).unwrap()
    });
    static USERINFO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)([a-z][a-z0-9+.-]{0,31}://)[^/\s\"'<>@]+@"#).unwrap());
    static RTMP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(rtmps?://[^/\s\"'<>]+/(?:[^/\s\"'<>]+/)+)[^/\s\"'<>?#]+"#).unwrap()
    });
    static LOGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"rh_mizar_[a-zA-Z0-9_-]+").unwrap());
    let text = BEARER.replace_all(text, "$1 [redacted]");
    let text = COOKIE.replace_all(&text, "$1[redacted]");
    let text = FIELD.replace_all(&text, "$1[redacted]");
    let text = USERINFO.replace_all(&text, "$1[redacted]@");
    let text = RTMP.replace_all(&text, "$1[redacted]");
    LOGIN.replace_all(&text, "[redacted]").into_owned()
}

fn redact_value(value: Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields
                .into_iter()
                .map(|(key, value)| {
                    let value = if credential_key(&key) {
                        json!("[redacted]")
                    } else {
                        redact_value(value)
                    };
                    (key, value)
                })
                .collect(),
        ),
        Value::Array(fields) => Value::Array(fields.into_iter().map(redact_value).collect()),
        Value::String(text) if text.starts_with("http://") || text.starts_with("https://") => {
            if let Some((path, query)) = text.split_once('?') {
                let query = query
                    .split('&')
                    .map(|part| {
                        if let Some((key, value)) = part.split_once('=') {
                            format!(
                                "{key}={}",
                                if credential_key(key) || ["code", "key", "auth"].contains(&key) {
                                    "[redacted]"
                                } else {
                                    value
                                }
                            )
                        } else {
                            part.to_owned()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("&");
                json!(redact_text(&format!("{path}?{query}")))
            } else {
                json!(redact_text(&text))
            }
        }
        Value::String(text) => json!(redact_text(&text)),
        other => other,
    }
}

impl DesktopLog {
    pub fn new(root: &Path, state_override: Option<PathBuf>) -> io::Result<Self> {
        let state_root = writable_root(root, state_override)?;
        let directory = state_root.join("logs");
        fs::create_dir_all(&directory)?;
        let _ = fs::remove_dir_all(directory.join("host-pins"));
        let _ = fs::remove_file(directory.join("host-retention.ndjson"));
        let ticks = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let session_id = uuid_v4(&format!("{ticks}:{}", std::process::id()));
        let artifact: Value = fs::read(root.join("resources/metadata/artifact.json"))
            .ok()
            .filter(|v| v.len() <= 32768)
            .and_then(|v| serde_json::from_slice(&v).ok())
            .unwrap_or(Value::Null);
        let identity = json!({"schemaVersion":1,"startupSessionId":session_id,"appVersion":env!("CARGO_PKG_VERSION"),"gitSha":artifact["gitSha"],"artifactSha256":artifact["artifactSha256"],"os":std::env::consts::OS,"arch":std::env::consts::ARCH,"pid":std::process::id()});
        let mut state = LogFile {
            directory: directory.clone(),
            identity,
            sequence: 0,
            rotations: 0,
            desktop: None,
            document: None,
        };
        if let Err(error) = Self::prune(&mut state, 0) {
            eprintln!("桌面日志清理失败，继续启动：{error}");
        }
        let log = Self {
            inner: Arc::new(Mutex::new(state)),
            started: Instant::now(),
            directory,
            state_root,
            session_id,
        };
        log.event("process_start", "success", None);
        Ok(log)
    }
    fn prune(log: &mut LogFile, incoming: u64) -> io::Result<()> {
        if let Some((_, writer, _)) = &mut log.desktop {
            writer.flush()?;
        }
        if let Some((_, writer, _)) = &mut log.document {
            writer.flush()?;
        }
        let mut files = Vec::new();
        for entry in fs::read_dir(&log.directory)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !(name.starts_with("desktop-") || name.starts_with("document-"))
                || !name.ends_with(".ndjson")
            {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_file() {
                files.push((
                    metadata.modified().unwrap_or(UNIX_EPOCH),
                    name,
                    metadata.len(),
                ));
            }
        }
        files.sort();
        let mut total: u64 = files.iter().map(|v| v.2).sum();
        for (_, name, size) in files {
            if total + incoming <= TOTAL_LIMIT && size <= LOG_LIMIT {
                continue;
            }
            if log.desktop.as_ref().is_some_and(|v| v.0 == name) {
                log.desktop = None;
            }
            if log.document.as_ref().is_some_and(|v| v.0 == name) {
                log.document = None;
            }
            match fs::remove_file(log.directory.join(&name)) {
                Ok(()) => total = total.saturating_sub(size),
                Err(error) => eprintln!("桌面日志旧文件 {name} 删除失败，已跳过：{error}"),
            }
        }
        if total + incoming > TOTAL_LIMIT {
            return Err(io::Error::other("桌面日志目录超出容量预算，已跳过本次写入"));
        }
        Ok(())
    }
    fn append(log: &mut LogFile, document: bool, bytes: &[u8], flush: bool) -> io::Result<()> {
        if bytes.len() as u64 > LOG_LIMIT {
            return Err(io::Error::other("diagnostic event too large"));
        }
        let rotate = if document {
            &log.document
        } else {
            &log.desktop
        }
        .as_ref()
        .is_none_or(|(_, _, size)| *size + bytes.len() as u64 > LOG_LIMIT);
        if rotate {
            if document {
                log.document = None;
            } else {
                log.desktop = None;
            }
            Self::prune(log, LOG_LIMIT)?;
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            log.rotations += 1;
            let name = format!(
                "{}-{}.ndjson",
                if document { "document" } else { "desktop" },
                uuid_v4(&format!(
                    "{stamp}:{}:{}:{document}",
                    std::process::id(),
                    log.rotations
                ))
            );
            let writer = BufWriter::new(
                OpenOptions::new()
                    .create_new(true)
                    .append(true)
                    .open(log.directory.join(&name))?,
            );
            if document {
                log.document = Some((name, writer, 0));
            } else {
                log.desktop = Some((name, writer, 0));
            }
        }
        let (_, writer, size) = if document {
            log.document.as_mut()
        } else {
            log.desktop.as_mut()
        }
        .unwrap();
        writer.write_all(bytes)?;
        *size += bytes.len() as u64;
        if flush {
            writer.flush()?;
        }
        Ok(())
    }
    pub fn committed_event(
        &self,
        stage: &str,
        result: &str,
        detail: Option<&str>,
    ) -> io::Result<()> {
        self.write_event(stage, result, detail, true)
    }
    fn write_event(
        &self,
        stage: &str,
        result: &str,
        detail: Option<&str>,
        flush: bool,
    ) -> io::Result<()> {
        let mut log = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("desktop log unavailable"))?;
        log.sequence += 1;
        let time = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let evidence = detail
            .map(|text| {
                serde_json::from_str::<Value>(text)
                    .map(redact_value)
                    .unwrap_or_else(|_| json!({"text":redact_text(text)}))
            })
            .unwrap_or(Value::Null);
        let mut entry = log.identity.clone();
        entry["schema"] = json!("mizar-diagnostic-event/2");
        entry["producerKind"] = json!("host");
        entry["producerRunId"] = json!(self.session_id);
        entry["sequence"] = json!(log.sequence);
        entry["eventId"] = json!(format!("{}:{}", self.session_id, log.sequence));
        entry["kind"] = json!(stage);
        entry["stage"] = json!(stage);
        entry["result"] = json!(result);
        entry["time"] = json!(time);
        entry["observedAt"] = json!(time);
        entry["recordedAt"] = json!(time);
        entry["monotonicMs"] = json!(self.started.elapsed().as_millis());
        entry["evidence"] = evidence;
        TASK_CONTEXT.with(|slot| {
            if let Value::Object(context) = &*slot.borrow() {
                for (key, value) in context {
                    entry[key] = value.clone();
                }
            }
        });
        let mut bytes = serde_json::to_vec(&entry)?;
        bytes.push(b'\n');
        Self::append(&mut log, false, &bytes, flush)
    }
    pub fn persist_document_events(&self, events: &[Value]) -> Result<Value, String> {
        if events.is_empty()
            || events.len() > 64
            || serde_json::to_vec(events).map_err(|e| e.to_string())?.len() > 256 * 1024
        {
            return Err("诊断交接批次超出限制。".into());
        }
        let mut ids = Vec::new();
        let mut bytes = Vec::new();
        for event in events {
            let run =
                diagnostic_uuid(event["producerRunId"].as_str()).ok_or("诊断文档身份无效。")?;
            let sequence = event["sequence"]
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or("诊断序号无效。")?;
            let id = format!("{run}:{sequence}");
            if event["schema"] != "mizar-diagnostic-event/2"
                || event["producerKind"] != "document"
                || event["eventId"] != id
                || !event["coverage"].is_object()
                || !event["evidence"].is_object()
            {
                return Err("诊断信封无效。".into());
            }
            serde_json::to_writer(&mut bytes, &redact_value(event.clone()))
                .map_err(|e| e.to_string())?;
            bytes.push(b'\n');
            ids.push(id);
        }
        let mut log = self.inner.lock().map_err(|_| "诊断写入暂不可用。")?;
        Self::append(&mut log, true, &bytes, true).map_err(|e| e.to_string())?;
        if let Some((_, writer, _)) = &mut log.desktop {
            writer.flush().map_err(|e| e.to_string())?;
        }
        Ok(json!({"eventIds":ids}))
    }
    pub fn with_task<T>(
        &self,
        task_id: Option<&str>,
        operation_id: Option<&str>,
        trigger: Option<&str>,
        run: impl FnOnce() -> T,
    ) -> T {
        self.with_task_attempt(task_id, operation_id, None, None, trigger, run)
    }

    pub fn with_task_attempt<T>(
        &self,
        task_id: Option<&str>,
        operation_id: Option<&str>,
        parent_operation_id: Option<&str>,
        attempt_id: Option<&str>,
        trigger: Option<&str>,
        run: impl FnOnce() -> T,
    ) -> T {
        let task_id = diagnostic_uuid(task_id);
        let context = json!({"taskId":task_id,"operationId":diagnostic_uuid(operation_id),"parentOperationId":diagnostic_uuid(parent_operation_id),"attemptId":diagnostic_uuid(attempt_id),"trigger":if task_id.is_some() { match trigger { Some("user") => "user", Some("system") => "system", _ => "unattributed" } } else {"unattributed"}});
        let _guard = TaskContextGuard(TASK_CONTEXT.with(|slot| slot.replace(context)));
        run()
    }

    /// Add a synchronous child attempt while preserving the current task and operation.
    pub fn with_attempt<T>(&self, attempt_id: Option<&str>, run: impl FnOnce() -> T) -> T {
        let mut context = TASK_CONTEXT.with(|slot| slot.borrow().clone());
        if !context.is_object() {
            context = json!({});
        }
        context["attemptId"] = json!(diagnostic_uuid(attempt_id));
        let _guard = TaskContextGuard(TASK_CONTEXT.with(|slot| slot.replace(context)));
        run()
    }

    pub fn event(&self, stage: &str, result: &str, detail: Option<&str>) {
        if let Err(error) = self.write_event(stage, result, detail, false) {
            eprintln!("桌面日志写入失败：{error}");
        }
    }
    pub fn step<T, E: std::fmt::Display + std::fmt::Debug>(
        &self,
        stage: &str,
        operation: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, String> {
        self.event(stage, "begin", None);
        match operation() {
            Ok(value) => {
                self.event(stage, "success", None);
                Ok(value)
            }
            Err(error) => {
                let message = format!("{error}\n{error:?}");
                self.event(stage, "failure", Some(&message));
                Err(error.to_string())
            }
        }
    }

    pub fn preserve_error<E: std::fmt::Debug, T>(
        &self,
        command: &str,
        operation_id: Option<&str>,
        error: &E,
        friendly: T,
    ) -> T {
        self.event(
            "native_error",
            "failure",
            Some(
                &json!({"command":command,"operationId":operation_id,"cause":format!("{error:?}")})
                    .to_string(),
            ),
        );
        friendly
    }

    pub fn native_outcome<T: std::fmt::Debug, E: std::fmt::Debug>(
        &self,
        command: &str,
        operation_id: Option<&str>,
        result: &Result<T, E>,
    ) {
        self.event("native_command", if result.is_ok() { "success" } else { "failure" }, Some(&json!({"command":command,"operationId":operation_id,"outcome":format!("{result:?}")}).to_string()));
    }

    pub fn flush(&self) {
        if let Ok(mut log) = self.inner.lock() {
            if let Some((_, writer, _)) = &mut log.desktop {
                let _ = writer.flush();
            }
            if let Some((_, writer, _)) = &mut log.document {
                let _ = writer.flush();
            }
        }
    }
    pub fn install_panic_hook(&self) {
        let logger = self.clone();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let unlocked = if let Ok(mut log) = logger.inner.try_lock() {
                if let Some((_, writer, _)) = &mut log.desktop {
                    let _ = writer.flush();
                }
                if let Some((_, writer, _)) = &mut log.document {
                    let _ = writer.flush();
                }
                true
            } else {
                false
            };
            if unlocked {
                let _ = logger.write_event(
                    "panic",
                    "failure",
                    Some(&format!(
                        "{info}\n{}",
                        std::backtrace::Backtrace::force_capture()
                    )),
                    true,
                );
            }
            previous(info);
        }));
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logs_keep_the_native_input_contract() -> io::Result<()> {
        let root = std::env::temp_dir().join(format!(
            "mizar-startup-log-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&root)?;
        let log = DesktopLog::new(&root, Some(root.join("state")))?;
        log.committed_event("probe", "success", None)?;
        let run = log.session_id.clone();
        log.persist_document_events(&[json!({
            "schema": "mizar-diagnostic-event/2",
            "producerKind": "document",
            "producerRunId": run,
            "sequence": 1,
            "eventId": format!("{run}:1"),
            "coverage": {},
            "evidence": {}
        })])
        .map_err(io::Error::other)?;
        log.flush();
        let directory = log.directory.clone();
        let mut seen = 0;
        for entry in fs::read_dir(&directory)? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            let Some(id) = name
                .strip_prefix("desktop-")
                .or_else(|| name.strip_prefix("document-"))
                .and_then(|rest| rest.strip_suffix(".ndjson"))
            else {
                continue;
            };
            assert!(diagnostic_uuid(Some(id)).is_some(), "{name}");
            if name.starts_with("desktop-") {
                let text = fs::read_to_string(directory.join(&name))?;
                let first: Value = serde_json::from_str(text.lines().next().unwrap())?;
                assert_eq!(first["schemaVersion"], 1);
                assert_eq!(first["time"], first["observedAt"]);
                assert!(
                    chrono::DateTime::parse_from_rfc3339(first["time"].as_str().unwrap()).is_ok()
                );
            }
            seen += 1;
        }
        assert_eq!(seen, 2);
        drop(log);
        fs::remove_dir_all(root)
    }
}
