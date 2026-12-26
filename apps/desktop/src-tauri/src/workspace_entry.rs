//! Desktop entry owns window/document publication and the native launch fence.
//! The private Companion owns all preparation progress, retry and cancellation decisions.
use crate::preparation_evidence::{owner, snapshot};
use crate::{
    desktop_types::PreparationStatus, host_state::HostState, preparation_evidence,
    preparation_gate, production_exit, startup_log::DesktopLog,
    workspace_presentation::EntryIntent,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::Manager;

fn request(app: &tauri::AppHandle, method: &str, path: &str, body: Value) -> Result<Value, String> {
    let log = app.state::<DesktopLog>();
    let (status, value) = crate::companion_http::request(
        &log,
        method,
        path,
        &body.to_string(),
        Instant::now() + Duration::from_secs(40),
    )?;
    if (200..300).contains(&status) {
        Ok(value)
    } else {
        Err(value["message"]
            .as_str()
            .unwrap_or("制作状态未确认，请重试。")
            .into())
    }
}
fn entered(app: &tauri::AppHandle, id: &str) -> Result<bool, String> {
    let value = request(
        app,
        "GET",
        &format!("/local/v1/preparation-status?preparationId={id}"),
        Value::Null,
    )?;
    crate::lifecycle_contract::cancellation_entered(&value)
}
pub(crate) async fn status(
    window: tauri::WebviewWindow,
) -> Result<Option<PreparationStatus>, String> {
    if window.label() == "tool-window"
        && !crate::workspace_presentation::tool_page(&window, &["/workspace/connection"])
    {
        return Err("请在连接页面核对准备状态。".into());
    }
    let log = window.state::<DesktopLog>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || snapshot(&log))
        .await
        .map_err(|_| "准备状态不可用。".to_string())?
}
pub(crate) fn retire_after_exit(app: &tauri::AppHandle) {
    let id = app
        .state::<HostState>()
        .entry_ticket
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .map(|(id, _)| id);
    if let Some(id) = id {
        preparation_gate::retire_preparation(app, &id);
    }
}
pub(crate) async fn retry_entry(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let log = app.state::<DesktopLog>();
        let task = snapshot(&log)?.ok_or("本次准备任务不可用，请重新进入工作台。")?;
        owner(&log, json!({"action":"retry","id":task.id})).map(|_| ())
    })
    .await
    .map_err(|_| "准备请求未完成。".to_owned())?
}
fn cancel(app: &tauri::AppHandle, id: &str) -> Result<(), String> {
    let log = app.state::<DesktopLog>();
    owner(&log, json!({"action":"cancel","id":id}))?;
    preparation_gate::cancel_preparation(app, id)?;
    Ok(())
}
pub(crate) async fn cancel_entry(
    app: tauri::AppHandle,
    entry_id: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = match entry_id {
            Some(id) => {
                crate::workspace_presentation::validate_id(&id)?;
                id
            }
            None => match snapshot(&app.state::<DesktopLog>())? {
                Some(task) => task.id,
                None => return Ok(()),
            },
        };
        cancel(&app, &id)?;
        app.state::<EntryIntent>().cancel(&id)
    })
    .await
    .map_err(|_| "取消准备未完成。".to_string())?
}
async fn http(
    app: &tauri::AppHandle,
    method: &'static str,
    path: &'static str,
    body: Value,
) -> Result<Value, String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || request(&app, method, path, body))
        .await
        .map_err(|_| "准备请求未完成。".to_string())?
}
fn present_entry(
    app: &tauri::AppHandle,
    id: &str,
    ticket: u64,
    expected_url: &str,
) -> Result<(), String> {
    app.state::<preparation_gate::PreparationGate>()
        .commit(Some(id), || {
            crate::workspace_presentation::present_production_inner_checked(
                app,
                true,
                Some((expected_url.to_owned(), id.to_owned())),
                Some(ticket),
            )
        })
}

fn present_existing(
    app: &tauri::AppHandle,
    id: &str,
    ticket: u64,
    expected_url: &str,
    view: &crate::lifecycle_contract::ProductionView,
) -> Result<(), String> {
    if view.mode == "hidden" {
        let resumed = app
            .state::<preparation_gate::PreparationGate>()
            .commit(Some(id), || {
                app.state::<production_exit::ExitGate>().commit(ticket, || {
                    app.state::<EntryIntent>().commit(id, false, || {
                        request(
                            app,
                            "POST",
                            "/operator/production",
                            json!({"action":"enter","expectedRevision":view.revision}),
                        )
                    })
                })
            })?;
        if crate::lifecycle_contract::production_view(&resumed)?.mode != "live" {
            return Err("制作进入状态未确认。".into());
        }
    }
    present_entry(app, id, ticket, expected_url)
}

