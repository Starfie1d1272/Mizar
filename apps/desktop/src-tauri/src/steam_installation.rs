//! Discover Windows Steam/CS2 installations without changing Steam or game state.
use crate::{cs2_frame_rate::lex, cs2_process, cs2_session::atomic_write, startup_log::DesktopLog};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::{Component, Path, PathBuf},
};
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY},
    RegKey,
};

const CS2_APP_ID: &str = "730";
const STEAM_KEY: &str = r"SOFTWARE\Valve\Steam";
const STEAM_ACTIVE_KEY: &str = r"SOFTWARE\Valve\Steam\ActiveProcess";
const UNINSTALL_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Steam App 730";

#[derive(Debug)]
pub(crate) struct Installation {
    pub root: PathBuf,
    pub executable: PathBuf,
    pub cfg: PathBuf,
}
#[derive(Debug)]
pub(crate) struct DiscoveryError {
    pub code: &'static str,
    pub count: usize,
}
impl From<&'static str> for DiscoveryError {
    fn from(code: &'static str) -> Self {
        Self { code, count: 0 }
    }
}
impl DiscoveryError {
    pub(crate) fn message(&self) -> String {
        crate::cs2_diagnostics::message(self.code).into()
    }
}

fn registry_values(key: &str, values: &[&str]) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for flags in [KEY_READ | KEY_WOW64_32KEY, KEY_READ | KEY_WOW64_64KEY] {
            if let Ok(key) = RegKey::predef(hive).open_subkey_with_flags(key, flags) {
                paths.extend(
                    values
                        .iter()
                        .filter_map(|value| key.get_value::<String, _>(value).ok())
                        .map(PathBuf::from),
                );
            }
        }
    }
    paths
}

pub(crate) fn active_account() -> Option<u32> {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(STEAM_ACTIVE_KEY)
        .ok()?
        .get_value::<u32, _>("ActiveUser")
        .ok()
        .filter(|value| *value != 0)
}

pub(crate) fn install_roots() -> Vec<PathBuf> {
    let mut roots = registry_values(STEAM_KEY, &["InstallPath", "SteamPath"]);
    for name in ["ProgramFiles", "ProgramFiles(x86)", "STEAMROOT"] {
        if let Some(root) = std::env::var_os(name).map(PathBuf::from) {
            roots.push(root.join("Steam"));
            roots.push(root);
        }
    }
    unique_existing(roots, Path::is_dir)
}

fn unique_existing(
    paths: impl IntoIterator<Item = PathBuf>,
    predicate: fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut unique = Vec::new();
    for path in paths {
        if !path.is_absolute() || !predicate(&path) {
            continue;
        }
        if let Ok(path) = fs::canonicalize(path) {
            if !unique
                .iter()
                .any(|seen: &PathBuf| cs2_process::same_executable(seen, &path.to_string_lossy()))
            {
                unique.push(path);
            }
        }
    }
    unique
}

fn installation(root: &Path) -> Option<Installation> {
    let root = fs::canonicalize(root).ok()?;
    let executable = root.join("game/bin/win64/cs2.exe");
    let cfg = root.join("game/csgo/cfg");
    if !executable.is_file() || !cfg.is_dir() {
        return None;
    }
    Some(Installation {
        root,
        executable,
        cfg,
    })
}

pub(crate) fn from_input(path: &Path) -> Result<Installation, DiscoveryError> {
    if !path.is_absolute() {
        return Err("selected-path-invalid".into());
    }
    let path = fs::canonicalize(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            "selected-path-missing"
        } else {
            "access-denied"
        }
    })?;
    let start = if path.is_file() {
        if !path
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("cs2.exe"))
        {
            return Err("selected-path-invalid".into());
        }
        path.parent().ok_or("selected-path-invalid")?
    } else {
        &path
    };
    let result = start
        .ancestors()
        .take(6)
        .find_map(installation)
        .ok_or("selected-path-invalid")?;
    if path.is_file() && !cs2_process::same_executable(&result.executable, &path.to_string_lossy())
    {
        return Err("selected-path-invalid".into());
    }
    Ok(result)
}

pub(crate) fn read_text(path: &Path, limit: usize) -> io::Result<String> {
    let metadata = path.metadata()?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Steam metadata exceeds size limit or is not a file",
        ));
    }
    let mut text = String::new();
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_string(&mut text)?;
    if text.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Steam metadata exceeds size limit",
        ));
    }
    Ok(text)
}

enum KeyValue {
    Text(String),
    Section(BTreeMap<String, KeyValue>),
}
impl KeyValue {
    fn get(&self, name: &str) -> Option<&Self> {
        match self {
            Self::Section(values) => values.get(&name.to_ascii_lowercase()),
            Self::Text(_) => None,
        }
    }
    fn text(&self) -> Option<&str> {
        match self {
            Self::Text(text) => Some(text),
            Self::Section(_) => None,
        }
    }
}

