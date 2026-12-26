//! Host exit and managed CS2 cleanup preserve Companion production safety boundaries.
use crate::companion_http::{request, request_with_identity, runtime_token};
use crate::cs2_camera::disconnect_camera;
use crate::desktop_types::{ExitOutputIntent, WorkspaceExitStage, WorkspaceExitStatus};
use crate::{
    cs2_activity, demo_test, managed_cs2, observer_workspace, startup_log::DesktopLog,
    workspace_presentation,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

#[derive(Default)]
pub struct VerifiedStop(AtomicBool);
impl VerifiedStop {
    pub fn mark(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn complete(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub struct ExitGate {
    active: AtomicBool,
    generation: AtomicU64,
    publication: Mutex<()>,
    // The single callback authorization and its native cleanup exclusion.
    workspace: Mutex<Option<u64>>,
}
impl ExitGate {
    pub fn begin(&self) -> bool {
        let _publication = self.publication.lock().unwrap_or_else(|e| e.into_inner());
        if self.active.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.generation.fetch_add(1, Ordering::AcqRel);
        true
    }
    fn begin_workspace(&self) -> Result<u64, String> {
        let mut workspace = self.workspace.lock().unwrap_or_else(|e| e.into_inner());
        if !self.begin() {
            return Err("正在退出，请等待收尾结果。".into());
        }
        let ticket = self.generation();
        *workspace = Some(ticket);
        Ok(ticket)
    }
    fn claim_workspace(
        &self,
        ticket: u64,
    ) -> Result<std::sync::MutexGuard<'_, Option<u64>>, String> {
        let mut workspace = self.workspace.lock().unwrap_or_else(|e| e.into_inner());
        if *workspace != Some(ticket)
            || !self.active.load(Ordering::Acquire)
            || self.generation() != ticket
        {
            return Err("退出请求已失效，请重新确认。".into());
        }
        // Consume this callback before touching native state; hold through cleanup.
        *workspace = None;
        Ok(workspace)
    }
    fn end_workspace(&self) {
        let mut workspace = self.workspace.lock().unwrap_or_else(|e| e.into_inner());
        *workspace = None;
        self.cancel();
    }
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
    pub fn check(&self) -> Result<(), String> {
        if self.active.load(Ordering::Acquire) {
            Err("Mizar 正在退出，请完成收尾后再启动。".into())
        } else {
            Ok(())
        }
    }
    /// Capture before readiness/window creation. Even a completed exit invalidates this entry.
    pub fn presentation_ticket(&self) -> Result<u64, String> {
        let _publication = self.publication.lock().unwrap_or_else(|e| e.into_inner());
        self.check()?;
        Ok(self.generation.load(Ordering::Acquire))
    }
    pub fn check_ticket(&self, ticket: u64) -> Result<(), String> {
        self.check()?;
        if self.generation.load(Ordering::Acquire) != ticket {
            return Err("此前的进入操作已因退出而取消，请重新进入工作台。".into());
        }
        Ok(())
    }
    pub fn commit<T>(
        &self,
        ticket: u64,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _publication = self.publication.lock().unwrap_or_else(|e| e.into_inner());
        self.check_ticket(ticket)?;
        action()
    }
    /// Serialize the actual main-thread window publication with starting an exit.
    pub fn publish(&self, ticket: u64, present: impl FnOnce()) -> Result<(), String> {
        let _publication = self.publication.lock().unwrap_or_else(|e| e.into_inner());
        self.check()?;
        if self.generation.load(Ordering::Acquire) != ticket {
            return Err("此前的进入操作已因退出而取消，请在准备中心重新进入工作台。".into());
        }
        present();
        Ok(())
    }
    pub fn cancel(&self) {
        let _publication = self.publication.lock().unwrap_or_else(|e| e.into_inner());
        self.active.store(false, Ordering::Release);
    }
}

/// UI feedback only; production and restoration facts remain with their owners.
impl Default for WorkspaceExitStatus {
    fn default() -> Self {
        Self {
            busy: false,
            stage: WorkspaceExitStage::Idle,
            message: None,
            window_message: None,
        }
    }
}
#[derive(Default)]
pub struct WorkspaceExit(std::sync::Mutex<WorkspaceExitStatus>);
impl WorkspaceExit {
    pub fn status(&self) -> WorkspaceExitStatus {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn begin(&self) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.busy {
            return false;
        }
        *state = WorkspaceExitStatus {
            busy: true,
            stage: WorkspaceExitStage::Checking,
            message: None,
            window_message: None,
        };
        true
    }
    pub fn stage(&self, stage: WorkspaceExitStage) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = WorkspaceExitStatus {
            busy: true,
            stage,
            message: None,
            window_message: None,
        };
    }
    pub fn complete(&self, result: &Result<(), String>) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.busy = false;
        state.message = result
            .as_ref()
            .err()
            .map(|error| user_facing_failure(error));
        if result.is_ok() {
            state.stage = WorkspaceExitStage::Idle;
        }
    }
}

/// Keep internal ownership/state-machine terms out of operator-facing exit copy.
/// The raw error remains in the diagnostic log; this is presentation only.
pub fn user_facing_failure(error: &str) -> String {
    const MAPPINGS: &[(&str, &str)] = &[
        (
            "受管游戏来源",
            "这次结束制作没有完成。请先退出 CS2，再重试；仍然失败时重新打开 Mizar。",
        ),
        (
            "受管来源",
            "游戏配置恢复没有完成。请点“重试结束制作”；仍然失败时重新打开 Mizar。",
        ),
        (
            "受管游戏",
            "当前游戏状态已经变化。请确认 CS2 已退出后重试。",
        ),
        (
            "本场回收资格",
            "本场收尾还没有确认。请重试；仍然失败时导出诊断。",
        ),
        (
            "退出资格",
            "本场收尾还没有确认。请重试；仍然失败时导出诊断。",
        ),
        ("游戏实例", "CS2 状态已经变化。请重新检查游戏后重试。"),
        ("本地服务", "Mizar 后台服务连接中断。请重新打开 Mizar。"),
        (
            "制播服务启动超时",
            "Mizar 后台服务启动超时。请重新打开 Mizar；多次失败请导出诊断。",
        ),
    ];
    for &(needle, copy) in MAPPINGS {
        if error.contains(needle) {
            return copy.to_string();
        }
    }
    let lower = error.to_ascii_lowercase();
    if [
        "companion",
        "host",
        "ticket",
        "qualification",
        "generation",
        "journal",
    ]
    .iter()
    .any(|term| lower.contains(*term))
    {
        return "Mizar 后台服务没有完成操作。请重试；仍然失败时导出诊断。".into();
    }
    error.to_string()
}

pub fn finish_then_restore(
    finish: impl FnOnce() -> Result<(), String>,
    restore: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    finish()?;
    restore()
}

pub fn restore_then_cleanup(
    restore: impl FnOnce() -> Result<(), String>,
    cleanup: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let restoration = restore();
    let cleanup = cleanup();
    cleanup_results(restoration, cleanup)
}

/// Both independent cleanups have already run; preserve every failure for retry/diagnostics.
pub fn cleanup_results(
    first: Result<(), String>,
    second: Result<(), String>,
) -> Result<(), String> {
    match (first, second) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
        (Err(first), Err(second)) => Err(format!("{first}\n{second}")),
    }
}

