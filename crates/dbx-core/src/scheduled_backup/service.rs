use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio_util::sync::CancellationToken;

use super::{models::*, store::DismissedLocalFile, BackupStore};
use crate::{connection::AppState, database_export::record_export_destination_identity};

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum BackupCommand {
    Snapshot,
    DiscoverLocalBackups,
    Preview { schedule: BackupSchedule },
    Save { schedule: BackupSchedule },
    DeleteSchedule { id: String },
    Migrate { migration: Migration },
    Run { request: RunRequest },
    Cancel { id: String },
    Rename { id: String, name: String },
    DeleteRuns { ids: Vec<String> },
    File { id: String, index: usize },
    Import { files: Vec<String> },
}

/// What a file is called until its export is complete.
pub(super) const PARTIAL_SUFFIX: &str = ".partial";

/// Source of history entries for backup files created outside DBX, such as Navicat `.nb3` archives.
pub const IMPORTED_SOURCE: &str = "imported";
pub const LOCAL_DISCOVERED_ID_PREFIX: &str = "local-";
/// Minimum quiet period since a backup file's last modification before DBX exposes
/// it in local discovery or allows restoring it (avoids acting on half-copied files).
pub const LOCAL_BACKUP_STABILITY_WINDOW: Duration = Duration::from_secs(5);
const MAX_DISCOVERY_DEPTH: usize = 6;
const MAX_DISCOVERY_ENTRIES: usize = 5_000;
const MAX_DISCOVERED_BACKUPS: usize = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackupFileFingerprint {
    pub size_bytes: u64,
    pub modified_ns: i64,
}

/// Captures `(size_bytes, modified_ns)` so restore execution can verify the file
/// was not modified or replaced after preview.
pub fn backup_file_fingerprint(metadata: &std::fs::Metadata) -> Result<BackupFileFingerprint, String> {
    let modified = metadata.modified().map_err(|e| format!("Failed to read backup modification time: {e}"))?;
    let modified_ns = match modified.duration_since(std::time::UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos().min(i64::MAX as u128) as i64,
        Err(error) => -(error.duration().as_nanos().min(i64::MAX as u128) as i64),
    };
    Ok(BackupFileFingerprint { size_bytes: metadata.len(), modified_ns })
}

/// Returns `true` only when the file's mtime is at least `min_age` older than `now`.
/// Future timestamps (clock skew or concurrent writes) are treated as unsettled.
pub fn is_backup_file_settled(metadata: &std::fs::Metadata, now: SystemTime, min_age: Duration) -> bool {
    if min_age.is_zero() {
        return true;
    }
    let Ok(modified) = metadata.modified() else {
        return false;
    };
    now.duration_since(modified).is_ok_and(|age| age >= min_age)
}

pub fn ensure_backup_file_settled(
    metadata: &std::fs::Metadata,
    now: SystemTime,
    min_age: Duration,
) -> Result<(), String> {
    if is_backup_file_settled(metadata, now, min_age) {
        Ok(())
    } else {
        Err("Backup file was modified too recently and may still be copying; wait a few seconds and try again".into())
    }
}

pub(crate) fn is_supported_backup_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".sql") || lower.ends_with(".sql.gz") || lower.ends_with(".nb3") || lower.ends_with(".zip")
}

#[derive(Clone)]
pub struct BackupService {
    pub(crate) state: Arc<AppState>,
    pub store: BackupStore,
    pub(crate) root: Option<PathBuf>,
    pub(crate) discovery_root: PathBuf,
}

impl BackupService {
    /// Web callers must supply a server-owned root, never one from the request.
    pub fn new(state: Arc<AppState>, data_dir: &Path, root: Option<PathBuf>) -> Self {
        let discovery_root = root.clone().unwrap_or_else(|| data_dir.join("backups"));
        Self { state, store: BackupStore::new(data_dir), root, discovery_root }
    }

    pub fn start(&self, stop: CancellationToken) -> tokio::task::JoinHandle<()> {
        self.start_with_drain(stop, CancellationToken::new())
    }

    /// Draining finishes the active job before releasing leadership; stopping cancels it.
    pub fn start_with_drain(&self, stop: CancellationToken, drain: CancellationToken) -> tokio::task::JoinHandle<()> {
        let service = self.clone();
        tokio::spawn(async move { service.serve(stop, drain).await })
    }

