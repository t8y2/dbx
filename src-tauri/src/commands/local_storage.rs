//! Desktop Web Storage. Keep this write-heavy, per-profile data separate from
//! dbx.db and never open the WebView's private SQLite files.
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State, WebviewWindow};

use crate::data_dir::{alternative_data_dir, DataDirResolution};

const FILE: &str = "local-storage.db";

const PENDING: &str = ".local-storage-import-pending";
const FRESH: &str = ".local-storage-empty-pending";

/// Capture the decision before opening dbx.db creates the first file in a
/// custom profile. Persist it so interrupted setup can resume on restart.
pub fn prepare_profile(profile: &DataDirResolution, imported: bool) -> LocalStorage {
    let mut store = LocalStorage::default();
    if imported {
        store.marker = Some(PENDING);
    } else if profile.uses_custom_data_dir() && !profile.data_dir.join("dbx.db").exists() {
        store.marker = Some(FRESH);
    }
    if let Err(error) = store.persist_marker(profile) {
        // Keep the decision in memory. The first load retries and can show
        // the user a recoverable error even if the directory is read-only.
        log::warn!("Failed to prepare local storage: {error}");
    }
    store
}

/// Run on the blocking pool. Leave the marker on any backup failure so a
/// retry cannot silently fall through to a stale WebView snapshot.
fn resume_import(target: &Path, source: Option<&Path>) -> anyhow::Result<()> {
    let pending = target.join(PENDING);
    if !pending.try_exists()? {
        return Ok(());
    }
    let destination = target.join(FILE);
    if !destination.try_exists()? {
        let source = source.ok_or_else(|| anyhow::anyhow!("Local storage import source is unavailable"))?;
        let db = Connection::open_with_flags(source.join(FILE), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let temp = tempfile::NamedTempFile::new_in(target)?.into_temp_path();
        db.backup(rusqlite::DatabaseName::Main, &temp, None)?;
        temp.persist_noclobber(destination)?;
    }
    fs::remove_file(pending)?;
    Ok(())
}

/// Only inject the two display preferences before the first paint. A locked
/// database should never delay window creation. Bootstrap hydrates again.
pub fn startup_script(profile: &DataDirResolution) -> String {
    let dir = &profile.data_dir;
    let path = dir.join(FILE);
    let mut theme = serde_json::json!({});
    if let Ok(db) = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
        let _ = db.busy_timeout(std::time::Duration::ZERO);
        for (name, key) in [("mode", "dbx-theme"), ("cornerStyle", "dbx-corner-style")] {
            if let Ok(value) =
                db.query_row("SELECT value FROM items WHERE key = ?1 AND length(value) <= 16", [key], |row| {
                    row.get::<_, String>(0)
                })
            {
                theme[name] = value.into();
            }
        }
    } else if !path.exists()
        && !dir.join(PENDING).exists()
        && !dir.join(FRESH).exists()
        && (!profile.uses_custom_data_dir() || dir.join("dbx.db").is_file())
    {
        theme["legacy"] = true.into();
    }
    format!("window.__DBX_STARTUP_APPEARANCE__ = {theme};")
}

#[derive(Default)]
pub struct LocalStorage {
    marker: Option<&'static str>,
    connection: Option<Connection>,
    revision: u64,
}

#[derive(Serialize)]
pub struct Snapshot {
    revision: u64,
    entries: Vec<(String, String)>,
}

#[derive(Deserialize, Serialize)]
pub struct Batch {
    clear: bool,
    // A null value removes a key. Empty strings are valid keys and values.
    changes: Vec<(String, Option<String>)>,
}

#[derive(Clone, Serialize)]
struct Change<'a> {
    revision: u64,
    batch: &'a Batch,
}

impl LocalStorage {
    fn persist_marker(&mut self, profile: &DataDirResolution) -> anyhow::Result<()> {
        let Some(marker) = self.marker else { return Ok(()) };
        let dir = &profile.data_dir;
        if !dir.join(FILE).try_exists()? && !dir.join(PENDING).try_exists()? && !dir.join(FRESH).try_exists()? {
            // Only a confirmed absence means the source predates migration.
            // A permissions error must remain retryable.
            if marker == FRESH
                || alternative_data_dir(profile).is_some_and(|source| source.join(FILE).try_exists().unwrap_or(true))
            {
                fs::File::create_new(dir.join(marker))?;
            }
        }
        self.marker = None;
        Ok(())
    }