const EXIT_ENDPOINT: &str = "/operator/runtime/local-match-exit";
const EXIT_UNCONFIRMED: &str =
    "收尾已执行，但游戏退出和本场收尾未确认。请重试结束游戏；再次失败时查看诊断。";

fn exit_request(log: &DesktopLog, body: serde_json::Value) -> Result<serde_json::Value, String> {
    let token = runtime_token(log)?;
    let (status, response) = request_with_identity(
        log,
        "POST",
        EXIT_ENDPOINT,
        &body.to_string(),
        Instant::now() + Duration::from_secs(5),
        Some(&token),
    )?;
    if status != 200 {
        // Only status is diagnostic: server payloads can contain private qualification data.
        log.event(
            "production_finish",
            "failure",
            Some(&format!("phase=local_match_exit_http; status={status}")),
        );
        return Err("本场收尾校验未完成。请重试；再次失败时查看诊断。".into());
    }
    Ok(response)
}

pub(crate) fn managed_source_request_status(
    log: &DesktopLog,
    body: serde_json::Value,
) -> Result<(u16, serde_json::Value), String> {
    let token = runtime_token(log)?;
    request_with_identity(
        log,
        "POST",
        "/operator/runtime/managed-source",
        &body.to_string(),
        Instant::now() + Duration::from_secs(5),
        Some(&token),
    )
}