    pub async fn command(&self, command: BackupCommand) -> Result<Value, String> {
        match command {
            BackupCommand::File { id, index } => {
                Ok(Value::String(self.file(&id, index).await?.to_string_lossy().into_owned()))
            }
            BackupCommand::Preview { schedule } => {
                Ok(Value::String(schedule.next_after(chrono::Utc::now())?.to_rfc3339()))
            }
            BackupCommand::Snapshot => {
                let snapshot = self.store.snapshot().await?;
                let mut value = serde_json::to_value(snapshot).map_err(|e| e.to_string())?;
                value["destinationRoot"] = serde_json::to_value(&self.root).map_err(|e| e.to_string())?;
                Ok(value)
            }
            BackupCommand::DiscoverLocalBackups => {
                let snapshot = self.store.snapshot().await?;
                let discovered = self.discover_local_runs(&snapshot.runs).await?;
                serde_json::to_value(discovered).map_err(|e| e.to_string())
            }
            BackupCommand::Save { schedule } => {
                schedule.validate()?;
                self.validate_destination(&schedule.config.destination_directory)?;
                let old = self.store.snapshot().await?.schedules.into_iter().find(|s| s.id == schedule.id);
                if old.is_none_or(|s| s.config.destination_directory != schedule.config.destination_directory) {
                    record_export_destination_identity(&self.state, Path::new(&schedule.config.destination_directory))
                        .await?;
                }
                serde_json::to_value(self.store.save_schedule(schedule).await?).map_err(|e| e.to_string())
            }
            BackupCommand::DeleteSchedule { id } => {
                self.store.delete_schedule(id).await?;
                Ok(Value::Null)
            }
            BackupCommand::Migrate { migration } => {
                if self.store.snapshot().await?.migrated {
                    return Ok(Value::Null);
                }
                // Browser-local history must not grant authority over arbitrary server files.
                if self.root.is_some() && (!migration.schedules.is_empty() || !migration.runs.is_empty()) {
                    return Err("Desktop backups cannot be imported into a Web server automatically".into());
                }
                self.store.migrate(migration).await?;
                Ok(Value::Null)
            }
            BackupCommand::Run { request } => {
                if let Some(config) = &request.config {
                    self.validate_destination(&config.destination_directory)?;
                }
                serde_json::to_value(self.store.enqueue(request).await?).map_err(|e| e.to_string())
            }
            BackupCommand::Cancel { id } => Ok(Value::Bool(self.store.cancel(id).await?)),
            BackupCommand::Rename { id, name } => {
                bounded_text(&name, 256, "Backup name")?;
                if id.starts_with(LOCAL_DISCOVERED_ID_PREFIX) {
                    let snapshot = self.store.snapshot().await?;
                    if !snapshot.runs.iter().any(|run| run.id == id) {
                        let discovered = self.discover_local_runs(&snapshot.runs).await?;
                        let mut run = discovered
                            .into_iter()
                            .find(|run| run.id == id)
                            .ok_or_else(|| "Backup not found".to_string())?;
                        run.display_name = Some(name);
                        self.store.insert_completed(vec![run]).await?;
                        return Ok(Value::Null);
                    }
                }
                self.store.rename(id, name).await?;
                Ok(Value::Null)
            }
            BackupCommand::DeleteRuns { ids } => {
                self.delete_runs(ids).await?;
                Ok(Value::Null)
            }
            BackupCommand::Import { files } => {
                serde_json::to_value(self.import_files(files).await?).map_err(|e| e.to_string())
            }
        }
    }

