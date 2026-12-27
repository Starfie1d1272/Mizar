//! The native host selects the installation and opens the managed upstream launcher.
use crate::companion_http::{request_with_identity, runtime_token};
use crate::{
    cs2_activity, gsi_host::native_status, managed_cs2, powershell, production_exit,
    startup_log::DesktopLog, updates,
};
use serde_json::{json, Value};
use std::os::windows::{ffi::OsStrExt, process::CommandExt};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, MutexGuard, TryLockError},
    time::{Duration, Instant},
};
use tauri::Manager;
static LAUNCH_GATE: Mutex<()> = Mutex::new(());

pub fn cleanup_mulnx(
    log: &DesktopLog,
    cs2: &std::path::Path,
    preparation: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    prepare_mulnx_with_demo(
        log,
        cs2,
        false,
        false,
        None,
        false,
        preparation,
        true,
        None,
        None,
    )
}

pub fn prepare_mulnx_with_demo(
    log: &DesktopLog,
    cs2: &std::path::Path,
    update: bool,
    spectator_cfg: bool,
    demo_cfg: Option<&str>,
    capture_compatibility: bool,
    preparation: Option<serde_json::Value>,
    cleanup: bool,
    window_geometry: Option<crate::cs2_video::VideoSize>,
    console_journal: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let token = runtime_token(log)?;
    // Prewarming/cleanup never enables capture. Only this prepared launch can,
    // and a changed or unreadable consent setting degrades capture alone.
    let console_capture = console_journal.is_some_and(|journal| {
        if journal["consoleDiagnostics"]["version"] != 1 {
            return false;
        }
        match crate::cs2_console::settings(log) {
            Ok(config)
                if config["enabled"] == true
                    && config["generation"] == journal["consoleDiagnostics"]["generation"] =>
            {
                true
            }
            result => {
                log.event(
                    "cs2_console_prepare",
                    "interrupted",
                    Some(
                        &serde_json::json!({
                            "reason":"consent_changed_before_mulnx_launch",
                            "current":format!("{result:?}"),"condebugRequested":false
                        })
                        .to_string(),
                    ),
                );
                false
            }
        }
    });
    let protect_previous_console =
        console_journal.is_some_and(|journal| !journal["consoleDiagnosticsWarning"].is_null());
    log.event("mulnx_prepare_request", "begin", Some(&serde_json::json!({"cs2Path":cs2.to_string_lossy(),"consoleCapture":console_capture,"protectPreviousConsole":protect_previous_console,"update":update,"spectatorCfg":spectator_cfg,"captureCompatibility":capture_compatibility,"cleanup":cleanup}).to_string()));
    let mut body = serde_json::json!({"cs2Path": cs2.to_string_lossy(),"consoleCapture":console_capture,"protectPreviousConsole":protect_previous_console,"update":update,"spectatorCfg":spectator_cfg,"demoCfg":demo_cfg,"captureCompatibility":capture_compatibility,"cleanup":cleanup});
    if let Some(size) = window_geometry {
        body["windowGeometry"] = serde_json::json!({"width":size.width,"height":size.height});
    }
    if let Some(preparation) = preparation {
        body["preparation"] = preparation;
    }
    let body = body.to_string();
    let (code, value) = request_with_identity(
        log,
        "POST",
        "/operator/runtime/mulnx-prepare",
        &body,
        Instant::now() + Duration::from_secs(240),
        Some(&token),
    )?;
    if code != 200 {
        log.event(
            "mulnx_prepare",
            "failure",
            Some(&format!("http={code}; response={value}")),
        );
        return Err(value["message"]
            .as_str()
            .unwrap_or("MulNX 准备失败，请重试。")
            .into());
    }
    Ok(value)
}

