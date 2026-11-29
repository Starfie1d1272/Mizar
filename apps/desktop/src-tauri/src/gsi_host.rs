//! Host ownership of GSI script execution and preparation guards.
use crate::{
    cs2_diagnostics, managed_cs2, powershell, preparation_gate, production_exit,
    startup_log::DesktopLog,
};
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

pub(crate) static GSI_OPERATION_LOCK: Mutex<()> = Mutex::new(());

fn select_unique_executable(paths: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let mut unique: Option<PathBuf> = None;
    for candidate in paths {
        if let Some(existing) = unique.as_ref() {
            if !crate::cs2_process::same_executable(existing, &candidate.to_string_lossy()) {
                return None;
            }
            continue;
        }
        unique = Some(candidate);
    }
    unique
}

fn running_cs2_executable(log: &DesktopLog) -> Option<PathBuf> {
    if let Ok(Some(record)) = crate::cs2_session::SessionStore::new(log.state_root.clone()).load() {
        if let Some(expected) = record.process_identity() {
            if let Ok(Some(process)) = crate::cs2_process::verified_process(Some(&expected), log) {
                return Some(process.executable);
            }
        }
    }
    let pids = crate::cs2_process::cs2_pids(log).ok()?;
    let mut executables = Vec::new();
    for pid in pids {
        let Ok(Some(process)) = crate::cs2_process::open(pid, log) else {
            continue;
        };
        if !process.is_running() {
            continue;
        }
        let Ok(Some((_, actual))) = crate::cs2_process::read_identity(&process, log) else {
            continue;
        };
        executables.push(actual);
    }
    select_unique_executable(executables)
}

pub(crate) fn gsi_script(
    name: &str,
    root: Option<&Path>,
    timeout: Duration,
    log: &DesktopLog,
) -> Result<String, String> {
    let bundle = crate::host_runtime::bundle_root()?;
    let mut command = powershell::background();
    command
        .args(["-ExecutionPolicy", "Bypass", "-File"])
        .arg(bundle.join("resources/scripts").join(name))
        .current_dir(&bundle);
    if name != "gsi-status.ps1" {
        command.arg("-Product");
    }
    if let Some(path) = root {
        command.arg("-Cs2Root").arg(powershell::provider_path(path));
    } else if name != "restore-gsi.ps1" {
        if let Some(executable) = running_cs2_executable(log) {
            command.env(
                "MIZAR_RUNNING_CS2_EXE",
                powershell::provider_path(&executable),
            );
        }
    }
    let operation = match name {
        "gsi-status.ps1" => "CS2 与 GSI 检测",
        "install-gsi.ps1" => "安装 GSI",
        "restore-gsi.ps1" => "恢复 GSI",
        "select-cs2-installation.ps1" => "保存 CS2 安装位置",
        _ => "CS2 配置",
    };
    powershell::run(command, log, operation, timeout)
}

pub(crate) async fn status(log: DesktopLog) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = GSI_OPERATION_LOCK
            .lock()
            .map_err(|_| "GSI 操作状态不可用。")?;
        let output = gsi_script("gsi-status.ps1", None, Duration::from_secs(20), &log)?;
        let result = powershell::parse(&log, "GSI 检测", &output)?;
        Ok(cs2_diagnostics::gsi_status(&result))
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
                if preparation_id.is_some() {
                    guard.commit(|| {
                        gsi_script("ensure-gsi.ps1", None, Duration::from_secs(45), &log)
                            .map(|_| ())
                    })?;
                } else {
                    gsi_script("ensure-gsi.ps1", None, Duration::from_secs(45), &log)?;
                }
                let output = gsi_script("gsi-status.ps1", None, Duration::from_secs(20), &log)?;
                let result = powershell::parse(&log, "GSI 检测", &output)?;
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
                gsi_script(
                    if restore {
                        "restore-gsi.ps1"
                    } else {
                        "install-gsi.ps1"
                    },
                    root.as_deref(),
                    Duration::from_secs(45),
                    &app.state::<DesktopLog>(),
                )?;
                Ok(())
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
                gsi_script(
                    "select-cs2-installation.ps1",
                    Some(&path),
                    Duration::from_secs(20),
                    &app.state::<DesktopLog>(),
                )?;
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
                let output = gsi_script("gsi-status.ps1", None, Duration::from_secs(20), &log)?;
                let result = powershell::parse(&log, "GSI 检测", &output)?;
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

#[cfg(test)]
mod tests {
    use super::select_unique_executable;
    use std::path::PathBuf;

    #[test]
    fn select_unique_executable_returns_single_or_case_insensitive_duplicate() {
        let path =
            r"C:\Steam\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe";
        let lower =
            r"c:\steam\steamapps\common\counter-strike global offensive\game\bin\win64\cs2.exe";
        assert_eq!(
            select_unique_executable([PathBuf::from(path)]),
            Some(PathBuf::from(path))
        );
        assert!(select_unique_executable([PathBuf::from(path), PathBuf::from(lower)]).is_some());
    }

    #[test]
    fn select_unique_executable_rejects_empty_or_distinct_installations() {
        assert_eq!(select_unique_executable(Vec::new()), None);
        assert_eq!(
            select_unique_executable([
                PathBuf::from(
                    r"C:\Steam\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe"
                ),
                PathBuf::from(
                    r"D:\SteamLibrary\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe"
                ),
            ]),
            None
        );
    }
}