pub(crate) fn managed_source_request_detail(
    log: &DesktopLog,
    body: serde_json::Value,
) -> Result<Result<serde_json::Value, (u16, serde_json::Value, String)>, String> {
    let action = body["action"].as_str().unwrap_or("unknown").to_owned();
    let phase = body["phase"].as_str().unwrap_or("-").to_owned();
    let (status, response) = managed_source_request_status(log, body)?;
    if status != 200 {
        let error_code = response["error"].as_str().unwrap_or("unknown");
        log.event(
            "managed_source",
            "failure",
            Some(&format!(
                "action={action}; phase={phase}; status={status}; error={error_code}"
            )),
        );
        let message = match (action.as_str(), error_code) {
            ("retire", _) => "游戏配置与遥测来源收尾尚未确认，请确认 CS2 已退出后重试。",
            (_, "managed_source_not_retired") | (_, "managed_retirement_in_progress") => {
                "上一场受管游戏来源尚未退场，请先结束上一场收尾后重试。"
            }
            (_, "managed_source_selection_changed") | (_, "managed_source_resume_unavailable") => {
                "当前比赛或制作会话已变化，受管游戏遥测需要重新绑定。"
            }
            (_, "managed_source_identity_changed") => "受管游戏进程或来源身份已变化，请重新检查。",
            _ => "受管游戏来源未能确认，请重试。",
        };
        return Ok(Err((status, response, message.to_owned())));
    }
    Ok(Ok(response))
}

pub(crate) fn managed_source_request(
    log: &DesktopLog,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    managed_source_request_detail(log, body)?.map_err(|(_, _, message)| message)
}

pub(crate) fn abort_retirement(log: &DesktopLog, ticket: &str) {
    match managed_source_request_status(
        log,
        serde_json::json!({"action":"retire","phase":"abort","ticket":ticket}),
    ) {
        Ok((200, _)) => {}
        Ok((status, _)) => log.event(
            "managed_source",
            "failure",
            Some(&format!("phase=abort; status={status}")),
        ),
        Err(_) => {}
    }
}

pub(crate) fn confirm_retirement(log: &DesktopLog, ticket: &str) -> Result<(), String> {
    let result = ["settle", "confirm"].into_iter().try_for_each(|phase| {
        let response = managed_source_request(
            log,
            serde_json::json!({"action":"retire","phase":phase,"ticket":ticket}),
        )?;
        if response["ok"] != true {
            return Err("游戏配置恢复没有确认。请重试。".into());
        }
        Ok(())
    });
    if result.is_err() {
        abort_retirement(log, ticket);
    }
    result
}

fn prepare_local_match_exit(
    log: &DesktopLog,
) -> Result<Option<crate::lifecycle_contract::Qualification>, String> {
    let response = exit_request(log, serde_json::json!({"action": "prepare"}))?;
    crate::lifecycle_contract::Qualification::from_response(&response)
}

fn confirm_local_match_exit(
    log: &DesktopLog,
    qualification: crate::lifecycle_contract::Qualification,
) -> Result<(), String> {
    let response = exit_request(
        log,
        serde_json::json!({"action": "confirm", "qualification": qualification.as_value()}),
    )?;
    if response["ok"] == true {
        Ok(())
    } else {
        Err("本场收尾响应无效。请重试；再次失败时查看诊断。".into())
    }
}