// Transient readers must not abort an otherwise valid launch.
// Never resend the launch request while waiting for this process-local state.
fn wait_for_cs2_lock<'a, T>(
    state: &'a Mutex<T>,
    deadline: Instant,
    check: impl Fn() -> Result<(), String>,
) -> Result<MutexGuard<'a, T>, String> {
    loop {
        check()?;
        if Instant::now() >= deadline {
            return Err("CS2 状态等待超时；请检查游戏状态后重试准备。".into());
        }
        match state.try_lock() {
            Ok(value) => return Ok(value),
            Err(TryLockError::Poisoned(_)) => return Err("CS2 状态锁异常，请检查游戏状态。".into()),
            Err(TryLockError::WouldBlock) => {
                std::thread::sleep(
                    Duration::from_millis(50)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
        }
    }
}

#[repr(C)]
struct StartupInfo {
    size: u32,
    reserved: *mut u16,
    desktop: *mut u16,
    title: *mut u16,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_chars: u32,
    y_chars: u32,
    fill: u32,
    flags: u32,
    show: u16,
    reserved_size: u16,
    reserved2: *mut u8,
    stdin: isize,
    stdout: isize,
    stderr: isize,
}
#[repr(C)]
struct ProcessInformation {
    process: isize,
    thread: isize,
    pid: u32,
    tid: u32,
}
#[link(name = "kernel32")]
extern "system" {
    fn CreateProcessW(
        application: *const u16,
        command: *mut u16,
        process_attributes: *const std::ffi::c_void,
        thread_attributes: *const std::ffi::c_void,
        inherit: i32,
        flags: u32,
        environment: *const std::ffi::c_void,
        directory: *const u16,
        startup: *const StartupInfo,
        info: *mut ProcessInformation,
    ) -> i32;
    fn WaitForSingleObject(handle: isize, timeout: u32) -> u32;
    fn CloseHandle(handle: isize) -> i32;
    fn TerminateProcess(handle: isize, exit_code: u32) -> i32;
}
#[link(name = "user32")]
extern "system" {
    fn EnumWindows(callback: unsafe extern "system" fn(isize, isize) -> i32, data: isize) -> i32;
    fn GetWindowThreadProcessId(window: isize, pid: *mut u32) -> u32;
    fn PostMessageW(window: isize, message: u32, wparam: usize, lparam: isize) -> i32;
}
unsafe extern "system" fn close_launcher_window(window: isize, data: isize) -> i32 {
    let mut pid = 0;
    GetWindowThreadProcessId(window, &mut pid);
    if pid == data as u32 {
        PostMessageW(window, 0x0010, 0, 0);
    }
    1
}
pub(crate) struct HiddenLauncher {
    process: isize,
    pid: u32,
    persists_options: bool,
}
impl Drop for HiddenLauncher {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.process);
        }
    }
}
impl HiddenLauncher {
    fn spawn(path: &Path, persists_options: bool) -> std::io::Result<Self> {
        let application: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let directory: Vec<u16> = path
            .parent()
            .ok_or_else(|| std::io::Error::other("launcher directory missing"))?
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let mut command = vec![b'"' as u16];
        command.extend(path.as_os_str().encode_wide());
        command.extend([b'"' as u16, 0]);
        let mut startup: StartupInfo = unsafe { std::mem::zeroed() };
        startup.size = std::mem::size_of::<StartupInfo>() as u32;
        startup.flags = 1; // STARTF_USESHOWWINDOW
        startup.show = 0; // SW_HIDE, consumed by the launcher's first ShowWindow(SW_SHOWDEFAULT).
        let mut info: ProcessInformation = unsafe { std::mem::zeroed() };
        if unsafe {
            CreateProcessW(
                application.as_ptr(),
                command.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                0x08000000,
                std::ptr::null(),
                directory.as_ptr(),
                &startup,
                &mut info,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        unsafe {
            CloseHandle(info.thread);
        }
        Ok(Self {
            process: info.process,
            pid: info.pid,
            persists_options,
        })
    }
    pub(crate) fn settle_options_writer(&self) -> Result<(), String> {
        if self.persists_options {
            // The TakeSense launcher writes its in-memory options back periodically
            // and during shutdown. Reconcile disk only after that writer has exited.
            self.stop()
                .map_err(|_| "TakeSense 启动器未能关闭，启动参数和恢复记录仍保留。".to_string())?;
        }
        Ok(())
    }
    pub(crate) fn pid(&self) -> u32 {
        self.pid
    }
    pub(crate) fn running(&self) -> std::io::Result<bool> {
        match unsafe { WaitForSingleObject(self.process, 0) } {
            0 => Ok(false),
            258 => Ok(true),
            _ => Err(std::io::Error::last_os_error()),
        }
    }
    pub(crate) fn stop(&self) -> std::io::Result<()> {
        if !self.running()? {
            return Ok(());
        }
        unsafe {
            EnumWindows(close_launcher_window, self.pid as isize);
        }
        match unsafe { WaitForSingleObject(self.process, 3000) } {
            0 => return Ok(()),
            258 => (),
            _ => return Err(std::io::Error::last_os_error()),
        }
        if unsafe { TerminateProcess(self.process, 0) } == 0 {
            let error = std::io::Error::last_os_error();
            if self.running()? {
                return Err(error);
            }
        }
        if unsafe { WaitForSingleObject(self.process, 5000) } != 0 {
            return Err(std::io::Error::other("launcher did not exit"));
        }
        Ok(())
    }
}

fn launcher_start_message(error: &std::io::Error) -> &'static str {
    match error.raw_os_error() {
        Some(225 | 226) => "Windows 安全防护阻止启动 MulNX，请核对官方来源并在 Windows 安全中心查看检测记录。处理后重新进入工作台；仍无法使用时，可在设置 → 游戏与观战 → CS2 启动设置中选择标准启动并保存。",
        _ => "MulNX 未能启动。",
    }
}

/// Attachment is an internal continuation of a launch initiated by Mizar.
/// A running game, matching installation or live gateway alone grants no entry.
pub fn verify_managed_launch(
    log: &DesktopLog,
    actual: &Value,
    pid: u32,
    created: u64,
    executable: &Path,
) -> Result<(), String> {
    let denied = "当前 CS2 不是由 Mizar 启动，请先退出游戏，再从 Mizar 打开工作台。";
    let bytes =
        std::fs::read(log.state_root.join("data/mulnx-launch/current.json")).map_err(|_| denied)?;
    let receipt = parse_launch_result(&bytes).map_err(|_| denied)?;
    if receipt["pid"].as_u64() != Some(pid as u64)
        || receipt["created"]
            .as_str()
            .and_then(|value| value.parse::<u64>().ok())
            != Some(created)
    {
        return Err(denied.into());
    }
    validate_game_identity(actual, &receipt, executable).map_err(|_| denied.into())
}

pub fn launch(
    app: &tauri::AppHandle,
    log: &DesktopLog,
    automatic: bool,
    preserve: bool,
    preparation_id: Option<&str>,
) -> Result<Value, String> {
    if !automatic {
        return Err("请从 Mizar 自动启动 MulNX 工作台。".into());
    }
    launch_operation(app, log, true, false, preserve, None, false, preparation_id)
}

/// Only reconcile an existing submitted request; absence never starts a new one.
pub fn resume(
    app: &tauri::AppHandle,
    log: &DesktopLog,
    preparation_id: Option<&str>,
) -> Result<Value, String> {
    let _launch = LAUNCH_GATE
        .try_lock()
        .map_err(|_| "MulNX 正在启动，请稍后重试。")?;
    app.state::<production_exit::ExitGate>().check()?;
    app.state::<updates::PendingUpdate>().check()?;
    let managed = app.state::<Mutex<managed_cs2::ManagedCs2>>();
    Ok(
        resume_pending_launch(log, &managed, None, None, preparation_id)?
            .unwrap_or_else(|| json!({"result":"not-found"})),
    )
}

pub fn resume_demo(
    app: &tauri::AppHandle,
    log: &DesktopLog,
    request_id: &str,
) -> Result<Value, String> {
    let _launch = demo_launch_guard()?;
    app.state::<production_exit::ExitGate>().check()?;
    app.state::<updates::PendingUpdate>().check()?;
    let managed = app.state::<Mutex<managed_cs2::ManagedCs2>>();
    Ok(
        resume_pending_launch(log, &managed, Some(request_id), None, None)?
            .unwrap_or_else(|| json!({"result":"not-found"})),
    )
}

pub fn update(app: &tauri::AppHandle, log: &DesktopLog) -> Result<Value, String> {
    launch_operation(app, log, false, true, false, None, false, None)
}

pub fn demo_launch_guard() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    LAUNCH_GATE
        .try_lock()
        .map_err(|_| "MulNX 正在启动，请等待本次操作完成。".into())
}

