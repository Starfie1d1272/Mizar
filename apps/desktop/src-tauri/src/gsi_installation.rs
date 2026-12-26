//! Durable GSI installation; pre-existing user files are backed up before writes.
use crate::{
    cs2_process::same_executable, cs2_session::atomic_write, startup_log::DesktopLog,
    steam_installation,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const CFG_NAME: &str = "gamestate_integration_mizar.cfg";
const LEGACY_NAME: &str = "gamestate_integration_rivalhub_broadcast.cfg";
const MAX_FILE: usize = 1024 * 1024;
type Result<T> = std::result::Result<T, &'static str>;
const IO: &str = "access-denied";
const RECORD: &str = "record-unreadable";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallationRecord {
    schema_version: u8,
    cfg_path: PathBuf,
    backup_path: Option<PathBuf>,
    had_existing_config: bool,
    gsi_token: String,
    cfg_fingerprint: String,
    // Persist the intended replacement fingerprint before replacing the file.
    // An interrupted repair must recognize both our old and new bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replacement_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    backup_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_before: Option<String>,
    #[serde(default = "unknown_version")]
    cs2_version: String,
    installed_at: String,
}

fn unknown_version() -> String {
    "unknown".into()
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConflictEntry {
    original_path: PathBuf,
    backup_path: PathBuf,
    fingerprint: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConflictJournal {
    cfg_directory: PathBuf,
    entries: Vec<ConflictEntry>,
}

pub(crate) struct Gsi<'a> {
    log: &'a DesktopLog,
    root: PathBuf,
}
impl<'a> Gsi<'a> {
    pub(crate) fn new(log: &'a DesktopLog) -> Self {
        Self {
            log,
            root: log.state_root.join("data/gsi-install"),
        }
    }

    fn record(&self) -> PathBuf {
        self.root.join("install.json")
    }
    fn backup(&self) -> PathBuf {
        self.root.join(format!("{CFG_NAME}.original"))
    }
    fn journal(&self) -> PathBuf {
        self.root.join("conflicts.json")
    }
    fn failure(&self) -> PathBuf {
        self.log.state_root.join("data/cs2-last-error.json")
    }

    fn installation(
        &self,
        explicit: Option<&Path>,
    ) -> std::result::Result<steam_installation::Installation, steam_installation::DiscoveryError>
    {
        let running = crate::cs2_session::SessionStore::new(self.log.state_root.clone())
            .load()
            .ok()
            .flatten()
            .and_then(|record| record.process_identity())
            .and_then(|identity| {
                crate::cs2_process::verified_process(Some(&identity), self.log)
                    .ok()
                    .flatten()
            })
            .map(|process| process.executable);
        steam_installation::resolve(self.log, explicit, running.as_deref())
    }

    fn token(&self) -> Result<String> {
        let path = self.log.state_root.join("data/gsi-token.txt");
        let read = || match read_bytes(&path)? {
            Some(bytes) => {
                let text = String::from_utf8(bytes)
                    .map_err(|_| RECORD)?
                    .trim()
                    .to_owned();
                if !hash_string(&text) || text.contains(|char: char| char.is_ascii_uppercase()) {
                    return Err(RECORD);
                }
                Ok(Some(text))
            }
            None => Ok(None),
        };
        if let Some(token) = read()? {
            return Ok(token);
        }
        let token = random_hex(32)?;
        match new_file(&path, token.as_bytes()) {
            Ok(()) => Ok(token),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => read()?.ok_or(RECORD),
            Err(_) => Err(IO),
        }
    }

    fn inspect_record(&self) -> Result<Option<Value>> {
        read_json(&self.record())
    }

    fn verify_record(&self, value: Value) -> Result<InstallationRecord> {
        let record: InstallationRecord = serde_json::from_value(value).map_err(|_| RECORD)?;
        let owned = cfg_name(&record.cfg_path, CFG_NAME)
            && record.cfg_path.is_absolute()
            && record.cfg_path.parent().is_some_and(valid_cfg_directory);
        if !owned
            || record.schema_version != 1
            || !hash_string(&record.cfg_fingerprint)
            || !hash_string(&record.gsi_token)
            || record
                .replacement_fingerprint
                .as_deref()
                .is_some_and(|value| !hash_string(value))
            || record
                .expected_before
                .as_deref()
                .is_some_and(|value| !hash_string(value))
            || record.had_existing_config != record.backup_path.is_some()
            || record
                .backup_path
                .as_ref()
                .is_some_and(|path| !same(path, &self.backup()))
            || record
                .backup_fingerprint
                .as_deref()
                .is_some_and(|value| !hash_string(value))
        {
            return Err(RECORD);
        }
        Ok(record)
    }

    fn backup_bytes(&self, record: &InstallationRecord) -> Result<Option<Vec<u8>>> {
        if !record.had_existing_config {
            return Ok(None);
        }
        let bytes = read_bytes(&self.backup())?.ok_or(RECORD)?;
        if record
            .backup_fingerprint
            .as_deref()
            .is_some_and(|hash| !matches_hash(&bytes, hash))
        {
            return Err(RECORD);
        }
        Ok(Some(bytes))
    }

    fn read_journal(&self, directory: &Path) -> Result<ConflictJournal> {
        let Some(journal) = read_json::<ConflictJournal>(&self.journal())? else {
            return Ok(ConflictJournal {
                cfg_directory: clean(directory),
                entries: vec![],
            });
        };
        if !same(&journal.cfg_directory, directory)
            || !valid_cfg_directory(directory)
            || journal.entries.len() > 128
        {
            return Err(RECORD);
        }
        let mut seen = Vec::new();
        for entry in &journal.entries {
            if !entry
                .original_path
                .parent()
                .is_some_and(|path| same(path, directory))
                || !is_sender(&entry.original_path)
                || cfg_name(&entry.original_path, CFG_NAME)
                || !entry
                    .backup_path
                    .parent()
                    .is_some_and(|path| same(path, &self.root.join("conflict-backups")))
                || !hash_string(&entry.fingerprint)
                || seen
                    .iter()
                    .any(|path: &&Path| same(path, &entry.original_path))
                || !read_bytes(&entry.backup_path)?
                    .is_some_and(|bytes| matches_hash(&bytes, &entry.fingerprint))
                || read_bytes(&entry.original_path)?
                    .is_some_and(|bytes| !matches_hash(&bytes, &entry.fingerprint))
            {
                return Err(RECORD);
            }
            seen.push(entry.original_path.as_path());
        }
        Ok(journal)
    }

    fn suspend_conflicts(&self, directory: &Path, paths: Vec<PathBuf>) -> Result<()> {
        let mut journal = self.read_journal(directory)?;
        for path in paths {
            if journal
                .entries
                .iter()
                .any(|entry| same(&entry.original_path, &path))
            {
                continue;
            }
            if journal.entries.len() >= 128 {
                return Err(RECORD);
            }
            let before = read_bytes(&path)?.ok_or(RECORD)?;
            if !points_to_product_port(&before)? {
                return Err(RECORD);
            }
            let backup = self
                .root
                .join("conflict-backups")
                .join(format!("{}.original", random_hex(16)?));
            new_file(&backup, &before).map_err(|_| IO)?;
            journal.entries.push(ConflictEntry {
                original_path: clean(&path),
                backup_path: clean(&backup),
                fingerprint: fingerprint(&before),
            });
            write_json(&self.journal(), &journal)?;
        }
        for entry in self.read_journal(directory)?.entries {
            if let Some(current) = read_bytes(&entry.original_path)? {
                if !matches_hash(&current, &entry.fingerprint) {
                    return Err(RECORD);
                }
                fs::remove_file(&entry.original_path).map_err(|_| IO)?;
            }
        }
        Ok(())
    }

    fn restore_conflicts(&self, directory: &Path, preserve_missing: bool) -> Result<()> {
        let journal = self.read_journal(directory)?;
        if journal.entries.is_empty() {
            return Ok(());
        }
        let archive = preserve_missing && !directory.is_dir();
        for entry in &journal.entries {
            let bytes = read_bytes(&entry.backup_path)?.ok_or(RECORD)?;
            if !matches_hash(&bytes, &entry.fingerprint) {
                return Err(RECORD);
            }
            if archive {
                let name = entry
                    .original_path
                    .file_name()
                    .ok_or(RECORD)?
                    .to_string_lossy();
                let target = self
                    .log
                    .state_root
                    .join("data/gsi-preserved-originals")
                    .join(format!("{}-{name}", random_hex(16)?));
                new_file(&target, &bytes).map_err(|_| IO)?;
                new_file(
                    &target.with_extension("cfg.source.txt"),
                    entry.original_path.to_string_lossy().as_bytes(),
                )
                .map_err(|_| IO)?;
            } else if read_bytes(&entry.original_path)?.is_none() {
                new_file(&entry.original_path, &bytes).map_err(|_| IO)?;
            }
        }
        self.read_journal(directory)?;
        fs::remove_file(self.journal()).map_err(|_| IO)?;
        for entry in journal.entries {
            let _ = fs::remove_file(entry.backup_path);
        }
        Ok(())
    }

    fn materialize(&self, token: &str, template: &Path) -> Result<Vec<u8>> {
        let text = steam_installation::read_text(template, MAX_FILE).map_err(|_| IO)?;
        if text.matches("REPLACE_WITH_GSI_TOKEN").count() != 1 {
            return Err(RECORD);
        }
        Ok(text
            .trim_start_matches('\u{feff}')
            .replace("REPLACE_WITH_GSI_TOKEN", token)
            .into_bytes())
    }

    fn retire_legacy(&self, directory: &Path) -> Result<()> {
        let path = directory.join(LEGACY_NAME);
        if let Some(bytes) = read_bytes(&path)? {
            let target = self
                .log
                .state_root
                .join("data/gsi-preserved-originals")
                .join(format!("{}-{LEGACY_NAME}", random_hex(16)?));
            new_file(&target, &bytes).map_err(|_| IO)?;
            if read_bytes(&path)?.as_deref() != Some(bytes.as_slice()) {
                return Err(RECORD);
            }
            fs::remove_file(path).map_err(|_| IO)?;
        }
        Ok(())
    }

    fn install_inner(
        &self,
        explicit: Option<&Path>,
        automatic: bool,
        template: &Path,
    ) -> Result<()> {
        let found = self.installation(explicit).map_err(|error| error.code)?;
        let directory = found.cfg;
        let path = directory.join(CFG_NAME);
        if !valid_cfg_directory(&directory) {
            return Err(RECORD);
        }
        let conflicts = endpoint_conflicts(&directory)?;
        if automatic
            && (!conflicts.is_empty() || read_bytes(&directory.join(LEGACY_NAME))?.is_some())
        {
            return Err(if conflicts.is_empty() {
                "gsi-file-changed"
            } else {
                "endpoint-conflict"
            });
        }
        let previous = self.inspect_record()?;
        let previous = if let Some(value) = previous {
            let previous = value["cfgPath"].as_str().map(Path::new).ok_or(RECORD)?;
            if cfg_name(previous, LEGACY_NAME) {
                let legacy_dir = previous.parent().ok_or(RECORD)?;
                if !valid_cfg_directory(legacy_dir) || automatic {
                    return Err("gsi-file-changed");
                }
                self.restore_conflicts(legacy_dir, true)?;
                // Preserve rather than delete the former sender before replacing its record.
                self.retire_legacy(legacy_dir)?;
                None
            } else {
                Some(self.verify_record(value)?)
            }
        } else {
            None
        };
        let token = self.token()?;
        let desired = self.materialize(&token, template)?;
        let desired_hash = fingerprint(&desired);
        let current = read_bytes(&path)?;
        let mut record = if let Some(mut previous) = previous {
            if same(&previous.cfg_path, &path) {
                let backup = self.backup_bytes(&previous)?;
                if previous.gsi_token != token {
                    return Err(RECORD);
                }
                previous.backup_fingerprint = backup.as_deref().map(fingerprint);
                previous
            } else {
                self.restore_conflicts(previous.cfg_path.parent().ok_or(RECORD)?, true)?;
                let backup = self.backup_bytes(&previous)?;
                let previous_current = read_bytes(&previous.cfg_path)?;
                if let Some(bytes) = previous_current.as_deref() {
                    if installed_hash(&previous, bytes) {
                        restore_sender(&previous.cfg_path, bytes, backup.as_deref())?;
                    } else if explicit.is_none() {
                        return Err("gsi-previous-file-changed");
                    }
                }
                // End the old verified transaction before recording a new target.
                // Keep its original backup in a separate archive if its sender changed.
                if let Some(bytes) = backup {
                    let path = self
                        .log
                        .state_root
                        .join("data/gsi-preserved-originals")
                        .join(format!("{}-{CFG_NAME}.original", random_hex(16)?));
                    new_file(&path, &bytes).map_err(|_| IO)?;
                }
                fs::remove_file(self.record()).map_err(|_| IO)?;
                if previous.had_existing_config {
                    fs::remove_file(self.backup()).map_err(|_| IO)?;
                }
                self.new_record(&path, current.as_deref(), &token, &desired_hash)?
            }
        } else {
            self.new_record(&path, current.as_deref(), &token, &desired_hash)?
        };
        if !automatic {
            self.retire_legacy(&directory)?;
            self.suspend_conflicts(
                &directory,
                conflicts
                    .into_iter()
                    .filter(|path| !cfg_name(path, LEGACY_NAME))
                    .collect(),
            )?;
        }
        if current.as_deref() != Some(desired.as_slice()) {
            if current.as_deref().is_some_and(|bytes| {
                !installed_hash(&record, bytes)
                    && !record
                        .expected_before
                        .as_deref()
                        .is_some_and(|hash| matches_hash(bytes, hash))
            }) {
                let repairs = self
                    .log
                    .state_root
                    .join("data/gsi-repairs")
                    .join(random_hex(16)?);
                if let Some(old) = read_bytes(&self.record())? {
                    new_file(&repairs.join("install.json"), &old).map_err(|_| IO)?;
                }
                if let Some(bytes) = &current {
                    new_file(&repairs.join(format!("{CFG_NAME}.before-repair")), bytes)
                        .map_err(|_| IO)?;
                }
            }
            record.replacement_fingerprint = Some(desired_hash.clone());
            record.expected_before = current.as_deref().map(fingerprint);
            write_json(&self.record(), &record)?;
            if read_bytes(&path)? != current {
                return Err(RECORD);
            }
            if current.is_none() {
                new_file(&path, &desired).map_err(|_| IO)?;
            } else {
                atomic_write(&path, &desired).map_err(|_| IO)?;
            }
            if read_bytes(&path)?.as_deref() != Some(desired.as_slice()) {
                return Err(RECORD);
            }
        }
        record.cfg_fingerprint = desired_hash;
        record.replacement_fingerprint = None;
        record.expected_before = None;
        if self.inspect_record()?.as_ref()
            != Some(&serde_json::to_value(&record).map_err(|_| RECORD)?)
        {
            write_json(&self.record(), &record)?;
        }
        Ok(())
    }

    fn new_record(
        &self,
        path: &Path,
        current: Option<&[u8]>,
        token: &str,
        desired_hash: &str,
    ) -> Result<InstallationRecord> {
        if let Some(bytes) = current {
            new_file(&self.backup(), bytes).map_err(|_| RECORD)?;
        } else if read_bytes(&self.backup())?.is_some() {
            return Err(RECORD);
        }
        let record = InstallationRecord {
            schema_version: 1,
            cfg_path: clean(path),
            backup_path: current.map(|_| clean(&self.backup())),
            had_existing_config: current.is_some(),
            gsi_token: token.into(),
            cfg_fingerprint: desired_hash.into(),
            replacement_fingerprint: None,
            backup_fingerprint: current.map(fingerprint),
            expected_before: current.map(fingerprint),
            cs2_version: unknown_version(),
            installed_at: chrono::Utc::now().to_rfc3339(),
        };
        if let Err(error) = write_json(&self.record(), &record) {
            if current.is_some() && self.inspect_record().ok().flatten().is_none() {
                let _ = fs::remove_file(self.backup());
            }
            return Err(error);
        }
        Ok(record)
    }

    pub(crate) fn install(
        &self,
        explicit: Option<&Path>,
        automatic: bool,
    ) -> std::result::Result<(), String> {
        let result = crate::host_runtime::bundle_root()
            .map_err(|_| IO)
            .and_then(|root| {
                self.install_inner(
                    explicit,
                    automatic,
                    &root.join("resources/config/gamestate_integration_mizar.cfg.template"),
                )
            });
        self.operation("install", result)
    }

    fn restore_inner(&self) -> Result<()> {
        let Some(raw) = self.inspect_record()? else {
            if let Some(journal) = read_json::<ConflictJournal>(&self.journal())? {
                self.restore_conflicts(&journal.cfg_directory, false)?;
            }
            return Ok(());
        };
        let record = self.verify_record(raw)?;
        self.restore_conflicts(record.cfg_path.parent().ok_or(RECORD)?, false)?;
        let backup = self.backup_bytes(&record)?;
        match read_bytes(&record.cfg_path)?.as_deref() {
            Some(current) if installed_hash(&record, current) => {
                restore_sender(&record.cfg_path, current, backup.as_deref())?
            }
            Some(current) if backup.as_deref() == Some(current) => (),
            None if backup.is_some() && record.expected_before.is_some() => {
                let bytes = backup.as_deref().ok_or(RECORD)?;
                if !record
                    .expected_before
                    .as_deref()
                    .is_some_and(|hash| matches_hash(bytes, hash))
                {
                    return Err("gsi-file-changed");
                }
                new_file(&record.cfg_path, bytes).map_err(|_| IO)?;
            }
            None if backup.is_none() => (),
            _ => return Err("gsi-file-changed"),
        }
        fs::remove_file(self.record()).map_err(|_| IO)?;
        if backup.is_some() {
            fs::remove_file(self.backup()).map_err(|_| IO)?;
        }
        Ok(())
    }

    pub(crate) fn restore(&self) -> std::result::Result<(), String> {
        self.operation("restore", self.restore_inner())
    }

    fn operation(&self, stage: &str, outcome: Result<()>) -> std::result::Result<(), String> {
        match outcome {
            Ok(()) => {
                let _ = fs::remove_file(self.failure());
                Ok(())
            }
            Err(code) => {
                let record = json!({"code": code, "stage": stage});
                self.log
                    .event("gsi_configuration", "failure", Some(&record.to_string()));
                let _ = write_json(&self.failure(), &record);
                Err(crate::cs2_diagnostics::message(code).into())
            }
        }
    }

    pub(crate) fn status(&self) -> Value {
        let mut issues = vec![];
        let mut read_failed = false;
        let (found, candidate_count) = match self.installation(None) {
            Ok(found) => (Some(found), 1),
            Err(error) => {
                issues.push(error.code);
                (None, error.count)
            }
        };
        let mut path = found
            .as_ref()
            .map(|installation| installation.cfg.join(CFG_NAME));
        let mut installed = false;
        let mut file_conflict = false;
        match self
            .inspect_record()
            .and_then(|raw| raw.map(|raw| self.verify_record(raw)).transpose())
        {
            Ok(Some(record)) => {
                if path.is_none() {
                    path = Some(record.cfg_path.clone());
                }
                match read_bytes(&record.cfg_path) {
                    Ok(Some(bytes)) => {
                        let same_target = path
                            .as_ref()
                            .is_some_and(|path| same(path, &record.cfg_path));
                        installed = same_target && installed_hash(&record, &bytes);
                        if !installed_hash(&record, &bytes) {
                            file_conflict = true;
                            issues.push(if same_target {
                                "gsi-file-changed"
                            } else {
                                "gsi-previous-file-changed"
                            });
                        }
                    }
                    Ok(None)
                        if path
                            .as_ref()
                            .is_some_and(|path| same(path, &record.cfg_path)) =>
                    {
                        file_conflict = true;
                        issues.push("gsi-file-missing");
                    }
                    Ok(None) => (),
                    Err(_) => {
                        read_failed = true;
                        issues.push(RECORD);
                    }
                }
            }
            Ok(None) if path.as_ref().is_some_and(|path| path.exists()) => {
                file_conflict = true;
                issues.push("gsi-file-changed");
            }
            Ok(None) => (),
            Err(_) => {
                read_failed = true;
                issues.push(RECORD);
            }
        }
        if !installed && self.journal().exists() {
            file_conflict = true;
            issues.push("operation-failed");
        }
        let mut conflicts = match path
            .as_deref()
            .and_then(Path::parent)
            .filter(|path| path.is_dir())
            .map(endpoint_conflicts)
        {
            Some(Ok(conflicts)) => conflicts,
            Some(Err(_)) => {
                read_failed = true;
                issues.push("status-unreadable");
                vec![]
            }
            None => vec![],
        };
        let count = conflicts.len();
        if count > 0 {
            issues.push("endpoint-conflict");
        }
        conflicts.truncate(32);
        issues.dedup();
        json!({"detected":found.is_some(),"installed":installed,"conflict":file_conflict || count > 0,"fileConflict":file_conflict,
            "endpointConflict":count > 0,"readFailed":read_failed,"cfgPath":path.as_deref().map(clean),
            "candidateCount":candidate_count,"issueCodes":issues,"conflictFiles":conflicts,"conflictCount":count,
            "lastOperation":read_json::<Value>(&self.failure()).ok().flatten()})
    }
}

fn clean(path: &Path) -> PathBuf {
    crate::powershell::provider_path(path)
}
fn same(left: &Path, right: &Path) -> bool {
    same_executable(left, &right.to_string_lossy())
}
fn cfg_name(path: &Path, name: &str) -> bool {
    path.file_name()
        .is_some_and(|file| file.eq_ignore_ascii_case(name))
}
fn valid_cfg_directory(path: &Path) -> bool {
    path.is_absolute()
        && !path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
        && path
            .ancestors()
            .zip(["cfg", "csgo", "game"])
            .all(|(path, name)| cfg_name(path, name))
        && path.ancestors().nth(3).is_some()
}
fn is_sender(path: &Path) -> bool {
    path.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
        let name = s.to_ascii_lowercase();
        name.starts_with("gamestate_integration_") && name.ends_with(".cfg")
    })
}
fn endpoint_pattern() -> &'static regex::Regex {
    static PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    PATTERN.get_or_init(|| {
        regex::Regex::new(
            r#"(?im)^\s*"uri"\s+"https?://(?:127\.0\.0\.1|localhost):3000(?:[/?#"]|$)"#,
        )
        .expect("fixed endpoint pattern")
    })
}
fn points_to_product_port(bytes: &[u8]) -> Result<bool> {
    let text = std::str::from_utf8(bytes).map_err(|_| RECORD)?;
    Ok(endpoint_pattern().is_match(text.trim_start_matches('\u{feff}')))
}
fn endpoint_conflicts(directory: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in fs::read_dir(directory).map_err(|_| IO)? {
        let path = entry.map_err(|_| IO)?.path();
        if is_sender(&path) && !cfg_name(&path, CFG_NAME) && path.is_file() {
            let data = read_bytes(&path)?.ok_or(RECORD)?;
            if points_to_product_port(&data)? {
                files.push(clean(&path));
            }
        }
    }
    files.sort();
    Ok(files)
}
fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn matches_hash(bytes: &[u8], expected: &str) -> bool {
    fingerprint(bytes).eq_ignore_ascii_case(expected)
}
fn hash_string(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}
fn installed_hash(record: &InstallationRecord, bytes: &[u8]) -> bool {
    matches_hash(bytes, &record.cfg_fingerprint)
        || record
            .replacement_fingerprint
            .as_deref()
            .is_some_and(|hash| matches_hash(bytes, hash))
}
fn random_hex(bytes: usize) -> Result<String> {
    let mut value = vec![0u8; bytes];
    getrandom::fill(&mut value).map_err(|_| IO)?;
    Ok(value
        .into_iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}
fn read_bytes(path: &Path) -> Result<Option<Vec<u8>>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(IO),
    };
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    if !metadata.is_file()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || metadata.len() > MAX_FILE as u64
    {
        return Err(RECORD);
    }
    let mut result = Vec::new();
    fs::File::open(path)
        .map_err(|_| IO)?
        .take(MAX_FILE as u64 + 1)
        .read_to_end(&mut result)
        .map_err(|_| IO)?;
    if result.len() > MAX_FILE {
        return Err(RECORD);
    }
    Ok(Some(result))
}
fn new_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    fs::create_dir_all(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(())
}
fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| RECORD)?;
    atomic_write(path, &bytes).map_err(|_| IO)
}
fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    read_bytes(path)?
        .map(|bytes| {
            serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                .map_err(|_| RECORD)
        })
        .transpose()
}
fn restore_sender(path: &Path, expected: &[u8], original: Option<&[u8]>) -> Result<()> {
    if read_bytes(path)?.as_deref() != Some(expected) {
        return Err(RECORD);
    }
    if let Some(bytes) = original {
        atomic_write(path, bytes).map_err(|_| IO)
    } else {
        fs::remove_file(path).map_err(|_| IO)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_installations_restores_each_original_sender() {
        for old_directory_missing in [false, true] {
            let root =
                std::env::temp_dir().join(format!("mizar-gsi-move-{}", random_hex(16).unwrap()));
            let create_installation = |name: &str, original: &[u8]| {
                let path = root.join(name);
                let cfg = path.join("game/csgo/cfg");
                fs::create_dir_all(&cfg).unwrap();
                fs::create_dir_all(path.join("game/bin/win64")).unwrap();
                fs::write(path.join("game/bin/win64/cs2.exe"), b"fixture").unwrap();
                fs::write(cfg.join(CFG_NAME), original).unwrap();
                (path, cfg.join(CFG_NAME))
            };
            let old_bytes = b"old original\r\n";
            let new_bytes = b"new original\n";
            let (old_root, old_cfg) = create_installation("old", old_bytes);
            let (new_root, new_cfg) = create_installation("new", new_bytes);
            let template = root.join("template.cfg");
            fs::write(&template, b"token REPLACE_WITH_GSI_TOKEN").unwrap();
            let log = DesktopLog::new(&root, Some(root.join("state"))).unwrap();
            let gsi = Gsi::new(&log);
            gsi.install_inner(Some(&old_root), false, &template)
                .unwrap();
            assert_ne!(fs::read(&old_cfg).unwrap(), old_bytes);
            if old_directory_missing {
                fs::remove_dir_all(&old_root).unwrap();
            }
            gsi.install_inner(Some(&new_root), false, &template)
                .unwrap();
            assert_ne!(fs::read(&new_cfg).unwrap(), new_bytes);
            assert_eq!(fs::read(gsi.backup()).unwrap(), new_bytes);
            gsi.restore_inner().unwrap();
            assert_eq!(fs::read(new_cfg).unwrap(), new_bytes);
            if old_directory_missing {
                assert!(!old_root.exists());
            } else {
                assert_eq!(fs::read(old_cfg).unwrap(), old_bytes);
            }
            drop(log);
            fs::remove_dir_all(root).unwrap();
        }
    }
}
