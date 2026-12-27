//! Native GSI operations and preparation guards.
use crate::{
    cs2_diagnostics, gsi_installation::Gsi, managed_cs2, preparation_gate, production_exit,
    startup_log::DesktopLog,
};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

pub(crate) static GSI_OPERATION_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn native_status(log: &DesktopLog) -> Result<serde_json::Value, String> {
    let _guard = GSI_OPERATION_LOCK
        .lock()
        .map_err(|_| "GSI 操作状态不可用。")?;
    Ok(Gsi::new(log).status())
}

pub(crate) async fn status(log: DesktopLog) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        native_status(&log).map(|value| cs2_diagnostics::gsi_status(&value))
    })
    .await
    .map_err(|_| "GSI 状态读取失败。".to_string())?
}

pub(crate) async fn ensure(
    app: tauri::AppHandle,
    log: DesktopLog,
    preparation_id: Option<String>,
    diagnostic_operation_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let diagnostic_log = log.clone();
    let command_log = log.clone();
    let native_operation_id = diagnostic_operation_id.clone();
    let diagnostic_result = async {
        tauri::async_runtime::spawn_blocking({
            let command_log = command_log.clone();
            let native_operation_id = native_operation_id.clone();
            move || {
                let _guard = GSI_OPERATION_LOCK.lock().map_err(|error| {
                    command_log.preserve_error(
                        "ensure_gsi",
                        native_operation_id.as_deref(),
                        &error,
                        "GSI 操作状态不可用。",
                    )
                })?;
                let gate = app.state::<preparation_gate::PreparationGate>();
                let exit_ticket = match preparation_id.as_deref() {
                    Some(id) => preparation_gate::preparation_ticket(&app, id)?,
                    None => app
                        .state::<production_exit::ExitGate>()
                        .presentation_ticket()?,
                };
                let verify_exit = || {
                    app.state::<production_exit::ExitGate>()
                        .check_ticket(exit_ticket)
                };
                let guard = preparation_gate::PreparationGuard {
                    gate: Some(gate.inner()),
                    id: preparation_id.as_deref(),
                    verify: preparation_id
                        .as_ref()
                        .map(|_| &verify_exit as &dyn Fn() -> Result<(), String>),
                    exit: preparation_id.as_ref().map(|_| {
                        (
                            app.state::<production_exit::ExitGate>().inner(),
                            exit_ticket,
                        )
                    }),
                };
                let gsi = Gsi::new(&log);
                if preparation_id.is_some() {
                    guard.commit(|| gsi.install(None, true))?;
                } else {
                    gsi.install(None, true)?;
                }
                let result = gsi.status();
                if preparation_id.is_some() {
                    guard.check()?;
                }
                Ok(cs2_diagnostics::gsi_status(&result))
            }
        })
        .await
        .map_err(|error| {
            command_log.preserve_error(
                "ensure_gsi",
                native_operation_id.as_deref(),
                &error,
                "GSI 自动配置未完成。".to_string(),
            )
        })?
    }
    .await;
    diagnostic_log.native_outcome(
        "ensure_gsi",
        diagnostic_operation_id.as_deref(),
        &diagnostic_result,
    );
    diagnostic_result
}

pub(crate) async fn configure(
    app: tauri::AppHandle,
    restore: bool,
    choose: bool,
    diagnostic_operation_id: Option<String>,
) -> Result<(), String> {
    let diagnostic_log = app.state::<DesktopLog>().inner().clone();
    let command_log = diagnostic_log.clone();
    let native_operation_id = diagnostic_operation_id.clone();
    let diagnostic_result: Result<(), String> = async move {
        tauri::async_runtime::spawn_blocking({
            let command_log = command_log.clone();
            let native_operation_id = native_operation_id.clone();
            move || {
                let _guard = GSI_OPERATION_LOCK.lock().map_err(|error| {
                    command_log.preserve_error(
                        "configure_gsi",
                        native_operation_id.as_deref(),
                        &error,
                        "GSI 操作状态不可用。",
                    )
                })?;
                let root = if choose {
                    let Some(file) = app.dialog().file().blocking_pick_folder() else {
                        return Ok(());
                    };
                    Some(file.into_path().map_err(|error| {
                        command_log.preserve_error(
                            "configure_gsi",
                            native_operation_id.as_deref(),
                            &error,
                            "安装目录无效。",
                        )
                    })?)
                } else {
                    None
                };
                let log = app.state::<DesktopLog>();
                let gsi = Gsi::new(&log);
                if restore {
                    gsi.restore()
                } else {
                    gsi.install(root.as_deref(), false)
                }
            }
        })
        .await
        .map_err(|error| {
            command_log.preserve_error(
                "configure_gsi",
                native_operation_id.as_deref(),
                &error,
                "GSI 配置工具未能启动。".to_string(),
            )
        })?
    }
    .await;
    diagnostic_log.native_outcome(
        "configure_gsi",
        diagnostic_operation_id.as_deref(),
        &diagnostic_result,
    );
    diagnostic_result
}