pub fn launch_demo(
    app: &tauri::AppHandle,
    log: &DesktopLog,
    path: &Path,
    request_id: &str,
    preserve: bool,
    _guard: &std::sync::MutexGuard<'static, ()>,
) -> Result<Value, String> {
    launch_operation(
        app,
        log,
        true,
        false,
        preserve,
        Some((path, request_id)),
        true,
        None,
    )
}

fn prepare_launcher(
    log: &DesktopLog,
    executable: &Path,
    update: bool,
    spectator_cfg: bool,
    demo_cfg: Option<&str>,
    capture_compatibility: bool,
    preparation_id: Option<&str>,
    window_geometry: Option<crate::cs2_video::VideoSize>,
    console_journal: Option<&Value>,
) -> Result<Value, String> {
    let preparation = preparation_id
        .map(|id| crate::preparation_evidence::mulnx_context(log, id))
        .transpose()?;
    prepare_mulnx_with_demo(
        log,
        executable,
        update,
        spectator_cfg,
        demo_cfg,
        capture_compatibility,
        preparation,
        false,
        window_geometry,
        console_journal,
    )
}

fn launch_operation(
    app: &tauri::AppHandle,
    log: &DesktopLog,
    automatic: bool,
    update_only: bool,
    preserve: bool,
    demo: Option<(&Path, &str)>,
    guarded: bool,
    preparation_id: Option<&str>,
) -> Result<Value, String> {
    let gate = app.state::<crate::preparation_gate::PreparationGate>();
    let exit_ticket = match preparation_id {
        Some(id) => crate::preparation_gate::preparation_ticket(app, id)?,
        None => app
            .state::<production_exit::ExitGate>()
            .presentation_ticket()?,
    };
    let verify_exit = || {
        app.state::<production_exit::ExitGate>()
            .check_ticket(exit_ticket)
    };
    let guard = crate::preparation_gate::PreparationGuard {
        gate: Some(gate.inner()),
        id: preparation_id,
        verify: preparation_id.map(|_| &verify_exit as &dyn Fn() -> Result<(), String>),
        exit: preparation_id.map(|_| {
            (
                app.state::<production_exit::ExitGate>().inner(),
                exit_ticket,
            )
        }),
    };
    guard.check()?;
    let _launch = if guarded {
        None
    } else {
        Some(demo_launch_guard()?)
    };
    app.state::<production_exit::ExitGate>().check()?;
    app.state::<updates::PendingUpdate>().check()?;
    let managed = app.state::<Mutex<managed_cs2::ManagedCs2>>();
    let lock_for_launch = || {
        wait_for_cs2_lock(&managed, Instant::now() + Duration::from_secs(5), || {
            guard.check()?;
            verify_exit()
        })
    };
    let no_game = || -> Result<(), String> {
        let cs2 = lock_for_launch()?;
        let status = cs2.mulnx_handoff_status()?;
        if !status["processes"]
            .as_array()
            .is_some_and(|processes| processes.is_empty())
        {
            return Err("请先退出 CS2，再通过 MulNX 启动。".into());
        }
        Ok(())
    };
    if !automatic {
        no_game()?;
    }
    if automatic && demo.is_none() {
        if let Some(receipt) =
            resume_pending_launch(log, &managed, None, Some(&guard), preparation_id)?
        {
            return Ok(receipt);
        }
    }
    let status = lock_for_launch()?.status()?;
    if preserve && !status.can_preserve {
        return Err("请先完成未结束的启动或恢复，再保留画质与帧率启动。".into());
    }
    if status.pending
        || (demo.is_none() && crate::demo_test::requires_recovery(log, None))
        || (!automatic && status.spectator_recovery_pending)
    {
        return Err("请先完成原有 CS2 配置恢复，再通过 MulNX 启动。".into());
    }
    let activity = app.state::<cs2_activity::Activity>();
    let _activity = activity.begin(3);
    let gsi = native_status(log)?;
    if gsi["detected"] != true
        || gsi["installed"] != true
        || gsi["conflict"] != false
        || gsi["readFailed"] != false
    {
        return Err("请先完成 CS2 的 GSI 配置。".into());
    }
    let cfg = PathBuf::from(gsi["cfgPath"].as_str().ok_or("CS2 安装位置未确认。")?);
    let executable = cfg
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .ok_or("CS2 安装位置无效。")?
        .join("bin")
        .join("win64")
        .join("cs2.exe");
    if !executable.is_file() {
        return Err("所选 CS2 程序不存在。".into());
    }
    let results = log.state_root.join("data/mulnx-launch");
    if automatic && results.join("pending.json").exists() {
        let actual = lock_for_launch()?.mulnx_handoff_status()?;
        if !actual["processes"].as_array().is_some_and(|p| p.is_empty()) {
            return Err("上次 MulNX 启动结果待确认；请检查并退出 CS2 和启动器后重试。".into());
        }
        if lock_for_launch()?.mulnx_launcher_running()? {
            return Err("上次 MulNX 启动结果待确认；请关闭启动器并检查游戏后重试。".into());
        }
        std::fs::remove_file(results.join("pending.json")).map_err(|e| e.to_string())?;
    }
    if automatic {
        let actual = lock_for_launch()?.mulnx_handoff_status()?;
        if actual["processes"]
            .as_array()
            .is_some_and(|processes| !processes.is_empty())
        {
            let receipt = std::fs::read(results.join("current.json"))
                .ok()
                .and_then(|bytes| parse_launch_result(&bytes).ok());
            if let Some(receipt) = receipt {
                if validate_game_identity(&actual, &receipt, &executable).is_ok() {
                    let pid = receipt["pid"]
                        .as_u64()
                        .ok_or("无法确认游戏，请稍后重试。")? as u32;
                    let created = receipt["created"]
                        .as_str()
                        .and_then(|s| s.parse::<u64>().ok())
                        .ok_or("无法确认游戏，请稍后重试。")?;
                    let matched = lock_for_launch()?.mulnx_observer_receipt_matches(
                        pid,
                        created,
                        &executable,
                    )?;
                    validate_observer_reuse(status.spectator_recovery_pending, matched, || {
                        cleanup_then_mark(
                            || {
                                cleanup_mulnx(
                                    log,
                                    &executable,
                                    preparation_id.and_then(|id| {
                                        crate::preparation_evidence::mulnx_context(log, id).ok()
                                    }),
                                )
                                .map(|_| ())
                            },
                            || lock_for_launch()?.mark_observer_mulnx_options_clean(),
                        )
                    })?;
                    log.event("mulnx_launch_reuse", "success", Some(&receipt.to_string()));
                    return Ok(receipt);
                }
            }
            return Err("当前 CS2 不是由 Mizar 启动，请先退出游戏，再从 Mizar 打开工作台。".into());
        }
    }
    if status.spectator_recovery_pending {
        return Err("请先完成上次游戏配置恢复。".into());
    }
    no_game()?;
    if automatic && lock_for_launch()?.mulnx_launcher_running()? {
        return Err("MulNX 启动器仍在运行，请先关闭它，再重试启动。".into());
    }
    let prepared = prepare_launcher(
        log,
        &executable,
        update_only,
        false,
        None,
        false,
        preparation_id,
        None,
        None,
    )?;
    if update_only {
        no_game()?;
        return Ok(prepared);
    }
    let launcher = PathBuf::from(
        prepared["launcher"]
            .as_str()
            .ok_or("MulNX 启动路径缺失。")?,
    );
    let root = log
        .state_root
        .join("data/mulnx")
        .canonicalize()
        .map_err(|e| format!("MulNX 目录无法读取：{e}"))?;
    let launcher = launcher
        .canonicalize()
        .map_err(|e| format!("MulNX 程序无法读取：{e}"))?;
    if !launcher.starts_with(&root)
        || launcher.file_name().and_then(|s| s.to_str()) != Some("CS2Injector.exe")
    {
        return Err("MulNX 启动路径无效。".into());
    }
    app.state::<production_exit::ExitGate>().check()?;
    app.state::<updates::PendingUpdate>().check()?;
    no_game()?;
    // Optional HUD automation is checked at its command boundary after launch.
    // Its consent/readback failure must not block the game itself.
    std::fs::create_dir_all(&results).map_err(|e| e.to_string())?;
    let pending = results.join("pending.json");
    let recover_unsubmitted = || -> Result<(), String> {
        let mut cs2 = managed.lock().map_err(|_| "CS2 状态不可用。".to_string())?;
        match preparation_id {
            Some(id) => cs2.cancel_unsubmitted_mulnx_for(id),
            None => cs2.cancel_unsubmitted_mulnx(),
        }
    };
    let journal_result = (|| {
        let mut cs2 = lock_for_launch()?;
        if let Some((path, id)) = demo {
            cs2.prepare_managed_mulnx_demo(&executable, preserve, path, id)
        } else {
            cs2.prepare_managed_mulnx(&executable, preserve, preparation_id, &guard)
        }
    })();
    let journal = match journal_result {
        Ok(journal) => journal,
        Err(error) => {
            return crate::preparation_gate::recover_unsubmitted(
                Err(error),
                demo.is_some(),
                &recover_unsubmitted,
            )
        }
    };
    // The configuration journal already owns recovery. Register this launch only
    // after preparation, so its own pending marker cannot masquerade as an old request.
    if let Err(error) = guard.commit(|| crate::cs2_session::atomic_write(&pending, b"{}")) {
        return crate::preparation_gate::recover_unsubmitted(
            Err(error),
            demo.is_some(),
            &recover_unsubmitted,
        );
    }
    let dimension = |key: &str| {
        journal
            .owned
            .as_ref()
            .and_then(|owned| owned.get(key))
            .map(String::as_str)
            .and_then(|value| value.parse::<i32>().ok())
            .ok_or("工作台窗口尺寸记录缺失。")
    };
    let window_geometry = crate::cs2_video::VideoSize::new(
        dimension("setting.defaultres")?,
        dimension("setting.defaultresheight")?,
    )?;
    let spectator_cfg = journal.spectator_cfg;
    let demo_cfg = journal.demo_playback_cfg["name"].as_str();
    let configured = match prepare_launcher(
        log,
        &executable,
        false,
        spectator_cfg,
        demo_cfg,
        true,
        preparation_id,
        Some(window_geometry),
        Some(&journal.value()),
    ) {
        Ok(configured) => configured,
        Err(error) => {
            return crate::preparation_gate::recover_unsubmitted(
                Err(error),
                demo.is_some(),
                &recover_unsubmitted,
            )
        }
    };
    if configured["launcher"] != prepared["launcher"]
        || configured["version"] != prepared["version"]
        || configured["launcherPersistsOptions"] != prepared["launcherPersistsOptions"]
    {
        return crate::preparation_gate::recover_unsubmitted(
            Err("启动器身份或版本已变化。".into()),
            demo.is_some(),
            &recover_unsubmitted,
        );
    }
    let persists_options = configured["launcherPersistsOptions"]
        .as_bool()
        .ok_or("运镜启动器配置能力未确认。")?;
    let mut started_launcher = None;
    let mut submitted = false;
    let outcome = (|| -> Result<Value, String> {
        app.state::<production_exit::ExitGate>().check()?;
        app.state::<updates::PendingUpdate>().check()?;
        guard.check()?;
        no_game()?;
        std::fs::create_dir_all(&results).map_err(|error| {
            log.preserve_error("mulnx_launch", None, &error, "无法准备 MulNX 启动记录。")
        })?;
        let child = {
            let mut cs2 = managed.lock().map_err(|_| "CS2 状态不可用，请稍后重试。")?;
            guard.commit(|| {
                let child = Arc::new(HiddenLauncher::spawn(&launcher, persists_options).map_err(
                    |error| {
                        log.preserve_error(
                            "mulnx_launch",
                            None,
                            &error,
                            launcher_start_message(&error),
                        )
                    },
                )?);
                cs2.remember_mulnx_launcher(Arc::clone(&child));
                Ok(child)
            })?
        };
        started_launcher = Some(Arc::clone(&child));
        std::fs::write(
            &pending,
            json!({"launcherPid":child.pid, "executable":executable}).to_string(),
        )
        .map_err(|error| {
            log.preserve_error(
                "mulnx_launch",
                None,
                &error,
                "无法记录启动状态，请关闭 MulNX 并检查游戏。",
            )
        })?;
        log.event(
            "mulnx_launch",
            "begin",
            Some(&json!({"launcherPid":child.pid,"version":prepared["version"]}).to_string()),
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            guard.check()?;
            if !child.running().map_err(|e| e.to_string())? {
                return Err("MulNX 启动器已退出，请检查游戏状态。".into());
            }
            if std::net::TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], 55203)),
                Duration::from_millis(200),
            )
            .is_ok()
            {
                verify_gateway_owner(log, 55203, child.pid)?;
                break;
            }
            if Instant::now() >= deadline {
                return Err(
                    "MulNX 启动接口不可用，请检查更新或选择标准启动；请关闭启动器后重试。".into(),
                );
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        no_game()?;
        let root = crate::host_runtime::bundle_root()?;
        let mut request = Command::new(root.join("resources/runtime/node.exe"));
        request
            .arg(root.join("resources/app/dist/orchestration/provider.js"))
            .arg("--launch-mulnx")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .creation_flags(0x08000000);
        let cs2 = lock_for_launch()?;
        let response = guard.commit(|| {
            let mut record = std::fs::File::create(&pending).map_err(|e| e.to_string())?;
            record
                .write_all(
                    json!({"launcherPid":child.pid, "executable":executable, "request":"submitted"})
                        .to_string()
                        .as_bytes(),
                )
                .and_then(|()| record.sync_all())
                .map_err(|e| e.to_string())?;
            cs2.submit_managed_mulnx()?;
            drop(cs2);
            submitted = true;
            Ok(powershell::run(
                request,
                log,
                "请求 MulNX 启动",
                Duration::from_secs(8),
            ))
        })?;
        log.event(
            "mulnx_launch_request",
            "submitted",
            Some(&format!("{:?}", response)),
        );
        // No retry: an interrupted request can still have been queued.
        let deadline = Instant::now() + Duration::from_secs(120);
        let placement_started = Instant::now();
        let mut placement_logged = false;
        log.event("mulnx_launch_confirmation", "begin", None);
        let result = loop {
            let actual =
                wait_for_cs2_lock(&managed, deadline, || guard.check())?.observe_mulnx_handoff()?;
            let Some(actual) = actual else {
                // The request is already submitted. Wait for the same bounded
                // confirmation; an unreadable image grants no game authority.
                std::thread::sleep(
                    Duration::from_millis(250)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
                continue;
            };
            if let Some(processes) = actual["processes"].as_array() {
                if processes.len() == 1 {
                    let process = &processes[0];
                    let candidate =
                        json!({"mizarLaunch":1,"pid":process["pid"],"created":process["created"]});
                    if validate_game_identity(&actual, &candidate, &executable).is_ok() {
                        let pid = process["pid"].as_u64().ok_or("游戏进程身份缺失。")? as u32;
                        let created = process["created"]
                            .as_str()
                            .and_then(|value| value.parse::<u64>().ok())
                            .ok_or("游戏创建时间缺失。")?;
                        let owner = wait_for_cs2_lock(&managed, deadline, || guard.check())?
                            .verified_mulnx_process(pid, created, &executable)?;
                        let positioned = guard.commit(|| {
                            let position = || {
                                crate::workspace_presentation::position_starting_game(app, owner)
                            };
                            if guard.exit.is_some() {
                                position()
                            } else {
                                app.state::<production_exit::ExitGate>()
                                    .commit(exit_ticket, position)
                            }
                        })?;
                        if positioned && !placement_logged {
                            log.event("cs2_startup_placement", "success", Some(&json!({
                                "pid": pid, "elapsedMs": placement_started.elapsed().as_millis()
                            }).to_string()));
                            placement_logged = true;
                        }
                        // Do not block window discovery on a PowerShell port-owner query
                        // while the gateway has not even started listening.
                        if std::net::TcpStream::connect_timeout(
                            &std::net::SocketAddr::from(([127, 0, 0, 1], 55202)),
                            Duration::from_millis(50),
                        )
                        .is_ok()
                            && verify_gateway_owner(log, 55202, pid).is_ok()
                        {
                            break candidate;
                        }
                    }
                } else if processes.len() > 1 {
                    return Err("检测到多个 CS2，请检查后退出游戏与 MulNX。".into());
                }
            }
            if Instant::now() >= deadline {
                return Err("MulNX 启动结果待确认；请检查游戏和启动器，退出后再重试。".into());
            }
            std::thread::sleep(Duration::from_millis(250));
        };
        let bytes = result.to_string();
        let pid = result["pid"].as_u64().ok_or("MulNX 游戏进程身份缺失。")? as u32;
        let created = result["created"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or("无法确认游戏，请稍后重试。")?;
        let cs2 = wait_for_cs2_lock(&managed, deadline, || guard.check())?;
        guard.commit(|| cs2.bind_managed_mulnx(pid, created, &executable))?;
        drop(cs2);
        let temporary = results.join(format!("current-{}.tmp", log.session_id));
        std::fs::write(&temporary, bytes.as_bytes())
            .and_then(|()| std::fs::rename(&temporary, results.join("current.json")))
            .map_err(|error| {
                log.preserve_error(
                    "mulnx_launch_receipt",
                    None,
                    &error,
                    "无法保存游戏身份，启动结果待确认。",
                )
            })?;
        log.event(
            "mulnx_launch_confirmation",
            "success",
            Some(&result.to_string()),
        );
        Ok(result)
    })();
    if submitted {
        if let Err(error) = &outcome {
            log.event("mulnx_launch_confirmation", "failure", Some(error));
        }
    }
    if !crate::preparation_gate::may_restore_launch_options(submitted, outcome.is_ok()) {
        log.event(
            "mulnx_launch_options",
            "preserved",
            Some("launch result unconfirmed; pending options remain until recovery"),
        );
        return outcome;
    }
    if let Some(child) = started_launcher {
        child.settle_options_writer()?;
    }
    let cleanup = cleanup_mulnx(
        log,
        &executable,
        preparation_id.and_then(|id| crate::preparation_evidence::mulnx_context(log, id).ok()),
    );
    if let Err(error) = cleanup {
        return crate::preparation_gate::recover_unsubmitted(
            Err(format!("MulNX 启动参数清理失败：{error}")),
            submitted || demo.is_some(),
            &recover_unsubmitted,
        );
    }
    let outcome = crate::preparation_gate::recover_unsubmitted(
        outcome,
        submitted || demo.is_some(),
        &recover_unsubmitted,
    );
    if outcome.is_ok() {
        std::fs::remove_file(&pending).map_err(|e| e.to_string())?;
    }
    outcome
}