    pub(crate) fn load_profile(
        &mut self,
        profile: &DataDirResolution,
        legacy: Option<Vec<(String, String)>>,
    ) -> anyhow::Result<Option<Snapshot>> {
        let dir = &profile.data_dir;
        if self.connection.is_none() {
            self.persist_marker(profile)?;
            resume_import(dir, alternative_data_dir(profile).as_deref())?;
            let fresh = dir.join(FRESH);
            if fresh.try_exists()? {
                let result = self.load(dir, Some(vec![]))?;
                fs::remove_file(fresh)?;
                return Ok(result);
            }
        }
        self.load(dir, legacy)
    }

    fn load(&mut self, dir: &Path, legacy: Option<Vec<(String, String)>>) -> anyhow::Result<Option<Snapshot>> {
        if self.connection.is_none() {
            let path = dir.join(FILE);
            // SQLite normally creates files with 0644. Legacy entries can
            // contain private queries and paths, including on first import.
            #[cfg(unix)]
            {
                use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
                let file = fs::OpenOptions::new().write(true).create(true).truncate(false).mode(0o600).open(&path)?;
                let mode = file.metadata()?.permissions().mode();
                if mode & 0o077 != 0 {
                    file.set_permissions(fs::Permissions::from_mode(mode & 0o600))?;
                }
            }
            let mut db = Connection::open(path)?;
            db.pragma_update(None, "journal_mode", "DELETE")?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // Commit the marker and every legacy entry together. Recheck under
            // the write lock: another window may already have finished import.
            match tx.pragma_query_value(None, "user_version", |row| row.get::<_, i32>(0))? {
                0 => {
                    let Some(entries) = legacy else { return Ok(None) };
                    tx.execute_batch("CREATE TABLE items (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)")?;
                    let mut insert = tx.prepare("INSERT INTO items VALUES (?1, ?2)")?;
                    for entry in entries {
                        insert.execute(entry)?;
                    }
                    tx.pragma_update(None, "user_version", 1)?;
                }
                1 => {}
                version => anyhow::bail!("Unsupported local storage version {version}"),
            }
            tx.commit()?;
            self.connection = Some(db);
        }
        let db = self.connection.as_ref().unwrap();
        let entries = db
            .prepare("SELECT key, value FROM items ORDER BY rowid")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Some(Snapshot { revision: self.revision, entries }))
    }

    fn apply(&mut self, batch: &Batch) -> rusqlite::Result<u64> {
        let db = self.connection.as_mut().ok_or(rusqlite::Error::InvalidQuery)?;
        let tx = db.transaction()?;
        if batch.clear {
            tx.execute("DELETE FROM items", [])?;
        }
        {
            let mut set =
                tx.prepare("INSERT INTO items VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")?;
            let mut remove = tx.prepare("DELETE FROM items WHERE key = ?1")?;
            for (key, value) in &batch.changes {
                if let Some(value) = value {
                    set.execute((key, value))?;
                } else {
                    remove.execute([key])?;
                }
            }
        }
        tx.commit()?;
        self.revision += 1;
        Ok(self.revision)
    }
}