fn settle_local_match_exit(
    log: &DesktopLog,
    qualification: &crate::lifecycle_contract::Qualification,
) -> Result<(), String> {
    let response = exit_request(
        log,
        serde_json::json!({"action": "settle", "qualification": qualification.as_value()}),
    )?;
    if response["ok"] == true {
        Ok(())
    } else {
        Err("本场退出状态未能确认。".into())
    }
}

pub fn invalidate_local_match_exit(log: &DesktopLog) -> Result<(), String> {
    let response =
        exit_request(log, serde_json::json!({"action": "invalidate"})).map_err(|_| {
            "无法撤销上一场收尾确认，CS2 尚未启动。请重试；再次失败时查看诊断。".to_string()
        })?;
    if response["ok"] == true {
        Ok(())
    } else {
        Err("无法确认上一场收尾已撤销，CS2 尚未启动。请重试；再次失败时查看诊断。".into())
    }
}

#[must_use]
pub struct ManagedGameHandoff(Result<(), String>);

impl ManagedGameHandoff {
    pub fn confirm(self) -> Result<(), String> {
        self.0
    }

    pub fn record_deferred(self, log: &DesktopLog, stage: &str) {
        if let Err(error) = self.0 {
            log.event(stage, "deferred", Some(&error));
        }
    }
}

/// Caller holds the managed CS2 mutex across prepare, native cleanup and confirmation.
pub fn finish_managed_game(
    log: &DesktopLog,
    finish_and_verify: impl FnOnce() -> Result<(), String>,
) -> Result<ManagedGameHandoff, String> {
    let retirement = managed_source_request(
        log,
        serde_json::json!({"action":"retire","phase":"prepare"}),
    );
    let qualification = prepare_local_match_exit(log);
    if let Err(error) = finish_and_verify() {
        // Local cleanup failed before the source handshake could finish. Do not
        // leave the retirement open: a later commit or production session would
        // make its ticket impossible to settle.
        if let Some(ticket) = retirement
            .as_ref()
            .ok()
            .and_then(|value| value["ticket"].as_str())
        {
            abort_retirement(log, ticket);
        }
        return Err(error);
    }
    let local = match qualification {
        Ok(Some(qualification)) => settle_local_match_exit(log, &qualification)
            .and_then(|()| confirm_local_match_exit(log, qualification))
            .map_err(|_| EXIT_UNCONFIRMED.to_string()),
        Ok(None) => Ok(()),
        Err(_) => Err(EXIT_UNCONFIRMED.into()),
    };
    let source = (|| -> Result<(), String> {
        let retirement = retirement.as_ref().map_err(|error| error.to_string())?;
        let ticket = retirement["ticket"]
            .as_str()
            .ok_or("游戏配置恢复没有完成。请重试。")?;
        confirm_retirement(log, ticket)
    })();
    Ok(ManagedGameHandoff(cleanup_results(local, source)))
}

/// Replacement belongs to this preparation task, even after its workspace session opens.
pub fn prepare_external_entry(
    log: &DesktopLog,
    expected_revision: &str,
    preparation_id: &str,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let (code, view) = request(log, "GET", "/local/v1/production", "", deadline)?;
    let view = crate::lifecycle_contract::production_view(&view)?;
    if code != 200 || view.revision != expected_revision {
        return Err("制作状态已变化，请重新打开工作台。".into());
    }
    if view.mode != "preparation" {
        let (code, status) = request(
            log,
            "GET",
            &format!("/local/v1/preparation-status?preparationId={preparation_id}"),
            "",
            deadline,
        )?;
        if code != 200 || !crate::lifecycle_contract::cancellation_entered(&status)? {
            return Err("游戏启动任务已变化，请重新打开工作台。".into());
        }
    }
    disconnect_camera(log)?;
    invalidate_local_match_exit(log)
}

pub fn finish_companion(log: &DesktopLog) -> Result<(), String> {
    finish_production(log, "shutdown")
}