/// Resume only a submitted request whose launcher is still owned by this Host.
/// Never submit a second request or adopt a process after Host restart.
fn resume_pending_launch(
    log: &DesktopLog,
    managed: &Mutex<managed_cs2::ManagedCs2>,
    demo_id: Option<&str>,
    guard: Option<&crate::preparation_gate::PreparationGuard<'_>>,
    preparation_id: Option<&str>,
) -> Result<Option<Value>, String> {
    let results = log.state_root.join("data/mulnx-launch");
    let pending = results.join("pending.json");
    let bytes = match std::fs::read(&pending) {
        Ok(bytes) if bytes.len() <= 16 * 1024 => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        _ => return Err("无法读取启动状态，请恢复设置。".into()),
    };
    let record: Value =
        serde_json::from_slice(&bytes).map_err(|_| "启动状态不完整，请恢复设置。")?;
    if record["request"] != "submitted" {
        return Ok(None);
    }
    let pid = record["launcherPid"]
        .as_u64()
        .filter(|pid| *pid > 0 && *pid <= u32::MAX as u64)
        .ok_or("无法确认启动器，请恢复设置。")? as u32;
    let executable = PathBuf::from(
        record["executable"]
            .as_str()
            .ok_or("无法确认游戏位置，请恢复设置。")?,
    );
    let cs2 = managed.try_lock().map_err(|_| "CS2 正忙，请稍后重试。")?;
    if let Some(id) = demo_id {
        let trial = crate::demo_test::status(log)?;
        if trial["active"] != true
            || trial["phase"] != "starting"
            || trial["requestId"].as_str() != Some(id)
            || !cs2.matches_pending_demo(id)?
        {
            return Err("Demo 试播状态已变化，请刷新后重试。".into());
        }
    }
    if !cs2.owns_mulnx_launcher(pid)? {
        return Err("无法确认本次启动，请关闭游戏和 MulNX 后恢复设置。".into());
    }
    verify_gateway_owner(log, 55203, pid)?;
    let actual = cs2.mulnx_handoff_status()?;
    let processes = actual["processes"]
        .as_array()
        .ok_or("CS2 实例状态不可用。")?;
    if processes.len() != 1 {
        return Err("游戏尚未就绪，请稍后重试。".into());
    }
    let process = &processes[0];
    let result = json!({"mizarLaunch":1,"pid":process["pid"],"created":process["created"]});
    validate_game_identity(&actual, &result, &executable)?;
    let game_pid = result["pid"].as_u64().ok_or("无法确认游戏，请稍后重试。")? as u32;
    let created = result["created"]
        .as_str()
        .and_then(|v| v.parse::<u64>().ok())
        .ok_or("无法确认游戏，请稍后重试。")?;
    verify_gateway_owner(log, 55202, game_pid)?;
    if crate::cs2_process::process_parent(game_pid, log)? != Some(pid)
        || !cs2.owns_mulnx_launcher(pid)?
    {
        return Err("无法确认本次启动，请关闭游戏和 MulNX 后恢复设置。".into());
    }
    let commit = || {
        cs2.bind_managed_mulnx(game_pid, created, &executable)?;
        crate::cs2_session::atomic_write(
            &results.join("current.json"),
            result.to_string().as_bytes(),
        )?;
        cs2.settle_mulnx_options_writer(pid)?;
        cleanup_mulnx(
            log,
            &executable,
            preparation_id.and_then(|id| crate::preparation_evidence::mulnx_context(log, id).ok()),
        )?;
        std::fs::remove_file(&pending).map_err(|e| e.to_string())?;
        log.event("mulnx_launch_reuse", "success", Some(&result.to_string()));
        Ok(Some(result))
    };
    match guard {
        Some(guard) => guard.commit(commit),
        None => commit(),
    }
}