/// Transfer execution to the service once. An uncertain response never triggers another start.
fn accept_automatic(
    app: &tauri::AppHandle,
    id: &str,
    ticket: u64,
    command: Value,
) -> Result<Option<(String, u64)>, String> {
    let state = app.state::<HostState>();
    let previous = state
        .entry_ticket
        .lock()
        .map_err(|_| "启动状态不可用。")?
        .replace((id.to_owned(), ticket));
    let log = app.state::<DesktopLog>();
    if let Err(error) = owner(&log, command) {
        match snapshot(&log) {
            Ok(Some(active)) if active.id == id => {}
            Ok(_) => {
                *state.entry_ticket.lock().map_err(|_| "启动状态不可用。")? = previous;
                return Err(error);
            }
            // Service state is unknown: retain the ticket so an already accepted flight remains fenced.
            Err(_) => return Err(error),
        }
    }
    Ok(previous)
}

pub(crate) async fn enter(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    preparation_id: String,
    document: String,
    expected_revision: Option<String>,
    expected_demo_request: Option<String>,
    manual: bool,
    preserve_settings: bool,
    external_pid: Option<u32>,
    external_created: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在准备中心启动工作台。".into());
    }
    let ticket = app
        .state::<production_exit::ExitGate>()
        .presentation_ticket()?;
    let expected_url = window
        .url()
        .map_err(|_| "准备中心页面不可用。")?
        .to_string();
    crate::workspace_presentation::begin(
        window.clone(),
        app.clone(),
        preparation_id.clone(),
        document,
    )?;
    let intent_app = app.clone();
    let intent_id = preparation_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(async move {
            app.state::<preparation_gate::PreparationGate>()
                .check(Some(&preparation_id))?;
            let mut production = http(&app, "GET", "/local/v1/production", json!({})).await?;
            let mut view = crate::lifecycle_contract::production_view(&production)?;
            let demo = http(&app, "GET", "/local/v1/demo-test", json!({})).await?;
            if demo["active"] == true {
                let request_id = demo["requestId"]
                    .as_str()
                    .ok_or("试播状态未确认，请重试。")?
                    .to_owned();
                if expected_demo_request
                    .as_deref()
                    .is_some_and(|id| id != request_id)
                {
                    return Err("试播状态已变化，请重新进入。".into());
                }
                if external_pid.is_some() || external_created.is_some() {
                    return Err("请先结束 Demo 试播，再选择游戏。".into());
                }
                if let Some(existing) = app
                    .state::<EntryIntent>()
                    .commit(&preparation_id, false, || snapshot(&app.state::<DesktopLog>()))?
                    .filter(|task| !task.cancelled)
                {
                    if let Err(error) = cancel(&app,&existing.id) {
                        let task_entered = entered(&app, &existing.id)
                            .map_err(|cause| format!("{error} 进入状态复核失败：{cause}"))?;
                        let actual = http(&app, "GET", "/local/v1/production", json!({}))
                            .await
                            .map_err(|cause| format!("{error} 制作状态复核失败：{cause}"))?;
                        let actual_view = crate::lifecycle_contract::production_view(&actual)
                            .map_err(|cause| format!("{error} 制作状态复核失败：{cause}"))?;
                        if task_entered && actual_view.mode != "preparation" {
                            return present_existing(
                                &app,
                                &preparation_id,
                                ticket,
                                &expected_url,
                                &actual_view,
                            );
                        }
                        return Err(error);
                    }
                }
                let result = async {
                    app.state::<preparation_gate::PreparationGate>()
                        .check(Some(&preparation_id))?;
                    let camera = crate::demo_host::enter(
                        window.clone(),
                        app.clone(),
                        request_id.clone(),
                        preparation_id.clone(),
                        ticket,
                        None,
                        None,
                        None,
                    )
                    .await?;
                    app.state::<production_exit::ExitGate>()
                        .check_ticket(ticket)?;
                    crate::workspace_presentation::present_demo(
                        window.clone(),
                        app.clone(),
                        request_id.clone(),
                        expected_url.clone(),
                        preparation_id.clone(),
                        Some(ticket),
                    )
                    .await?;
                    if camera {
                        let state = http(&app, "GET", "/local/v1/demo-test", json!({})).await?;
                        if state["active"] != true
                            || state["phase"] != "playing"
                            || state["requestId"] != request_id
                        {
                            return Err("试播状态已变化，请重新进入。".into());
                        }
                        app.state::<preparation_gate::PreparationGate>().commit(
                            Some(&preparation_id),
                            || {
                                app.state::<production_exit::ExitGate>().commit(ticket, || {
                                    request(
                                        &app,
                                        "POST",
                                        "/operator/orchestration",
                                        json!({"action":"connect"}),
                                    )
                                })
                            },
                        )?;
                    }
                    Ok(())
                }
                .await;
                return result;
            }
            if expected_demo_request.is_some() {
                return Err("试播状态已变化，请重新进入。".into());
            }
            if view.mode != "preparation" {
                if let Some(task) = snapshot(&app.state::<DesktopLog>())?
                    .filter(|task| task.entered && !task.cancelled)
                {
                    if entered(&app, &task.id)? {
                        if task.steps.game && !task.running {
                            let game =
                                crate::cs2_host::preparation_status(app.clone(), task.id.clone())
                                    .await?;
                            if preparation_evidence::game_current(&game, &task.id) {
                                return present_existing(
                                    &app,
                                    &preparation_id,
                                    ticket,
                                    &expected_url,
                                    &view,
                                );
                            }
                        }
                        if view.mode == "hidden" {
                            request(
                                &app,
                                "POST",
                                "/operator/production",
                                json!({"action":"enter","expectedRevision":view.revision}),
                            )?;
                        }
                        crate::workspace_presentation::panels(app.clone(), task.id.clone()).await?;
                        if !task.running {
                            owner(&app.state::<DesktopLog>(),json!({"action":"retry","id":task.id,"preserve":preserve_settings}))?;
                        }
                        return Ok(());
                    }
                }
                return present_existing(&app, &preparation_id, ticket, &expected_url, &view);
            }
            if expected_revision
                .as_deref()
                .is_some_and(|revision| revision != view.revision)
            {
                return Err("制作状态已变化，请刷新后重试。".into());
            }
            if manual {
                if let Some(existing) =
                    app.state::<EntryIntent>()
                        .commit(&preparation_id, false, || snapshot(&app.state::<DesktopLog>()))?
                {
                    if let Err(error) = cancel(&app,&existing.id) {
                        let task_entered = entered(&app, &existing.id)
                            .map_err(|cause| format!("{error} 进入状态复核失败：{cause}"))?;
                        production = http(&app, "GET", "/local/v1/production", json!({}))
                            .await
                            .map_err(|cause| format!("{error} 制作状态复核失败：{cause}"))?;
                        view = crate::lifecycle_contract::production_view(&production)
                            .map_err(|cause| format!("{error} 制作状态复核失败：{cause}"))?;
                        if task_entered && view.mode != "preparation" {
                            return present_existing(
                                &app,
                                &preparation_id,
                                ticket,
                                &expected_url,
                                &view,
                            );
                        }
                        return Err(error);
                    }
                }
                production = http(&app, "GET", "/local/v1/production", json!({})).await?;
                view = crate::lifecycle_contract::production_view(&production)?;
                if view.mode != "preparation" {
                    return present_existing(&app, &preparation_id, ticket, &expected_url, &view);
                }
                if expected_revision
                    .as_deref()
                    .is_some_and(|revision| revision != view.revision)
                {
                    return Err("制作状态已变化，请刷新后重试。".into());
                }
                app.state::<production_exit::ExitGate>()
                    .check_ticket(ticket)?;
                let entered =
                    app.state::<preparation_gate::PreparationGate>().commit(
                        Some(&preparation_id),
                        || {
                            app.state::<production_exit::ExitGate>().commit(ticket, || {
                            app.state::<EntryIntent>().commit(&preparation_id, false, || request(
                                &app,
                                "POST",
                                "/operator/production",
                                json!({"action":"enter","expectedRevision":view.revision}),
                            ))
                        })
                        },
                    )?;
                if crate::lifecycle_contract::production_view(&entered)?.mode != "live" {
                    return Err("制作进入状态未确认。".into());
                }
                return present_entry(&app, &preparation_id, ticket, &expected_url);
            }
            let prior = app.state::<preparation_gate::PreparationGate>().commit(Some(&preparation_id), || {
                app.state::<production_exit::ExitGate>().commit(ticket, || {
                    app.state::<EntryIntent>().commit(&preparation_id, true, || {
                        accept_automatic(&app, &preparation_id, ticket, json!({
                            "action":"start", "id":preparation_id, "revision":view.revision,
                            "preserve":preserve_settings, "externalPid":external_pid, "externalCreated":external_created
                        }))
                    })
                })
            })?;
            if let Some((old, _)) = prior.filter(|(old,_)|old!=&preparation_id) {
                preparation_gate::retire_preparation(&app,&old);
            }
            Ok(())
        })
    })
    .await
    .map_err(|_| "进入工作台未完成。".to_string())
    .and_then(|result| result);
    intent_app.state::<EntryIntent>().finish(&intent_id);
    if !intent_app
        .state::<HostState>()
        .entry_ticket
        .lock()
        .map_err(|_| "启动状态不可用。")?
        .as_ref()
        .is_some_and(|(id, _)| id == &intent_id)
    {
        preparation_gate::retire_preparation(&intent_app, &intent_id);
    }
    result
}