#[tauri::command]
pub async fn load_local_storage(
    state: State<'_, Arc<Mutex<LocalStorage>>>,
    profile: State<'_, DataDirResolution>,
    legacy: Option<Vec<(String, String)>>,
) -> Result<Option<Snapshot>, String> {
    let state = state.inner().clone();
    let profile = profile.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = state.lock().map_err(|_| "Local storage lock failed")?;
        store.load_profile(&profile, legacy).map_err(|error| format!("Failed to load {FILE}: {error}"))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn apply_local_storage(
    window: WebviewWindow,
    state: State<'_, Arc<Mutex<LocalStorage>>>,
    batch: Batch,
) -> Result<u64, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut store = state.lock().map_err(|_| "Local storage lock failed")?;
        let revision = store.apply(&batch).map_err(|error| format!("Failed to update {FILE}: {error}"))?;
        // Publish in commit order. The writer already applied its optimistic
        // changes and gets the revision in the IPC response.
        for label in window.webview_windows().into_keys().filter(|label| label != window.label()) {
            if let Err(error) = window.emit_to(label, "dbx:local-storage", Change { revision, batch: &batch }) {
                log::warn!("Failed to notify local storage peer: {error}");
            }
        }
        Ok(revision)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_is_atomic_and_retryable() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = LocalStorage::default();
        assert!(store.load(dir.path(), None).unwrap().is_none());
        let duplicate = vec![("a".into(), "first".into()), ("a".into(), "second".into())];
        assert!(store.load(dir.path(), Some(duplicate)).is_err());
        assert!(store.load(dir.path(), None).unwrap().is_none());

        let entries = vec![("".into(), "".into()), ("key\0中".into(), "🦀".repeat(2048))];
        let snapshot = store.load(dir.path(), Some(entries.clone())).unwrap().unwrap();
        assert_eq!(snapshot.entries, entries);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dir.path().join(FILE).metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        assert!(!dir.path().join("dbx.db").exists());
        assert!(!dir.path().join("local-storage.db-wal").exists());
    }

    #[test]
    fn migrated_store_wins_even_after_clear_and_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = LocalStorage::default();
        let legacy = || Some(vec![("a".into(), "old".into()), ("b".into(), "remove".into())]);
        store.load(dir.path(), legacy()).unwrap();
        let batch = Batch { clear: false, changes: vec![("a".into(), Some("new".into())), ("b".into(), None)] };
        assert_eq!(store.apply(&batch).unwrap(), 1);
        // A second window may still be sending the original snapshot.
        assert_eq!(store.load(dir.path(), legacy()).unwrap().unwrap().entries, [("a".into(), "new".into())]);
        drop(store);
        let mut store = LocalStorage::default();
        assert_eq!(store.load(dir.path(), None).unwrap().unwrap().entries, [("a".into(), "new".into())]);
        store.apply(&Batch { clear: true, changes: vec![] }).unwrap();
        drop(store);
        assert!(LocalStorage::default().load(dir.path(), legacy()).unwrap().unwrap().entries.is_empty());
    }

    #[test]
    fn portable_import_preserves_an_existing_target() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let mut original = LocalStorage::default();
        original.load(source.path(), Some(vec![("theme".into(), "dark".into())])).unwrap();
        fs::File::create_new(target.path().join(PENDING)).unwrap();
        resume_import(target.path(), Some(source.path())).unwrap();
        original.apply(&Batch { clear: true, changes: vec![] }).unwrap();
        fs::File::create_new(target.path().join(PENDING)).unwrap();
        resume_import(target.path(), Some(source.path())).unwrap();
        let copy = LocalStorage::default().load(target.path(), None).unwrap().unwrap();
        assert_eq!(copy.entries, [("theme".into(), "dark".into())]);
    }

    #[test]
    fn interrupted_profile_copy_retries_before_legacy_import() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let pending = target.path().join(PENDING);
        fs::File::create_new(&pending).unwrap();
        assert!(resume_import(target.path(), Some(source.path())).is_err());
        assert!(pending.exists());
        assert!(!target.path().join(FILE).exists());
        let entries = vec![("draft".into(), "preserved".into())];
        LocalStorage::default().load(source.path(), Some(entries.clone())).unwrap();
        resume_import(target.path(), Some(source.path())).unwrap();
        assert!(!pending.exists());
        assert_eq!(LocalStorage::default().load(target.path(), None).unwrap().unwrap().entries, entries);
    }

    #[cfg(unix)]
    #[test]
    fn restricts_restored_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        LocalStorage::default().load(dir.path(), Some(vec![])).unwrap();
        let file = dir.path().join(FILE);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        LocalStorage::default().load(dir.path(), None).unwrap();
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn accepts_large_batches_and_keeps_profiles_separate() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let mut store = LocalStorage::default();
        store.load(dir.path(), Some(vec![])).unwrap();
        let value = "x".repeat(6 * 1024 * 1024);
        store.apply(&Batch { clear: true, changes: vec![("large".into(), Some(value.clone()))] }).unwrap();
        drop(store);
        assert!(LocalStorage::default().load(other.path(), None).unwrap().is_none());
        assert_eq!(LocalStorage::default().load(dir.path(), None).unwrap().unwrap().entries, [("large".into(), value)]);
    }
}