/// Persist clean only after the launcher configuration is restored.
fn cleanup_then_mark(
    cleanup: impl FnOnce() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    cleanup()?;
    mark()
}

/// A matched receipt may resume only after temporary launcher options are
/// restored. A conflict keeps the observer record for explicit recovery.
fn validate_observer_reuse(
    recovery_pending: bool,
    record_matches: bool,
    cleanup: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if recovery_pending && !record_matches {
        return Err("请先完成上次游戏配置恢复。".into());
    }
    if record_matches {
        cleanup().map_err(|error| {
            format!("解说启动参数清理或记录确认失败：{error}；原键位备份仍保留。")
        })?;
    }
    Ok(())
}

fn parse_launch_result(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > 16 * 1024 {
        return Err("MulNX 启动记录过大。".into());
    }
    let result: Value = serde_json::from_slice(bytes).map_err(|_| "MulNX 启动记录不完整。")?;
    if result["mizarLaunch"] != 1
        || !result["pid"]
            .as_u64()
            .is_some_and(|pid| pid > 0 && pid <= u32::MAX as u64)
        || result["created"]
            .as_str()
            .and_then(|value| value.parse::<u64>().ok())
            .is_none()
    {
        return Err("MulNX 启动记录无效。".into());
    }
    Ok(result)
}