fn parse_vdf(text: &str) -> Result<KeyValue, &'static str> {
    fn section(
        tokens: &[crate::cs2_frame_rate::Token],
        cursor: &mut usize,
        depth: usize,
    ) -> Result<KeyValue, &'static str> {
        if depth > 32 {
            return Err("metadata-invalid");
        }
        let mut values = BTreeMap::new();
        while let Some(key) = tokens.get(*cursor) {
            *cursor += 1;
            if !key.quoted && key.value == "}" && depth > 0 {
                return Ok(KeyValue::Section(values));
            }
            if !key.quoted && matches!(key.value.as_str(), "{" | "}") {
                return Err("metadata-invalid");
            }
            let value = tokens.get(*cursor).ok_or("metadata-invalid")?;
            *cursor += 1;
            let entry = match (value.quoted, value.value.as_str()) {
                (false, "{") => section(tokens, cursor, depth + 1)?,
                (false, "}") => return Err("metadata-invalid"),
                _ => KeyValue::Text(value.value.clone()),
            };
            if values
                .insert(key.value.to_ascii_lowercase(), entry)
                .is_some()
            {
                return Err("metadata-invalid");
            }
        }
        if depth == 0 {
            Ok(KeyValue::Section(values))
        } else {
            Err("metadata-invalid")
        }
    }
    let tokens = lex(text, false).map_err(|_| "metadata-invalid")?;
    section(&tokens, &mut 0, 0)
}

fn read_vdf(path: &Path) -> Result<Option<KeyValue>, &'static str> {
    match read_text(path, 1024 * 1024) {
        Ok(text) => parse_vdf(&text).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("metadata-invalid"),
    }
}

fn library_paths(root: &Path, failed: &mut bool) -> Vec<PathBuf> {
    let mut libraries = vec![root.to_path_buf()];
    for file in ["steamapps/libraryfolders.vdf", "config/libraryfolders.vdf"] {
        match read_vdf(&root.join(file)) {
            Ok(None) => (),
            Ok(Some(data)) => match data.get("libraryfolders") {
                Some(KeyValue::Section(entries)) => {
                    libraries.extend(entries.iter().filter_map(|(key, value)| {
                        key.parse::<u32>().ok()?;
                        value
                            .text()
                            .or_else(|| value.get("path").and_then(KeyValue::text))
                            .map(PathBuf::from)
                    }));
                    break;
                }
                _ => *failed = true,
            },
            Err(_) => *failed = true,
        }
    }
    libraries
}

fn manifest_directory(value: &KeyValue) -> Option<&str> {
    let app = value.get("AppState")?;
    if app.get("appid")?.text()? != CS2_APP_ID {
        return None;
    }
    let name = app.get("installdir")?.text()?;
    let mut parts = Path::new(name).components();
    if !matches!(parts.next(), Some(Component::Normal(_)))
        || parts.next().is_some()
        || name.contains(['\\', '/', ':'])
        || name.ends_with(['.', ' '])
    {
        return None;
    }
    Some(name)
}

fn selection_path(log: &DesktopLog) -> PathBuf {
    log.state_root.join("data/cs2-installation.json")
}

pub(crate) fn save_selection(log: &DesktopLog, root: &Path) -> Result<(), String> {
    let root = crate::powershell::provider_path(root);
    atomic_write(
        &selection_path(log),
        json!({"version":1,"root":root}).to_string().as_bytes(),
    )
}

fn saved_selection(log: &DesktopLog) -> (Option<Installation>, bool) {
    let read = |path: &Path| -> Result<Value, io::Error> {
        let value = read_text(path, 64 * 1024)?;
        serde_json::from_str(value.trim_start_matches('\u{feff}')).map_err(io::Error::other)
    };
    let stale = match read(&selection_path(log)) {
        Ok(value) => {
            if value["version"] == 1 {
                if let Some(found) = value["root"]
                    .as_str()
                    .and_then(|root| from_input(Path::new(root)).ok())
                {
                    return (Some(found), false);
                }
            }
            true
        }
        Err(error) => error.kind() != io::ErrorKind::NotFound,
    };
    let existing = read(&log.state_root.join("data/gsi-install/install.json"))
        .ok()
        .and_then(|value| from_input(Path::new(value["cfgPath"].as_str()?).parent()?).ok());
    (existing, stale)
}