pub fn set_exit_intent(log: &DesktopLog, action: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let (status, state) = request(log, "GET", "/local/v1/production", "", deadline)?;
    if status != 200 {
        return Err("无法读取制作状态，游戏仍保留。".into());
    }
    let view = crate::lifecycle_contract::production_view(&state)?;
    let body = serde_json::json!({"action": action, "expectedRevision": view.revision}).to_string();
    let (status, response) = request(log, "POST", "/operator/production", &body, deadline)?;
    if status != 200 {
        return Err("无法确认退出准备，请重试。".into());
    }
    let actual = crate::lifecycle_contract::production_view(&response)?;
    if actual.revision != view.revision || actual.mode != view.mode {
        return Err("无法确认退出准备，请重试。".into());
    }
    Ok(())
}

fn finish_production(log: &DesktopLog, action: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    for _ in 0..3 {
        let (status, state) = request(log, "GET", "/local/v1/production", "", deadline)?;
        if status != 200 {
            log.event(
                "production_finish",
                "failure",
                Some(&format!("phase=state_http; status={status}")),
            );
            return Err("无法读取制作状态，游戏仍保留。".into());
        }
        let view = crate::lifecycle_contract::production_view(&state)?;
        let body =
            serde_json::json!({"action": action, "expectedRevision": view.revision}).to_string();
        let (status, result) = request(log, "POST", "/operator/production", &body, deadline)?;
        if status == 200
            && crate::lifecycle_contract::production_view(&result)?.mode == "preparation"
        {
            return Ok(());
        }
        if crate::lifecycle_contract::is_retryable(status, &result, "productionConflict") {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        log.event(
            "production_finish",
            "failure",
            Some(&format!("phase=finish_http; status={status}")),
        );
        return Err(result["message"]
            .as_str()
            .unwrap_or("安全切场或数据源释放未完成。请修复后重试退出。")
            .into());
    }
    Err("制作仍在处理操作，请稍后重试退出。".into())
}

/// Only native work remains here. Companion owns the surrounding production transaction.
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NativeExitRequest {
    ticket: u64,
    confirm_steam_cancelled: bool,
    diagnostic_operation_id: Option<String>,
    diagnostic_task_id: Option<String>,
    diagnostic_trigger: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeExitResult {
    finish_production: bool,
    message: Option<String>,
}

pub(crate) async fn finish_native_workspace(
    app: tauri::AppHandle,
    input: NativeExitRequest,
) -> Result<NativeExitResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let gate = app.state::<ExitGate>();
        let _claim = gate.claim_workspace(input.ticket)?;
        let feedback = app.state::<WorkspaceExit>();
        let log = app.state::<DesktopLog>();
        log.with_task(
            input.diagnostic_task_id.as_deref(),
            input.diagnostic_operation_id.as_deref(),
            input.diagnostic_trigger.as_deref(),
            || {
                feedback.stage(WorkspaceExitStage::Restoration);
                let _operation = observer_workspace::cleanup_operation();
                let managed = app.state::<Mutex<managed_cs2::ManagedCs2>>();
                let mut cs2 = managed.lock().map_err(|_| "CS2 配置状态不可用。")?;
                // A still pending Steam submission can consume temporary settings.
                // Guard this before presenting a recovery window or retiring resources.
                if !input.confirm_steam_cancelled {
                    if let Ok(startup) = cs2.startup_recovery_status() {
                        if startup.uncertain && !startup.running {
                            return Ok(NativeExitResult {
                                finish_production: false,
                                message: Some("CS2 还在启动。请等待启动完成，或先取消启动请求并确认后再结束制作。".into()),
                            });
                        }
                    }
                }
                if let Err(error) = workspace_presentation::open_main(app.clone(), None, None) {
                    log.event("production_finish", "failure", Some(&error));
                }
                let activity = app.state::<cs2_activity::Activity>();
                let mut native_game_finished = false;
                let game = restore_then_cleanup(
                    || log.step("workspace_exit_observer", || observer_workspace::finish_locked(&log)),
                    || -> Result<(), String> {
                        let restoring_demo = cs2.has_demo_journal()? || demo_test::requires_recovery(&log, None);
                        let mut finish_game = || -> Result<(), String> {
                            let _activity = activity.begin(2);
                            if input.confirm_steam_cancelled {
                                log.step("workspace_exit_restore_backup", || cs2.restore_backup(true))?;
                            }
                            log.step("workspace_exit_game_finish", || {
                                if restoring_demo { cs2.finish() } else { cs2.finish_for_production() }
                            })
                        };
                        if restoring_demo {
                            finish_game()?;
                        } else {
                            finish_managed_game(&log, finish_game)?
                                .record_deferred(&log, "workspace_exit_managed_source");
                        }
                        native_game_finished = true;
                        Ok(())
                    },
                );
                workspace_presentation::refresh_finished_window_feedback(&app, &cs2);
                drop(cs2);
                if native_game_finished {
                    crate::workspace_entry::retire_after_exit(&app);
                }
                feedback.stage(WorkspaceExitStage::Presentation);
                let presentation = log.step("workspace_exit_presentation", || {
                    workspace_presentation::present_production_inner_checked(&app, false, None, None)
                });
                Ok(NativeExitResult {
                    // Companion can restore OBS and end live mode even when native
                    // recovery remains pending, matching the existing recovery flow.
                    finish_production: true,
                    message: cleanup_results(game, presentation).err(),
                })
            },
        )
    })
    .await
    .map_err(|_| "退出任务中断，收尾结果待确认。请重试。".to_owned())?
}