fn validate_game_identity(status: &Value, result: &Value, executable: &Path) -> Result<(), String> {
    let processes = status["processes"]
        .as_array()
        .ok_or("CS2 实例状态不可用。")?;
    if processes.len() != 1
        || processes[0]["pid"] != result["pid"]
        || processes[0]["created"] != result["created"]
        || !processes[0]["executable"]
            .as_str()
            .is_some_and(|path| crate::cs2_process::same_executable(executable, path))
    {
        return Err("记录的 CS2 实例与本机实际进程不一致，请检查游戏状态。".into());
    }
    Ok(())
}

/// The fixed gateway must be owned by the held game, not just another service on the same port.
fn verify_gateway_owner(log: &DesktopLog, port: u16, pid: u32) -> Result<(), String> {
    if gateway_owned(log, port, pid)? {
        Ok(())
    } else {
        Err("MulNX 网关不属于当前游戏，已停止发送控制命令。请重新检查游戏。".into())
    }
}

fn gateway_owned(log: &DesktopLog, port: u16, pid: u32) -> Result<bool, String> {
    let script = format!("$ErrorActionPreference='Stop'; try {{ $owners=@(Get-NetTCPConnection -State Listen -LocalPort {port} | Select-Object -ExpandProperty OwningProcess -Unique) }} catch {{ if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') {{ throw }}; $owners=@() }}; ConvertTo-Json -Compress -InputObject $owners");
    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(0x08000000);
    let output = powershell::run(command, log, "核对 MulNX 网关归属", Duration::from_secs(30))?;
    let owners = powershell::parse(log, "核对 MulNX 网关归属", &output)?;
    if owners
        .as_array()
        .is_some_and(|owners| owners.len() == 1 && owners[0].as_u64() == Some(pid as u64))
    {
        Ok(true)
    } else if owners.as_array().is_some_and(|owners| owners.is_empty()) {
        Ok(false)
    } else {
        log.event(
            "mulnx_gateway_owner",
            "failure",
            Some(&json!({"expectedPid":pid,"owners":owners}).to_string()),
        );
        Err("MulNX 网关不属于当前游戏，已停止发送控制命令。请重新检查游戏。".into())
    }
}