    /// Lists backup files created outside DBX in the history so they can be restored later.
    /// DBX never owns imported files: deleting the entry only removes it from the history.
    async fn import_files(&self, files: Vec<String>) -> Result<Vec<BackupRun>, String> {
        if files.is_empty() || files.len() > 100 {
            return Err("Select between 1 and 100 backup files".into());
        }
        let known = self
            .store
            .snapshot()
            .await?
            .runs
            .into_iter()
            .flat_map(|run| run.files.into_iter().map(|file| file.file_path))
            .collect::<std::collections::HashSet<_>>();
        let mut runs = Vec::with_capacity(files.len());
        for file in files {
            bounded_text(&file, 4096, "Backup file")?;
            let path = Path::new(&file);
            let parent = path.parent().ok_or("Backup file has no parent directory")?;
            let directory = self.validate_destination(&parent.to_string_lossy())?;
            let metadata = std::fs::symlink_metadata(path).map_err(|e| format!("{file}: {e}"))?;
            if !metadata.is_file() {
                return Err(format!("Backup file is not a regular file: {file}"));
            }
            let resolved = path.canonicalize().map_err(|e| e.to_string())?;
            let file_path = resolved.to_string_lossy().into_owned();
            let name = resolved.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if !is_supported_backup_file_name(&name) {
                return Err(format!("Unsupported backup file (use .sql, .sql.gz, .zip or .nb3): {name}"));
            }
            if known.contains(&file_path) || runs.iter().any(|run: &BackupRun| run.files[0].file_path == file_path) {
                return Err(format!("Backup file is already in the history: {name}"));
            }
            let modified = metadata.modified().ok().map(chrono::DateTime::<chrono::Utc>::from);
            let (database, schema, started_at) = if crate::navicat_nb3::is_nb3_path(&resolved) {
                let archive = crate::navicat_nb3::Nb3Archive::open(&resolved).map_err(|e| format!("{name}: {e}"))?;
                let (database, schema) = archive.source_database_and_schema();
                let started = archive.started_at().and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0));
                (database, schema, started.or(modified))
            } else {
                (String::new(), String::new(), modified)
            };
            let display_name = match (database.is_empty(), schema.is_empty() || schema == database) {
                (true, _) => name.clone(),
                (false, true) => database.clone(),
                (false, false) => format!("{database}.{schema}"),
            };
            record_export_destination_identity(&self.state, &directory).await?;
            let now = chrono::Utc::now().to_rfc3339();
            runs.push(BackupRun {
                id: uuid::Uuid::new_v4().simple().to_string(),
                schedule_id: None,
                schedule_name: name,
                display_name: None,
                connection_id: String::new(),
                connection_name: String::new(),
                destination_directory: directory.to_string_lossy().into_owned(),
                trigger: "manual".into(),
                source: IMPORTED_SOURCE.into(),
                desktop_fallback: false,
                status: "success".into(),
                started_at: started_at.map(|time| time.to_rfc3339()).unwrap_or_else(|| now.clone()),
                completed_at: Some(now),
                files: vec![BackupFile { database, schema, display_name, file_path, owned: false }],
                progress_percent: 100.0,
                error: None,
            });
        }
        let imported_paths = runs.iter().flat_map(|run| run.files.iter().map(|file| file.file_path.clone())).collect();
        self.store.insert_completed(runs.clone()).await?;
        self.store.clear_dismissed_local_backups(imported_paths).await?;
        Ok(runs)
    }

    async fn discover_local_runs(&self, existing_runs: &[BackupRun]) -> Result<Vec<BackupRun>, String> {
        self.discover_local_runs_at(existing_runs, SystemTime::now(), true).await
    }

    pub(crate) async fn discover_local_runs_at(
        &self,
        existing_runs: &[BackupRun],
        now: SystemTime,
        require_settled: bool,
    ) -> Result<Vec<BackupRun>, String> {
        let (discovered, _) = self
            .discover_local_runs_with_limits(
                existing_runs,
                now,
                require_settled,
                MAX_DISCOVERY_ENTRIES,
                MAX_DISCOVERED_BACKUPS,
            )
            .await?;
        Ok(discovered)
    }

    pub(crate) async fn discover_local_runs_with_limits(
        &self,
        existing_runs: &[BackupRun],
        now: SystemTime,
        require_settled: bool,
        max_entries: usize,
        max_discovered: usize,
    ) -> Result<(Vec<BackupRun>, usize), String> {
        let dismissed = self.store.dismissed_local_backups().await?;
        let existing_file_paths: Vec<PathBuf> =
            existing_runs.iter().flat_map(|run| run.files.iter().map(|file| PathBuf::from(&file.file_path))).collect();
        let discovery_root = self.discovery_root.clone();
        let enforced_root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let Ok(root_meta) = std::fs::metadata(&discovery_root) else {
                return Ok((Vec::new(), 0));
            };
            if !root_meta.is_dir() {
                return Ok((Vec::new(), 0));
            }
            let Ok(canonical_root) = discovery_root.canonicalize() else {
                return Ok((Vec::new(), 0));
            };
            if let Some(enforced) = enforced_root {
                let Ok(canonical_enforced) = enforced.canonicalize() else {
                    return Ok((Vec::new(), 0));
                };
                if !canonical_root.starts_with(&canonical_enforced) {
                    return Ok((Vec::new(), 0));
                }
            }

            let mut known_paths = HashSet::with_capacity(existing_file_paths.len() * 2);
            for raw in existing_file_paths {
                if let Ok(canonical) = raw.canonicalize() {
                    known_paths.insert(canonical);
                }
                known_paths.insert(raw);
            }

            let mut stack = vec![(canonical_root.clone(), 0_usize)];
            let mut scanned_entries = 0_usize;
            let mut discovered = Vec::new();
            let destination_directory = canonical_root.to_string_lossy().into_owned();

            while let Some((dir, depth)) = stack.pop() {
                if scanned_entries >= max_entries || discovered.len() >= max_discovered {
                    break;
                }
                let Ok(read_dir) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in read_dir {
                    if scanned_entries >= max_entries || discovered.len() >= max_discovered {
                        break;
                    }
                    scanned_entries += 1;
                    let Ok(entry) = entry else {
                        continue;
                    };
                    let file_name_os = entry.file_name();
                    let Some(file_name) = file_name_os.to_str() else {
                        continue;
                    };
                    if file_name.starts_with('.') {
                        continue;
                    }
                    let path = entry.path();
                    let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if metadata.file_type().is_symlink() {
                        continue;
                    }
                    if metadata.is_dir() {
                        if depth < MAX_DISCOVERY_DEPTH {
                            stack.push((path, depth + 1));
                        }
                        continue;
                    }
                    if !metadata.is_file() || !is_supported_backup_file_name(file_name) {
                        continue;
                    }
                    if require_settled && !is_backup_file_settled(&metadata, now, LOCAL_BACKUP_STABILITY_WINDOW) {
                        continue;
                    }
                    let Ok(canonical) = path.canonicalize() else {
                        continue;
                    };
                    if canonical == canonical_root || !canonical.starts_with(&canonical_root) {
                        continue;
                    }
                    if known_paths.contains(&canonical) || known_paths.contains(&path) {
                        continue;
                    }
                    let signature = file_signature(&metadata);
                    let file_path = canonical.to_string_lossy().into_owned();
                    if dismissed.get(&file_path).is_some_and(|entry| *entry == signature) {
                        continue;
                    }
                    let Ok(relative) = canonical.strip_prefix(&canonical_root) else {
                        continue;
                    };
                    let relative_str = normalized_relative_path(relative);
                    let id = local_discovered_run_id(&relative_str);
                    let started_at = modified_rfc3339(&metadata);
                    let schedule_name = if relative_str == file_name { file_name.to_owned() } else { relative_str };
                    discovered.push(BackupRun {
                        id,
                        schedule_id: None,
                        schedule_name,
                        display_name: None,
                        connection_id: String::new(),
                        connection_name: String::new(),
                        destination_directory: destination_directory.clone(),
                        trigger: "manual".into(),
                        source: IMPORTED_SOURCE.into(),
                        desktop_fallback: false,
                        status: "success".into(),
                        started_at: started_at.clone(),
                        completed_at: Some(started_at),
                        files: vec![BackupFile {
                            database: String::new(),
                            schema: String::new(),
                            display_name: file_name.to_owned(),
                            file_path,
                            owned: false,
                        }],
                        progress_percent: 100.0,
                        error: None,
                    });
                }
            }
            discovered
                .sort_by(|left, right| right.started_at.cmp(&left.started_at).then_with(|| left.id.cmp(&right.id)));
            Ok((discovered, scanned_entries))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub(crate) fn validate_destination(&self, path: &str) -> Result<PathBuf, String> {
        let path = Path::new(path);
        if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("Backup directory must be an absolute path without traversal".into());
        }
        let resolved = path.canonicalize().map_err(|e| format!("Backup directory is unavailable: {e}"))?;
        if !resolved.is_dir() {
            return Err("Backup destination is not a directory".into());
        }
        if let Some(root) = &self.root {
            let root = root.canonicalize().map_err(|e| format!("Server backup root is unavailable: {e}"))?;
            if !resolved.starts_with(root) {
                return Err("Backup directory is outside the server backup root".into());
            }
        }
        Ok(resolved)
    }

    pub async fn file(&self, id: &str, index: usize) -> Result<PathBuf, String> {
        self.file_at(id, index, SystemTime::now()).await
    }

    pub(crate) async fn file_at(&self, id: &str, index: usize, now: SystemTime) -> Result<PathBuf, String> {
        let snapshot = self.store.snapshot().await?;
        if let Some(run) = snapshot.runs.iter().find(|r| r.id == id && r.status == "success") {
            let file = run.files.get(index).ok_or("Backup file not found")?;
            return self.checked_file_at(run, Path::new(&file.file_path), Some(now)).await;
        }
        if id.starts_with(LOCAL_DISCOVERED_ID_PREFIX) {
            // Locate even freshly modified files so `checked_file_at` reports the stability error directly.
            let discovered = self.discover_local_runs_at(&snapshot.runs, now, false).await?;
            if let Some(run) = discovered.iter().find(|r| r.id == id && r.status == "success") {
                let file = run.files.get(index).ok_or("Backup file not found")?;
                return self.checked_file_at(run, Path::new(&file.file_path), Some(now)).await;
            }
        }
        Err("Completed backup not found".into())
    }

    async fn checked_file_at(
        &self,
        run: &BackupRun,
        path: &Path,
        require_settled_at: Option<SystemTime>,
    ) -> Result<PathBuf, String> {
        let root = self.validate_destination(&run.destination_directory)?;
        crate::database_export::verify_export_destination_identity(&self.state, Path::new(&run.destination_directory))
            .await?;
        let metadata = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("Backup file is not a regular file".into());
        }
        let resolved = path.canonicalize().map_err(|e| e.to_string())?;
        if resolved == root || !resolved.starts_with(&root) {
            return Err("Backup file escaped its destination".into());
        }
        // Reject symlinks anywhere between the backup destination root and the file.
        let relative_base = if path.starts_with(&root) {
            Some(root.as_path())
        } else {
            let raw_dest = Path::new(&run.destination_directory);
            path.starts_with(raw_dest).then_some(raw_dest)
        };
        if let Some(base) = relative_base {
            if let Ok(relative) = path.strip_prefix(base) {
                let mut cursor = base.to_path_buf();
                for component in relative.components() {
                    if !matches!(component, Component::Normal(_)) {
                        return Err("Backup file escaped its destination".into());
                    }
                    cursor.push(component);
                    if std::fs::symlink_metadata(&cursor).map_err(|e| e.to_string())?.file_type().is_symlink() {
                        return Err("Backup file path contains a symbolic link".into());
                    }
                }
            }
        }
        let name = resolved.file_name().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
        // 中断任务只能清理本机生成的临时文件，恢复入口始终要求已发布的文件名。
        let supported = match name.strip_suffix(PARTIAL_SUFFIX) {
            Some(output) => {
                require_settled_at.is_none() && !output.ends_with(".zip") && is_supported_backup_file_name(output)
            }
            None => is_supported_backup_file_name(&name),
        };
        if !supported {
            return Err("Not a SQL backup file".into());
        }
        if let Some(now) = require_settled_at {
            ensure_backup_file_settled(&metadata, now, LOCAL_BACKUP_STABILITY_WINDOW)?;
        }
        Ok(resolved)
    }

    pub(crate) async fn cleanup(&self, run: &mut BackupRun) -> Result<(), String> {
        let others = self.store.snapshot().await?.runs;
        let mut retained = Vec::new();
        let mut errors = Vec::new();
        let mut emptied = Vec::new();
        for file in &run.files {
            if others.iter().any(|r| r.id != run.id && r.files.iter().any(|f| f.file_path == file.file_path)) {
                continue;
            }
            let path = Path::new(&file.file_path);
            match std::fs::symlink_metadata(path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                _ => {}
            }
            if !file.owned {
                retained.push(file.clone());
                errors.push("File ownership could not be confirmed after interruption; inspect the file before removing it manually".into());
                continue;
            }
            match self.checked_file_at(run, path, None).await {
                Ok(path) => match tokio::fs::remove_file(&path).await {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                        retained.push(file.clone());
                        errors.push(e.to_string());
                    }
                    _ => emptied.extend(path.parent().map(Path::to_path_buf)),
                },
                Err(error) => {
                    retained.push(file.clone());
                    errors.push(error);
                }
            }
        }
        if let Ok(root) = self.validate_destination(&run.destination_directory) {
            for directory in emptied {
                remove_empty_directories(&directory, &root).await;
            }
        }
        run.files = retained;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    pub(crate) async fn delete_runs(&self, ids: Vec<String>) -> Result<(), String> {
        if ids.len() > 1000 {
            return Err("Too many backups selected".into());
        }
        let snapshot = self.store.snapshot().await?;
        let stored_ids: HashSet<&str> = snapshot.runs.iter().map(|run| run.id.as_str()).collect();
        let mut db_ids = Vec::new();
        let mut local_ids = Vec::new();
        for id in ids {
            if stored_ids.contains(id.as_str()) {
                db_ids.push(id);
            } else if id.starts_with(LOCAL_DISCOVERED_ID_PREFIX) {
                local_ids.push(id);
            } else {
                db_ids.push(id);
            }
        }

        let mut dismissed = Vec::new();
        if !local_ids.is_empty() {
            let discovered = self.discover_local_runs(&snapshot.runs).await?;
            for local_id in local_ids {
                if let Some(run) = discovered.iter().find(|run| run.id == local_id) {
                    for file in &run.files {
                        if let Some(entry) = canonical_file_signature(Path::new(&file.file_path)) {
                            dismissed.push(entry);
                        }
                    }
                }
            }
        }

        let mut errors = Vec::new();
        if !db_ids.is_empty() {
            for mut run in self.store.mark_deleting(db_ids).await? {
                if run.source == IMPORTED_SOURCE {
                    // Imported files belong to the user; only the history entry is removed.
                    for file in &run.files {
                        if let Some(entry) = canonical_file_signature(Path::new(&file.file_path)) {
                            dismissed.push(entry);
                        }
                    }
                    self.store.remove_run(run.id).await?;
                    continue;
                }
                if let Err(error) = self.cleanup(&mut run).await {
                    run.error = Some(format!("Backup cleanup failed: {error}"));
                    self.store.deletion_failed(run).await?;
                    errors.push(error);
                    continue;
                }
                self.store.remove_run(run.id).await?;
            }
        }
        if !dismissed.is_empty() {
            self.store.dismiss_local_backups(dismissed).await?;
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

fn normalized_relative_path(relative: &Path) -> String {
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn local_discovered_run_id(relative_path: &str) -> String {
    let hash = format!("{:x}", Sha256::digest(relative_path.as_bytes()));
    format!("{LOCAL_DISCOVERED_ID_PREFIX}{}", &hash[..24])
}

fn file_signature(metadata: &std::fs::Metadata) -> DismissedLocalFile {
    let fingerprint = backup_file_fingerprint(metadata)
        .unwrap_or(BackupFileFingerprint { size_bytes: metadata.len(), modified_ns: 0 });
    DismissedLocalFile { modified_ns: fingerprint.modified_ns, size_bytes: fingerprint.size_bytes }
}

fn canonical_file_signature(path: &Path) -> Option<(String, DismissedLocalFile)> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    let canonical = path.canonicalize().ok()?;
    Some((canonical.to_string_lossy().into_owned(), file_signature(&metadata)))
}

fn modified_rfc3339(metadata: &std::fs::Metadata) -> String {
    metadata
        .modified()
        .ok()
        .map(chrono::DateTime::<chrono::Utc>::from)
        .unwrap_or_else(|| chrono::DateTime::from_timestamp(0, 0).expect("unix epoch"))
        .to_rfc3339()
}

/// Removes the per-run directories left behind once their backup files are gone.
/// `remove_dir` refuses non-empty directories, so folders still holding other runs'
/// backups or the user's own files are kept, and the destination root is never removed.
async fn remove_empty_directories(mut directory: &Path, root: &Path) {
    while directory != root && directory.starts_with(root) {
        let is_directory = tokio::fs::symlink_metadata(directory).await.is_ok_and(|m| m.is_dir());
        if !is_directory || tokio::fs::remove_dir(directory).await.is_err() {
            break;
        }
        let Some(parent) = directory.parent() else { break };
        directory = parent;
    }
}
