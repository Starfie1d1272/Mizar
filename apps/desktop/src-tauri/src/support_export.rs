use std::{
    fs,
    path::{Path, PathBuf},
};
pub(crate) fn save_cli_logs(
    root: &Path,
    state_root: &Path,
    destination: &Path,
) -> Result<(), String> {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    let target = log_destination(&local_logs_root(state_root)?, destination, false)?;
    let node = root.join("resources/runtime/node.exe");
    let script = root.join("resources/app/dist/support/export-logs-cli.js");
    if !node.is_file() || !script.is_file() {
        return save_local_logs(state_root, &target);
    }
    let mut command = std::process::Command::new(node);
    command
        .arg(script)
        .arg(state_root)
        .current_dir(root)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let output = match command.output() {
        Ok(output) if output.status.success() => output,
        // Broken or incomplete local runtime still has the independent raw archive.
        _ => return save_local_logs(state_root, &target),
    };
    let result: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("诊断归档结果无法读取：{error}"))?;
    let export_id = result["exportId"].as_str().ok_or_else(|| {
        let reason = result["error"].as_str().unwrap_or("export_result_missing");
        format!("日志包未能生成：{reason}")
    })?;
    prepare_generated(state_root, export_id)?.save(&target)
}

pub(crate) fn save_local_logs(state_root: &Path, destination: &Path) -> Result<(), String> {
    let source = local_logs_root(state_root)?;
    let target = log_destination(&source, destination, false)?;
    let output = crate::powershell::background()
        .env(
            "MIZAR_EXPORT_LOG_SOURCE",
            crate::powershell::provider_path(&source),
        )
        .env(
            "MIZAR_EXPORT_LOG_DESTINATION",
            crate::powershell::provider_path(&target),
        )
        .args(["-Command", include_str!("export_local_logs.ps1")])
        .output()
        .map_err(|error| format!("无法启动本机日志归档：{error}"))?;
    if !output.status.success() {
        return Err("本机日志包未能写入。请检查保存位置的空间和写入权限。".into());
    }
    Ok(())
}

fn local_logs_root(state_root: &Path) -> Result<std::path::PathBuf, String> {
    let logs = state_root.join("logs");
    if !fs::symlink_metadata(&logs).is_ok_and(|metadata| metadata.is_dir() && plain(&metadata)) {
        return Err("本机日志目录不可用。".into());
    }
    logs.canonicalize()
        .map_err(|error| format!("无法读取本机日志目录：{error}"))
}

fn log_destination(
    source: &Path,
    destination: &Path,
    allow_existing: bool,
) -> Result<std::path::PathBuf, String> {
    let destination = std::path::absolute(destination).map_err(|error| error.to_string())?;
    let parent = destination
        .parent()
        .ok_or("日志包保存位置无效。")?
        .canonicalize()
        .map_err(|error| format!("无法打开保存目录：{error}"))?;
    if parent.starts_with(source) {
        return Err("请选择日志目录以外的保存位置。".into());
    }
    let target = parent.join(destination.file_name().ok_or("日志包文件名无效。")?);
    if target.exists() {
        if !allow_existing {
            return Err("保存位置已有同名文件，请选择新的文件名。".into());
        }
        if target
            .canonicalize()
            .map_err(|error| error.to_string())?
            .starts_with(source)
        {
            return Err("请选择日志目录以外的保存位置。".into());
        }
    }
    Ok(target)
}

fn plain(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    true
}
pub struct PreparedExport {
    source: PathBuf,
    logs: PathBuf,
    filename: String,
}
pub fn prepare_generated(state_root: &Path, export_id: &str) -> Result<PreparedExport, String> {
    let valid = export_id.len() == 36
        && export_id.bytes().enumerate().all(|(i, byte)| {
            if [8, 13, 18, 23].contains(&i) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        });
    if !valid {
        return Err("诊断包编号无效。".into());
    }
    let source = state_root
        .join("support-export")
        .join(format!("{export_id}.zip"));
    let meta = fs::metadata(&source).map_err(|error| format!("诊断包不可用：{error}"))?;
    if !meta.is_file() {
        return Err("诊断包无效。".into());
    }
    Ok(PreparedExport {
        source,
        logs: local_logs_root(state_root)?,
        filename: "mizar-support.zip".into(),
    })
}
impl PreparedExport {
    pub fn suggested_filename(&self) -> &str {
        &self.filename
    }
    pub fn save(self, destination: &Path) -> Result<(), String> {
        let destination = log_destination(&self.logs, destination, true)?;
        if destination.canonicalize().ok() == self.source.canonicalize().ok() {
            return Err("请选择诊断缓存目录以外的保存位置。".into());
        }
        fs::copy(self.source, destination).map_err(|error| format!("诊断包保存失败：{error}"))?;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_export_preserves_large_generated_archives() -> Result<(), String> {
        let root = std::env::temp_dir().join(format!(
            "mizar-support-export-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let io = |error: std::io::Error| error.to_string();
        fs::create_dir_all(root.join("logs")).map_err(io)?;
        fs::create_dir_all(root.join("support-export")).map_err(io)?;
        let id = "3f2b8c1e-0d4a-4b6e-8a1c-9d7e5f402b13";
        let source = root.join("support-export").join(format!("{id}.zip"));
        fs::File::create(&source)
            .and_then(|file| file.set_len(11 * 1024 * 1024))
            .map_err(io)?;
        let output = root.join("saved.zip");
        prepare_generated(&root, id)?.save(&output)?;
        assert_eq!(fs::metadata(&output).map_err(io)?.len(), 11 * 1024 * 1024);
        fs::File::create(&source)
            .and_then(|file| file.set_len(32 * 1024 * 1024 + 1))
            .map_err(io)?;
        prepare_generated(&root, id)?.save(&output)?;
        assert_eq!(
            fs::metadata(&output).map_err(io)?.len(),
            32 * 1024 * 1024 + 1
        );
        fs::remove_dir_all(root).map_err(io)
    }
}