fn controlled_game(
    cs2: &managed_cs2::ManagedCs2,
    log: &DesktopLog,
) -> Result<crate::cs2_process::WorkspaceProcess, String> {
    let (context, game) = cs2
        .console_source()?
        .ok_or("当前游戏已失效或状态不唯一，请重新检查。")?;
    if !game.is_running() {
        return Err("当前游戏控制归属未确认，未发送停止命令。".into());
    }
    let executable = context.executable.as_str();
    validate_game_identity(
        &cs2.mulnx_handoff_status()?,
        &json!({"pid":game.pid,"created":game.created.to_string()}),
        Path::new(executable),
    )?;
    verify_managed_launch(
        log,
        &cs2.mulnx_handoff_status()?,
        game.pid,
        game.created,
        Path::new(executable),
    )?;
    Ok(game)
}

/// Automation requires the verified game instance to own the live gateway.
/// Standard games keep the manual connection route.
pub(crate) fn observer_control_snapshot(
    cs2: &managed_cs2::ManagedCs2,
    log: &DesktopLog,
) -> Option<crate::cs2_process::WorkspaceProcess> {
    controlled_game(cs2, log).ok()
}

pub(crate) fn observer_gateway_available(
    game: &crate::cs2_process::WorkspaceProcess,
    log: &DesktopLog,
) -> bool {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], 55202));
    game.is_running()
        && std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok()
        && verify_gateway_owner(log, 55202, game.pid).is_ok()
        && game.is_running()
}

