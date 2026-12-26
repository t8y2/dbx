//! A single committed update. The directory rename is the commit point; partial writes are never read.
//!
//! Security software opens a freshly written package to scan it, which makes Windows reject
//! directory removal and the commit rename for a moment. `commit` retries that transient lock
//! so a scan cannot turn a finished download into a failed one.
use dbx_platform::fs_retry::{retry_transient_lock, TRANSIENT_LOCK_RETRY_DELAYS};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

fn default_is_promoted() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DownloadedUpdate {
    pub cache_id: String,
    pub version: String,
    pub portable_mode: bool,
    pub release_url: String,
    pub release_notes: String,
    pub downloaded_at: u64,
    #[serde(default)]
    pub channel: dbx_core::update::UpdateChannel,
    #[serde(default)]
    pub release_tag: Option<String>,
    // Caches written before channel metadata existed were stable updates. Keep
    // their compatibility metadata consistent with that historical meaning.
    #[serde(default = "default_is_promoted")]
    pub is_promoted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct CacheRecord {
    pub schema_version: u32,
    pub package_kind: String,
    pub package_length: u64,
    pub package_sha256: String,
    pub info: DownloadedUpdate,
    pub os: String,
    pub arch: String,
    pub manifest: Option<serde_json::Value>,
    pub signature: Option<String>,
}

/// Update failures must be diagnosable from a user screenshot, so every cache
/// error names the step and the exact path instead of a bare OS error.
fn context(action: &str, path: &Path, error: impl std::fmt::Display) -> String {
    format!("{action} ({}): {error}", path.display())
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| context("Failed to create the DBX update cache file", path, error))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| context("Failed to write the DBX update cache file", path, error))
}

pub(super) fn commit(root: &Path, record: &CacheRecord, bytes: &[u8]) -> Result<(), String> {
    commit_with(root, record, bytes, &TRANSIENT_LOCK_RETRY_DELAYS, |src, dst| fs::rename(src, dst))
}