pub(crate) fn resolve(
    log: &DesktopLog,
    explicit: Option<&Path>,
    owned_executable: Option<&Path>,
) -> Result<Installation, DiscoveryError> {
    if let Some(path) = explicit {
        return from_input(path);
    }
    let (saved, stale) = saved_selection(log);
    let heal = |installation: Installation| {
        if stale {
            let result = save_selection(log, &installation.root);
            log.native_outcome("cs2_installation_selection_repair", None, &result);
        }
        installation
    };
    let paths = if let Some(executable) = owned_executable {
        vec![executable.to_path_buf()]
    } else {
        cs2_process::cs2_pids(log)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|pid| {
                let process = cs2_process::open(pid, log).ok()??;
                cs2_process::identity(&process, log)
                    .ok()
                    .map(|(_, path)| path)
            })
            .collect()
    };
    let mut running = unique_existing(
        paths
            .into_iter()
            .filter_map(|path| from_input(&path).ok().map(|item| item.root)),
        Path::is_dir,
    );
    if running.len() == 1 {
        if let Some(found) = running.pop().as_deref().and_then(installation) {
            return Ok(heal(found));
        }
    }
    if let Some(found) = saved {
        return Ok(heal(found));
    }
    let mut failed = false;
    let libraries = install_roots()
        .into_iter()
        .flat_map(|root| library_paths(&root, &mut failed))
        .collect::<Vec<_>>();
    let mut roots = registry_values(UNINSTALL_KEY, &["InstallLocation"]);
    for library in unique_existing(libraries, Path::is_dir) {
        let common = library.join("steamapps/common");
        match read_vdf(&library.join("steamapps/appmanifest_730.acf")) {
            Ok(Some(manifest)) => match manifest_directory(&manifest) {
                Some(directory) if installation(&common.join(directory)).is_some() => {
                    roots.push(common.join(directory));
                    continue;
                }
                Some(_) => (),
                None => failed = true,
            },
            Err(_) => failed = true,
            Ok(None) => (),
        }
        roots.extend(
            ["Counter-Strike 2", "Counter-Strike Global Offensive"].map(|name| common.join(name)),
        );
    }
    let mut candidates = unique_existing(
        roots
            .into_iter()
            .filter(|root| root.is_absolute() && installation(root).is_some()),
        Path::is_dir,
    );
    match candidates.len() {
        0 => Err(if failed {
            "metadata-invalid"
        } else {
            "installation-not-found"
        }
        .into()),
        1 => candidates
            .pop()
            .as_deref()
            .and_then(installation)
            .map(heal)
            .ok_or("selected-path-invalid".into()),
        count => Err(DiscoveryError {
            code: "multiple-installations",
            count,
        }),
    }
}

pub(crate) fn user_video(steam: &Path, account: u32) -> Result<PathBuf, &'static str> {
    let root = steam.parent().ok_or("steam-path-unavailable")?;
    let tail = PathBuf::from(format!("userdata/{account}/730/local/cfg/cs2_video.txt"));
    let videos = unique_existing(
        std::iter::once(root.to_path_buf())
            .chain(install_roots())
            .map(|root| root.join(&tail)),
        Path::is_file,
    );
    match videos.as_slice() {
        [] => Err("video-config-missing"),
        [path] => Ok(path.clone()),
        _ => Err("video-config-ambiguous"),
    }
}

pub(crate) fn launch_options(steam: &Path, account: u32) -> Result<String, &'static str> {
    let path = steam
        .parent()
        .ok_or("steam-path-unavailable")?
        .join(format!("userdata/{account}/config/localconfig.vdf"));
    let text = match read_text(&path, 8 * 1024 * 1024) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
        Err(_) => return Err("steam-launch-options-invalid"),
    };
    let data = parse_vdf(&text).map_err(|_| "steam-launch-options-invalid")?;
    let mut current = &data;
    for key in [
        "UserLocalConfigStore",
        "Software",
        "Valve",
        "Steam",
        "apps",
        CS2_APP_ID,
    ] {
        if !matches!(current, KeyValue::Section(_)) {
            return Err("steam-launch-options-invalid");
        }
        let Some(value) = current.get(key) else {
            return Ok(String::new());
        };
        current = value;
    }
    if !matches!(current, KeyValue::Section(_)) {
        return Err("steam-launch-options-invalid");
    }
    match current.get("LaunchOptions") {
        Some(v) => v
            .text()
            .filter(|text| text.len() <= 65536)
            .map(str::to_owned)
            .ok_or("steam-launch-options-invalid"),
        None => Ok(String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn app_manifest_is_scoped_to_cs2_and_refuses_path_components() {
        let manifest = |id: &str, path: &str| {
            parse_vdf(&format!(
                r#""AppState" {{ "appid" "{id}" "installdir" "{path}" }}"#
            ))
            .unwrap()
        };
        assert_eq!(manifest_directory(&manifest("730", "CS 2")), Some("CS 2"));
        assert_eq!(manifest_directory(&manifest("400", "CS 2")), None);
        assert_eq!(manifest_directory(&manifest("730", "../CS 2")), None);
    }
}