pub fn observer_control_available(cs2: &managed_cs2::ManagedCs2, log: &DesktopLog) -> bool {
    match controlled_game(cs2, log) {
        Ok(game) => observer_gateway_available(&game, log),
        Err(error) => {
            log.event("mulnx_observer_identity", "failure", Some(&error));
            false
        }
    }
}

/// Stop this owned MulNX injection before closing its game. An uncertain result
/// retains both the game and the one-shot reservation for operator recovery.
pub fn stop_managed_for_exit(
    cs2: &managed_cs2::ManagedCs2,
    log: &DesktopLog,
) -> Result<(), String> {
    let Some((context, game)) = cs2.console_source()? else {
        return Ok(());
    };
    let executable = PathBuf::from(context.executable.as_str());
    if !context.mulnx_launch {
        return Ok(());
    }
    verify_managed_launch(
        log,
        &cs2.mulnx_handoff_status()?,
        game.pid,
        game.created,
        &executable,
    )?;
    let game = controlled_game(cs2, log)?;
    let identity = crate::mulnx_stop::Identity {
        pid: game.pid,
        created: game.created,
        executable,
    };
    if crate::mulnx_stop::confirmed(log, &identity)? {
        return crate::mulnx_stop::verify_absent(&game);
    }
    if crate::mulnx_stop::blocked(log, &identity)? {
        crate::mulnx_stop::verify_absent(&game)?;
        return crate::mulnx_stop::mark_confirmed(log, &identity);
    }
    if !gateway_owned(log, 55202, game.pid)? {
        return crate::mulnx_stop::verify_absent(&game);
    }
    crate::mulnx_stop::verify_present(&game)?;
    let proof = crate::mulnx_stop::UnloadProof::open(game.pid)?;
    crate::mulnx_stop::verify_present(&game)?;
    verify_gateway_owner(log, 55202, game.pid)?;
    let result = crate::mulnx_stop::submit(
        log,
        &identity,
        || {
            let current = controlled_game(cs2, log)?;
            if current.pid != game.pid || current.created != game.created || !current.is_running() {
                return Err("游戏身份已变化，未发送停止命令。".into());
            }
            crate::mulnx_stop::verify_present(&game)?;
            verify_gateway_owner(log, 55202, game.pid)?;
            let root = crate::host_runtime::bundle_root()?;
            let mut command = Command::new(root.join("resources/runtime/node.exe"));
            command
                .arg(root.join("resources/app/dist/orchestration/provider.js"))
                .arg("--stop-mulnx")
                .env_remove("NODE_OPTIONS")
                .env_remove("NODE_PATH")
                .creation_flags(0x08000000);
            Ok(command)
        },
        |command| {
            let output = powershell::run(command, log, "停止 MulNX 控制", Duration::from_secs(8))?;
            powershell::parse(log, "停止 MulNX 控制", &output)
        },
    )?;
    log.event("mulnx_stop", "submitted", Some(&result.to_string()));
    proof.confirm(&game)?;
    crate::mulnx_stop::mark_confirmed(log, &identity)?;
    log.event(
        "mulnx_unload",
        "confirmed",
        Some(&format!("pid={} created={}", game.pid, game.created)),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{validate_game_identity, wait_for_cs2_lock};
    use serde_json::json;
    use std::path::Path;
    use std::{
        sync::{mpsc, Mutex},
        time::{Duration, Instant},
    };

    #[test]
    fn launch_lock_waits_for_reader_but_respects_cancellation() {
        let state = Mutex::new(7);
        let held = state.lock().unwrap();
        let (waiting, entered) = mpsc::channel();
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| {
                let checks = std::cell::Cell::new(0);
                wait_for_cs2_lock(&state, Instant::now() + Duration::from_secs(5), || {
                    checks.set(checks.get() + 1);
                    if checks.get() == 2 {
                        waiting.send(()).unwrap();
                    }
                    Ok(())
                })
                .map(|value| *value)
            });
            let observed_contention = entered.recv_timeout(Duration::from_secs(5));
            drop(held);
            observed_contention.unwrap();
            assert_eq!(waiter.join().unwrap().unwrap(), 7);
        });

        let _held = state.lock().unwrap();
        let checks = std::cell::Cell::new(0);
        let result = wait_for_cs2_lock(&state, Instant::now() + Duration::from_secs(5), || {
            checks.set(checks.get() + 1);
            if checks.get() > 1 {
                Err("cancelled".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(result.unwrap_err(), "cancelled");
        assert_eq!(checks.get(), 2);
    }
    #[test]
    fn managed_game_identity_accepts_canonical_path_representation_only() {
        let receipt = json!({"pid": 42, "created": "100"});
        let status = json!({"processes": [{
            "pid": 42, "created": "100", "executable": r"D:\Games\CS2\cs2.exe"
        }]});
        assert!(
            validate_game_identity(&status, &receipt, Path::new(r"\\?\D:\Games\CS2\cs2.exe"))
                .is_ok()
        );
        assert!(validate_game_identity(&status, &receipt, Path::new(r"D:\Other\cs2.exe")).is_err());
        let stale = json!({"pid": 42, "created": "101"});
        assert!(
            validate_game_identity(&status, &stale, Path::new(r"\\?\D:\Games\CS2\cs2.exe"))
                .is_err()
        );
    }
}