pub(crate) async fn finish_workspace(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    confirm_steam_cancelled: Option<bool>,
    output_intent: Option<ExitOutputIntent>,
    diagnostic_operation_id: Option<String>,
    diagnostic_task_id: Option<String>,
    diagnostic_trigger: Option<String>,
) -> Result<(), String> {
    if !["main", "workspace-left", "workspace-dock"].contains(&window.label()) {
        return Err("请在准备中心或工作台退出本次制作。".into());
    }
    // Keep the task alive independently of the WebView that submitted it.
    tauri::async_runtime::spawn(async move {
        let log = app.state::<DesktopLog>().inner().clone();
        let feedback = app.state::<WorkspaceExit>();
        if !feedback.begin() {
            return Err("正在退出，请等待收尾结果。".into());
        }
        let gate_host = app.clone();
        let ticket = match tauri::async_runtime::spawn_blocking(move || {
            gate_host.state::<ExitGate>().begin_workspace()
        })
        .await
        {
            Ok(Ok(ticket)) => ticket,
            Ok(Err(error)) => {
                feedback.complete(&Err(error.clone()));
                return Err(error);
            }
            Err(_) => {
                let error = "退出任务未能开始。".to_owned();
                feedback.complete(&Err(error.clone()));
                return Err(error);
            }
        };
        let input = NativeExitRequest {
            ticket,
            confirm_steam_cancelled: confirm_steam_cancelled == Some(true),
            diagnostic_operation_id,
            diagnostic_task_id,
            diagnostic_trigger,
        };
        let host = app.clone();
        let op_id = input.diagnostic_operation_id.clone();
        let task_id = input.diagnostic_task_id.clone();
        let trigger = input.diagnostic_trigger.clone();
        let result = tauri::async_runtime::spawn_blocking({
            let log = log.clone();
            let output_required = output_intent.is_some();
            let body = serde_json::json!({
                "ticket": ticket,
                "confirmSteamCancelled": input.confirm_steam_cancelled,
                "diagnosticOperationId": op_id,
                "diagnosticTaskId": task_id,
                "diagnosticTrigger": trigger,
            });
            move || {
                let mut body = body;
                // Only a preflight connection failure can permit independent
                // native recovery. A lost mutation response is never replayed.
                let revision = if let Some(ref intent) = output_intent {
                    Ok(intent.expected_revision.clone())
                } else {
                    request(
                        &log,
                        "GET",
                        "/local/v1/production",
                        "",
                        Instant::now() + Duration::from_secs(5),
                    )
                    .and_then(|(status, view)| {
                        if status != 200 {
                            return Err("无法读取制作状态，请重试。".into());
                        }
                        Ok(crate::lifecycle_contract::production_view(&view)?.revision)
                    })
                };
                let revision = match revision {
                    Ok(revision) => revision,
                    Err(error) if output_required => return Err(error),
                    Err(_) => return Ok(None),
                };
                body["expectedRevision"] = revision.into();
                if let Some(intent) = output_intent {
                    body["outputIntent"] =
                        serde_json::to_value(intent).map_err(|_| "OBS 停止意图格式无效。")?;
                }
                let token = runtime_token(&log)?;
                let response = request_with_identity(
                    &log,
                    "POST",
                    "/runtime/desktop-finish",
                    &body.to_string(),
                    Instant::now() + Duration::from_secs(300),
                    Some(&token),
                );
                let (status, response) = match response {
                    Ok(response) => response,
                    Err(error) if output_required => return Err(error),
                    Err(error) => {
                        // If the owned runtime has become unavailable, local recovery
                        // remains safe. Generation fencing prevents duplicate native
                        // work if the original callback has already started.
                        if std::net::TcpStream::connect_timeout(
                            &"127.0.0.1:3000".parse().unwrap(),
                            Duration::from_secs(1),
                        )
                        .is_err()
                        {
                            return Ok(None);
                        }
                        return Err(error);
                    }
                };
                if status != 200 || response["ok"] != true {
                    return Err(response["message"]
                        .as_str()
                        .unwrap_or("结束制作未确认，请重试。")
                        .to_owned());
                }
                Ok(Some(()))
            }
        })
        .await
        .map_err(|_| "退出任务中断，收尾结果待确认。".to_owned())
        .and_then(|result| result);

        let result = match result {
            Ok(Some(())) => Ok(()),
            Ok(None) => {
                // No Companion request was submitted. The Host's journal still
                // owns native restoration; never infer that an external game or
                // an active OBS output belongs to this task.
                match finish_native_workspace(host, input.clone()).await {
                    Ok(local) => Err(local.message.unwrap_or_else(|| {
                        "Mizar 后台不可用；本机游戏收尾已执行，请重新打开 Mizar 核对制作状态。"
                            .into()
                    })),
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        };
        // If the HTTP reply was lost while native cleanup was already accepted,
        // wait for that owner before releasing any new launch or window action.
        let gate_host = app.clone();
        let release = tauri::async_runtime::spawn_blocking(move || {
            gate_host.state::<ExitGate>().end_workspace();
        })
        .await
        .map_err(|_| "退出任务尚未完全收尾，请重新打开 Mizar。".to_owned());
        let result = cleanup_results(result, release);
        feedback.complete(&result);
        log.with_task(
            input.diagnostic_task_id.as_deref(),
            input.diagnostic_operation_id.as_deref(),
            input.diagnostic_trigger.as_deref(),
            || {
                log.native_outcome(
                    "finish_workspace",
                    input.diagnostic_operation_id.as_deref(),
                    &result,
                )
            },
        );
        // Any native cleanup failure is accessible in recovery. Output rejection
        // leaves the original workspace confirmation visible with its choices.
        if result.is_err()
            && !app
                .state::<crate::host_state::HostState>()
                .visible
                .load(Ordering::Acquire)
        {
            let _ = workspace_presentation::open_main(app.clone(), None, None);
        }
        result
    })
    .await
    .map_err(|_| "退出任务未能完成。".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::ExitGate;

    #[test]
    fn workspace_exit_has_one_native_callback_and_rejects_late_generation() {
        let gate = ExitGate::default();
        let before = gate.presentation_ticket().unwrap();
        let current = gate.begin_workspace().unwrap();
        assert!(gate.check_ticket(before).is_err());
        assert!(gate.claim_workspace(before).is_err());
        {
            let _accepted = gate.claim_workspace(current).unwrap();
            assert!(gate.check().is_err());
        }
        assert!(gate.claim_workspace(current).is_err());
        gate.end_workspace();
        assert!(gate.check().is_ok());
        assert!(gate.claim_workspace(current).is_err());
        let next = gate.begin_workspace().unwrap();
        assert_ne!(current, next);
        assert!(gate.claim_workspace(current).is_err());
        gate.end_workspace();
    }
}