pub(crate) async fn select_installation(
    app: tauri::AppHandle,
    executable: bool,
    diagnostic_operation_id: Option<String>,
) -> Result<bool, String> {
    let diagnostic_log = app.state::<DesktopLog>().inner().clone();
    let command_log = diagnostic_log.clone();
    let native_operation_id = diagnostic_operation_id.clone();
    let diagnostic_result: Result<bool, String> = async move {
        tauri::async_runtime::spawn_blocking({
            let command_log = command_log.clone();
            let native_operation_id = native_operation_id.clone();
            move || {
                let managed = app.state::<Mutex<managed_cs2::ManagedCs2>>();
                let cs2 = managed.lock().map_err(|error| {
                    command_log.preserve_error(
                        "select_cs2_installation",
                        native_operation_id.as_deref(),
                        &error,
                        "CS2 配置状态不可用。",
                    )
                })?;
                if cs2.status()?.pending {
                    return Err("请先退出 CS2 并恢复设置，再更改安装位置。".into());
                }
                let _guard = GSI_OPERATION_LOCK.lock().map_err(|error| {
                    command_log.preserve_error(
                        "select_cs2_installation",
                        native_operation_id.as_deref(),
                        &error,
                        "GSI 操作状态不可用。",
                    )
                })?;
                let dialog = app.dialog().file().set_title("选择 CS2 安装位置");
                let file = if executable {
                    dialog.add_filter("CS2 程序", &["exe"]).blocking_pick_file()
                } else {
                    dialog.blocking_pick_folder()
                };
                let Some(file) = file else {
                    return Ok(false);
                };
                let path = file.into_path().map_err(|error| {
                    command_log.preserve_error(
                        "select_cs2_installation",
                        native_operation_id.as_deref(),
                        &error,
                        "安装位置无效。",
                    )
                })?;
                let found = crate::steam_installation::from_input(&path)
                    .map_err(|error| error.message())?;
                crate::steam_installation::save_selection(&command_log, &found.root)?;
                Gsi::new(&command_log)
                    .install(Some(&found.root), true)
                    .map_err(|error| {
                        format!("已保存 CS2 安装位置，自动安装 GSI 未完成。{error}")
                    })?;
                Ok(true)
            }
        })
        .await
        .map_err(|error| {
            command_log.preserve_error(
                "select_cs2_installation",
                native_operation_id.as_deref(),
                &error,
                "安装位置选择未完成。".to_string(),
            )
        })?
    }
    .await;
    diagnostic_log.native_outcome(
        "select_cs2_installation",
        diagnostic_operation_id.as_deref(),
        &diagnostic_result,
    );
    diagnostic_result
}

pub(crate) async fn open_config_directory(
    log: DesktopLog,
    diagnostic_operation_id: Option<String>,
) -> Result<(), String> {
    let diagnostic_log = log.clone();
    let command_log = diagnostic_log.clone();
    let native_operation_id = diagnostic_operation_id.clone();
    let diagnostic_result: Result<(), String> = async move {
        let log = log.clone();
        tauri::async_runtime::spawn_blocking({
            let command_log = command_log.clone();
            let native_operation_id = native_operation_id.clone();
            move || {
                let _guard = GSI_OPERATION_LOCK.lock().map_err(|error| {
                    command_log.preserve_error(
                        "open_cs2_config_directory",
                        native_operation_id.as_deref(),
                        &error,
                        "GSI 操作状态不可用。",
                    )
                })?;
                let result = Gsi::new(&log).status();
                let path = result["cfgPath"]
                    .as_str()
                    .map(PathBuf::from)
                    .and_then(|path| path.parent().map(Path::to_path_buf))
                    .filter(|path| path.is_dir())
                    .ok_or("尚未找到配置文件夹，请先选择 CS2 安装位置。")?;
                let explorer = PathBuf::from(
                    std::env::var_os("SystemRoot").ok_or("Windows 系统目录不可用。")?,
                )
                .join("explorer.exe");
                Command::new(explorer).arg(path).spawn().map_err(|error| {
                    command_log.preserve_error(
                        "open_cs2_config_directory",
                        native_operation_id.as_deref(),
                        &error,
                        "配置文件夹无法打开。",
                    )
                })?;
                Ok(())
            }
        })
        .await
        .map_err(|error| {
            command_log.preserve_error(
                "open_cs2_config_directory",
                native_operation_id.as_deref(),
                &error,
                "配置文件夹无法打开。".to_string(),
            )
        })?
    }
    .await;
    diagnostic_log.native_outcome(
        "open_cs2_config_directory",
        diagnostic_operation_id.as_deref(),
        &diagnostic_result,
    );
    diagnostic_result
}