/// `commit` with an injectable rename so tests can prove the transient-lock retry without
/// racing a real antivirus scan.
fn commit_with(
    root: &Path,
    record: &CacheRecord,
    bytes: &[u8],
    retry_delays: &[Duration],
    mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let metadata = serde_json::to_vec(record).map_err(|e| e.to_string())?;
    if metadata.len() > 4 * 1024 * 1024 || bytes.len() > 512 * 1024 * 1024 {
        return Err("Cached update exceeds size limits.".into());
    }
    fs::create_dir_all(root)
        .map_err(|error| context("Failed to create the DBX update cache directory", root, error))?;
    let staging = root.join(format!("partial-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staging)
        .map_err(|error| context("Failed to create the DBX update cache staging directory", &staging, error))?;
    let result = (|| {
        write_synced(&staging.join("package"), bytes)?;
        write_synced(&staging.join("metadata.json"), &metadata)?;
        #[cfg(unix)]
        fs::File::open(&staging).and_then(|dir| dir.sync_all()).map_err(|e| e.to_string())?;
        let ready = root.join("ready");
        // Windows cannot rename onto an existing directory, and a scanner can hold that
        // previous tree open with the same access-denied error as the commit rename.
        discard_with(root, retry_delays, remove_cache_entry)?;
        // A real-time antivirus/EDR scanner opens the freshly written package for a moment.
        // While that handle exists Windows rejects the directory rename with `os error 5`,
        // even though the scan releases it shortly after, so wait out the scan instead of
        // failing the download and making the user transfer the package again.
        retry_transient_lock(retry_delays, || rename(&staging, &ready))
            .map_err(|error| context("Failed to finalize the DBX update cache", &ready, error))?;
        #[cfg(unix)]
        fs::File::open(root).and_then(|dir| dir.sync_all()).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

/// A cache that a security tool or a permission rule blocks is otherwise only
/// discovered mid-download, where it surfaces as a misleading download error.
pub(super) fn ensure_writable(root: &Path) -> Result<(), String> {
    fs::create_dir_all(root)
        .map_err(|error| context("Failed to create the DBX update cache directory", root, error))?;
    let probe = root.join(format!("probe-{}", uuid::Uuid::new_v4()));
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
        .map_err(|error| context("The DBX update cache directory is not writable", root, error))?;
    fs::remove_file(&probe)
        .map_err(|error| context("Failed to clean up the DBX update cache probe file", &probe, error))?;
    Ok(())
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_bounded(path: &Path, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(context("Failed to inspect the DBX update cache file", path, error)),
    };
    if !metadata.file_type().is_file() || metadata.len() > limit {
        return Err("Invalid cached update file.".into());
    }
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(context("Failed to open the DBX update cache file", path, error)),
    };
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| context("Failed to read the DBX update cache file", path, error))?;
    if bytes.len() as u64 > limit {
        return Err("Cached update file exceeds limit.".into());
    }
    Ok(Some(bytes))
}

fn read_record(root: &Path) -> Result<Option<CacheRecord>, String> {
    let ready = root.join("ready");
    let metadata = match fs::symlink_metadata(&ready) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(context("Failed to inspect the DBX update cache", &ready, e)),
    };
    if !metadata.file_type().is_dir() {
        return Err("Invalid cached update directory.".into());
    }
    let Some(record) = read_bounded(&ready.join("metadata.json"), 4 * 1024 * 1024)? else { return Ok(None) };
    let record: CacheRecord = serde_json::from_slice(&record).map_err(|error| error.to_string())?;
    if record.schema_version != 1 {
        return Err("Unsupported cached update schema.".into());
    }
    Ok(Some(record))
}

pub(super) fn read(root: &Path) -> Result<Option<(CacheRecord, Vec<u8>)>, String> {
    let Some(record) = read_record(root)? else { return Ok(None) };
    let Some(bytes) = read_bounded(&root.join("ready/package"), 512 * 1024 * 1024)? else { return Ok(None) };
    if record.package_length != bytes.len() as u64 || record.package_sha256 != digest(&bytes) {
        return Err("Cached update package is corrupt.".into());
    }
    Ok(Some((record, bytes)))
}

/// Called under the shared lock after a verified load found an eviction.
#[cfg(any(target_os = "macos", test))]
pub(super) fn recover(root: &Path, record: &CacheRecord, bytes: &[u8]) -> Result<(), String> {
    let existing = read_record(root)?;
    if existing.as_ref().is_some_and(|stored| stored.info.cache_id != record.info.cache_id) {
        return Err("Cached update is missing or changed.".into());
    }
    if let Some(package) = read_bounded(&root.join("ready/package"), 512 * 1024 * 1024)? {
        if digest(&package) != record.package_sha256 {
            return Err("Cached update is missing or changed.".into());
        }
    }
    commit(root, record, bytes)
}

pub(super) fn discard_matching(root: &Path, cache_id: &str) -> Result<(), String> {
    if read_record(root)?.is_some_and(|record| record.info.cache_id == cache_id) {
        discard(root)?;
    }
    Ok(())
}

pub(super) fn lock(app: &tauri::AppHandle) -> Result<fs::File, String> {
    use tauri::Manager;
    // Profiles share the bundle cache. Store the lock outside the evictable cache
    // so the cache directory can disappear without creating a new lock inode.
    let directory = app.path().app_local_data_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory)
        .map_err(|error| context("Failed to create the updater lock directory", &directory, error))?;
    let path = directory.join("signed-update-v1.lock");
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|error| context("Failed to open the updater cache lock", &path, error))?;
    fs2::FileExt::lock_exclusive(&lock).map_err(|error| context("Failed to lock the updater cache", &path, error))?;
    Ok(lock)
}

/// Only called while the updater state is idle and exclusively locked.
pub(super) fn cleanup_partial(root: &Path) -> Result<(), String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(context("Failed to read the DBX update cache directory", root, e)),
    };
    for entry in entries {
        let entry =
            entry.map_err(|error| context("Failed to enumerate the DBX update cache directory", root, error))?;
        if entry.file_name().to_string_lossy().starts_with("partial-") {
            let path = entry.path();
            let action = "Failed to remove an incomplete DBX update cache entry";
            if entry.file_type().map_err(|error| context(action, &path, error))?.is_dir() {
                fs::remove_dir_all(&path).map_err(|error| context(action, &path, error))?;
            } else {
                fs::remove_file(&path).map_err(|error| context(action, &path, error))?;
            }
        }
    }
    Ok(())
}

pub(super) fn discard(root: &Path) -> Result<(), String> {
    discard_with(root, &TRANSIENT_LOCK_RETRY_DELAYS, remove_cache_entry)
}

fn remove_cache_entry(path: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(path).is_ok_and(|metadata| !metadata.file_type().is_dir()) {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
}

fn discard_with(
    root: &Path,
    retry_delays: &[Duration],
    mut remove: impl FnMut(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let ready = root.join("ready");
    match retry_transient_lock(retry_delays, || remove(&ready)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(context("Failed to clear the previous DBX update cache", &ready, error)),
    }
}

pub(super) fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path().app_cache_dir().map(|p| p.join("signed-update-v1")).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn record_for(bytes: &[u8]) -> CacheRecord {
        CacheRecord {
            schema_version: 1,
            package_kind: "test".into(),
            package_length: bytes.len() as u64,
            package_sha256: digest(bytes),
            info: DownloadedUpdate {
                cache_id: "test".into(),
                version: "99.0.0".into(),
                portable_mode: false,
                release_url: String::new(),
                release_notes: String::new(),
                downloaded_at: 1,
                channel: dbx_core::update::UpdateChannel::Stable,
                release_tag: None,
                is_promoted: true,
            },
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            manifest: None,
            signature: None,
        }
    }

    #[test]
    fn legacy_stable_cache_defaults_to_promoted() {
        let legacy = r#"{
            "cache_id":"legacy",
            "version":"0.6.59",
            "portable_mode":false,
            "release_url":"",
            "release_notes":"",
            "downloaded_at":1
        }"#;
        let info: DownloadedUpdate = serde_json::from_str(legacy).unwrap();
        assert_eq!(info.channel, dbx_core::update::UpdateChannel::Stable);
        assert!(info.is_promoted);
        assert!(info.release_tag.is_none());
    }

    // User screenshots only carry the message, so a cache failure has to name
    // the step and the exact path to be actionable.
    #[test]
    fn cache_errors_name_the_step_and_the_path() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::write(&root, b"not a directory").unwrap();
        let error = ensure_writable(&root).unwrap_err();
        assert!(error.contains("update cache"), "{error}");
        assert!(error.contains(&root.display().to_string()), "{error}");
        fs::remove_file(&root).unwrap();
    }

    #[test]
    fn writable_cache_passes_the_preflight_without_leftovers() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        ensure_writable(&root).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_without_deleting_its_target() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep"), b"unchanged").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("ready")).unwrap();
        assert!(read(&root).is_err());
        discard(&root).unwrap();
        assert!(outside.join("keep").exists());
        fs::remove_dir_all(root).unwrap();
    }

    // A leftover `ready` from an earlier attempt is invisible to `ensure_writable`,
    // yet Windows cannot rename onto an existing directory, so commit must clear it.
    #[test]
    fn commit_replaces_a_leftover_ready_directory_without_a_manual_retry() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let stale = root.join("ready");
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("package"), b"previous attempt").unwrap();
        let record = CacheRecord {
            schema_version: 1,
            package_kind: "test".into(),
            package_length: 7,
            package_sha256: digest(b"payload"),
            info: DownloadedUpdate {
                cache_id: "test".into(),
                version: "99.0.0".into(),
                portable_mode: false,
                release_url: String::new(),
                release_notes: String::new(),
                downloaded_at: 1,
                channel: dbx_core::update::UpdateChannel::Stable,
                release_tag: None,
                is_promoted: true,
            },
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            manifest: None,
            signature: None,
        };
        commit(&root, &record, b"payload").unwrap();
        assert_eq!(read(&root).unwrap().unwrap().1, b"payload");
        assert_eq!(fs::read(stale.join("package")).unwrap(), b"payload");
        fs::remove_dir_all(root).unwrap();
    }

    // A real-time scanner can hold the freshly written package open for a moment, which
    // makes Windows reject the commit rename with `os error 5`; the download must survive it.
    #[test]
    #[cfg(windows)]
    fn commit_retries_a_transient_rename_lock_until_the_scan_releases_the_package() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let record = record_for(b"payload");
        let mut attempts = 0;
        commit_with(&root, &record, b"payload", &[Duration::ZERO; 2], |src, dst| {
            attempts += 1;
            if attempts <= 2 {
                return Err(std::io::Error::from_raw_os_error(5));
            }
            fs::rename(src, dst)
        })
        .unwrap();
        assert_eq!(attempts, 3);
        assert_eq!(read(&root).unwrap().unwrap().1, b"payload");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn commit_keeps_the_original_error_after_transient_lock_retries_are_exhausted() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let record = record_for(b"payload");
        let mut attempts = 0;
        let error = commit_with(&root, &record, b"payload", &[Duration::ZERO], |_, _| {
            attempts += 1;
            Err(std::io::Error::from_raw_os_error(32))
        })
        .unwrap_err();
        assert_eq!(attempts, 2);
        assert!(error.contains("Failed to finalize the DBX update cache"), "{error}");
        assert!(error.contains("ready"), "{error}");
        assert!(!root.join("ready").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn discard_retries_a_transient_lock_and_then_removes_the_cache() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("ready")).unwrap();
        fs::write(root.join("ready/package"), b"stale").unwrap();
        let mut attempts = 0;
        discard_with(&root, &[Duration::ZERO; 2], |path| {
            attempts += 1;
            if attempts <= 2 {
                return Err(std::io::Error::from_raw_os_error(5));
            }
            fs::remove_dir_all(path)
        })
        .unwrap();
        assert_eq!(attempts, 3);
        assert!(!root.join("ready").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn discard_does_not_retry_an_unrelated_removal_error() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("ready")).unwrap();
        let mut attempts = 0;
        let error = discard_with(&root, &[Duration::ZERO; 3], |_| {
            attempts += 1;
            Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "busy"))
        })
        .unwrap_err();
        assert_eq!(attempts, 1);
        assert!(error.contains("Failed to clear the previous DBX update cache"), "{error}");
        assert!(root.join("ready").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn discard_treats_a_missing_cache_as_success_without_retrying() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut attempts = 0;
        discard_with(&root, &[Duration::ZERO; 3], |_| {
            attempts += 1;
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "missing"))
        })
        .unwrap();
        assert_eq!(attempts, 1);
    }

    #[test]
    fn commit_does_not_retry_a_rename_error_that_is_not_a_windows_lock() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let record = record_for(b"payload");
        let mut attempts = 0;
        let error = commit_with(&root, &record, b"payload", &[Duration::ZERO; 3], |_, _| {
            attempts += 1;
            Err(std::io::Error::from_raw_os_error(2))
        })
        .unwrap_err();
        assert_eq!(attempts, 1);
        assert!(error.contains("Failed to finalize the DBX update cache"), "{error}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovered_cache_does_not_replace_a_different_profiles_package() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let saved = b"original update";
        let current = b"new download";
        let record = record_for(saved);
        let mut other = record_for(current);
        other.info.cache_id = "other-profile".into();
        commit(root, &record, saved).unwrap();
        for evicted in ["ready/package", "ready/metadata.json"] {
            fs::remove_file(root.join(evicted)).unwrap();
            assert!(read(root).unwrap().is_none());
            recover(root, &record, saved).unwrap();
            assert_eq!(read(root).unwrap().unwrap().1, saved);
        }
        fs::write(root.join("ready/package"), b"corrupt data").unwrap();
        assert!(read(root).is_err());
        assert!(recover(root, &record, saved).is_err());

        commit(root, &other, current).unwrap();
        assert!(recover(root, &record, saved).is_err());
        discard_matching(root, &record.info.cache_id).unwrap();
        assert_eq!(read(root).unwrap().unwrap().1, current);
    }

    #[test]
    fn incomplete_writes_are_invisible_and_commit_roundtrips() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("partial-abandoned")).unwrap();
        assert!(read(&root).unwrap().is_none());
        let record = CacheRecord {
            schema_version: 1,
            package_kind: "test".into(),
            package_length: 14,
            package_sha256: digest(b"signed payload"),
            info: DownloadedUpdate {
                cache_id: "test".into(),
                version: "99.0.0".into(),
                portable_mode: false,
                release_url: String::new(),
                release_notes: String::new(),
                downloaded_at: 1,
                channel: dbx_core::update::UpdateChannel::Stable,
                release_tag: None,
                is_promoted: true,
            },
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            manifest: None,
            signature: None,
        };
        commit(&root, &record, b"signed payload").unwrap();
        assert_eq!(read(&root).unwrap().unwrap().1, b"signed payload");
        commit(&root, &record, b"replacement").unwrap();
        fs::write(root.join("ready/package"), b"changed payload").unwrap();
        assert!(read(&root).unwrap_err().contains("corrupt"));
        fs::write(root.join("ready/package"), b"signed payload").unwrap();
        let mut wrong_schema = record.clone();
        wrong_schema.schema_version = 99;
        fs::write(root.join("ready/metadata.json"), serde_json::to_vec(&wrong_schema).unwrap()).unwrap();
        assert!(read(&root).unwrap_err().contains("schema"));
        fs::write(root.join("ready/metadata.json"), b"truncated").unwrap();
        assert!(read(&root).is_err());
        discard(&root).unwrap();
        assert!(read(&root).unwrap().is_none());
        cleanup_partial(&root).unwrap();
        assert!(!root.join("partial-abandoned").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
