//! Directory handles: a session-scoped, user-consented directory grant that a
//! plugin can silently enumerate, read, and write within. The canonical root
//! never leaves the Rust side — every access is gated by an opaque uuid and
//! owner check — and writes use atomic temp+rename so a failed save never
//! leaves the previous contents truncated.
//!
//! Mirroring the file-handle model, the canonical root is frozen at
//! `open_folder` time and re-validated on every subsequent call: if the OS
//! path was replaced (symlink swap, external rename), the grant is refused
//! immediately. Every relative path is lexically validated (no absolute paths,
//! no `..` components) and then canonicalized through its nearest existing
//! ancestor so symlinks inside the grant cannot escape it.

use std::collections::HashMap;
use std::fs::{create_dir_all, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use dbx_core::sql::encode_sql_file_text;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::PluginFileState;
use crate::commands::external_sql;

/// Bounds the synchronous expansion walk, matching the drop-folder cap.
const MAX_FOLDER_ENTRIES: usize = 2000;
const MAX_FOLDER_DEPTH: usize = 8;
/// Hard bound on the entries one directory may contribute to a scan, so a
/// directory with millions of children cannot exhaust memory before the
/// response cap applies.
const MAX_DIR_CHILDREN: usize = 2000;
/// Hard bound on the total entries inspected by one listing call, including
/// entries that are filtered out or skipped, which keeps worst-case walk time
/// bounded as a directory tree grows.
const MAX_FOLDER_SCAN_ENTRIES: usize = 10_000;
/// Ceiling for one `folderWriteBinary` request expressed as base64 characters,
/// matching the bridge validator and the documented contract (8 MiB of base64,
/// about 6 MiB of file bytes). Larger files must be chunked with `offset`.
pub(super) const MAX_FOLDER_BINARY_BASE64_BYTES: usize = 8 * 1024 * 1024;
/// Per-plugin record of recently granted project folders, stored as
/// `plugin-data/<plugin-id>/recent-folders.json`. Only canonical paths that the
/// user confirmed in the native picker are recorded; plugins see the opaque
/// `id` instead of the path.
const RECENT_FOLDERS_FILE: &str = "recent-folders.json";
/// Marker that identifies one installation of a plugin.
///
/// `recent-folders.json` is plugin data and therefore survives an uninstall,
/// and its removal can fail (a locked or read-only data directory). Binding
/// every persisted grant to a token stored inside the plugin's *installation*
/// container closes that hole: uninstalling removes the container, so a
/// reinstall starts with a fresh token and grants recorded by the previous
/// install can never be reopened silently.
const INSTALL_TOKEN_FILE: &str = ".folder-grant-token";
/// Keeps the dropdown short while covering day-to-day project switching.
const MAX_RECENT_FOLDERS: usize = 10;
/// Bounds the chunked uploads alive at once. Each in-flight upload holds a
/// staging descriptor until the plugin finishes it or its session ends.
const MAX_CHUNK_UPLOADS: usize = 64;
/// An unfinished chunked upload is abandoned after this long: a plugin that
/// vanishes without closing its handle must not pin a staging file forever.
const CHUNK_UPLOAD_TTL: Duration = Duration::from_secs(30 * 60);
/// Staging entries carry their own prefix so a leftover is distinguishable
/// from the short-lived `.dbx-tmp-` file an atomic replace uses.
const CHUNK_TEMP_PREFIX: &str = ".dbx-part-";

/// Stable identity of a directory. A canonical path string alone cannot tell
/// two directories that occupy the same path apart; Unix uses (device, inode)
/// and Windows uses (volume serial, file index) to anchor a consent to the
/// actual directory the user picked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct DirIdentity {
    a: u64,
    b: u64,
}

/// Opens a path for identity probing. Directories need
/// FILE_FLAG_BACKUP_SEMANTICS on Windows, which `File::open` does not pass.
fn open_for_identity(path: &Path) -> Result<File, String> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_BACKUP_SEMANTICS lets the handle refer to a directory.
        OpenOptions::new().read(true).custom_flags(0x0200_0000).open(path).map_err(|_| "cannot open path".to_string())
    }
    #[cfg(not(windows))]
    {
        File::open(path).map_err(|_| "cannot open path".to_string())
    }
}

/// Reads the stable identity of an open handle. Unix takes (device, inode)
/// from metadata; Windows queries BY_HANDLE_FILE_INFORMATION because the
/// matching `MetadataExt` accessors are still unstable there.
fn identity_of(file: &File) -> Result<DirIdentity, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = file.metadata().map_err(|_| "cannot stat path".to_string())?;
        Ok(DirIdentity { a: meta.dev(), b: meta.ino() })
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: `file` owns a valid handle for the duration of this call and
        // `info` is a valid, writable out-parameter.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
            return Err("cannot stat path".to_string());
        }
        let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        Ok(DirIdentity { a: u64::from(info.dwVolumeSerialNumber), b: index })
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = file;
        Ok(DirIdentity { a: 0, b: 0 })
    }
}

/// Reads a directory identity without following links. Both a symlink and a
/// non-directory are refused: the consent anchor must be a real directory.
fn dir_identity(path: &Path) -> Result<DirIdentity, String> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| "cannot inspect directory".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("path is not a real directory".to_string());
    }
    identity_of(&open_for_identity(path)?)
}

/// Opens the descriptor that becomes the anchor of a grant. Every relative
/// lookup, listing and write starts from this handle, so the granted directory
/// object — not whatever the path happens to name later — is what operations
/// act on.
fn open_dir_handle(path: &Path) -> Result<File, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // O_NOFOLLOW / O_DIRECTORY: the anchor must be a real directory even if
        // the path was swapped between the metadata check and this open.
        OpenOptions::new()
            .read(true)
            .custom_flags(::libc::O_NOFOLLOW | ::libc::O_DIRECTORY | ::libc::O_CLOEXEC)
            .open(path)
            .map_err(|_| "cannot open path".to_string())
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        // FILE_FLAG_BACKUP_SEMANTICS opens a directory; the explicit access mask
        // adds FILE_TRAVERSE, which relative `NtCreateFile` lookups require.
        OpenOptions::new()
            .read(true)
            .access_mode(FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .map_err(|_| "cannot open path".to_string())
    }
    #[cfg(not(any(unix, windows)))]
    {
        File::open(path).map_err(|_| "cannot open path".to_string())
    }
}

/// Persisted recent grant. The canonical `path` stays in the host: plugins only
/// receive `id`, so a path can never become a reusable credential. `identity`
/// binds the consent to the directory that was actually selected; records
/// written before this field existed have `None` and require re-consent.
/// `install_token` ties the record to one installation, so a leftover file from
/// an uninstalled plugin cannot be reused by a later install.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecentFolderRecord {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) path: String,
    #[serde(default)]
    pub(super) read_only: bool,
    #[serde(default)]
    pub(super) identity: Option<DirIdentity>,
    #[serde(default)]
    pub(super) install_token: Option<String>,
}

/// Plugin-facing entry for a recent project: opaque id, display name and a
/// masked label for the dropdown.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecentFolderMeta {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) label: String,
    /// True when the recorded directory identity no longer matches (or the
    /// record predates identity tracking). The plugin must call `pickFolder`
    /// with this id as `defaultRef` to obtain fresh consent.
    pub(crate) needs_confirmation: bool,
}

/// Display-only label derived from the canonical path: the home directory is
/// collapsed to `~`, and paths outside home keep their last six segments so
/// sibling projects stay distinguishable. It exists for plugin UIs only; it is
/// never used for filesystem access, and the real path never leaves the host.
pub(super) fn display_label(path: &Path) -> String {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    if let Some(home) = home {
        if let Ok(rest) = path.strip_prefix(&home) {
            let rest = rest.to_string_lossy().replace('\\', "/");
            return if rest.is_empty() { "~".to_string() } else { format!("~/{rest}") };
        }
    }
    let mut segments: Vec<String> = Vec::new();
    for component in path.components() {
        if let std::path::Component::Normal(value) = component {
            segments.push(value.to_string_lossy().into_owned());
        }
    }
    // Outside home the volume/root is hidden but enough trailing segments are
    // kept for a plausible label, e.g. `…/Files/code/db/demo/models/v2`.
    let start = segments.len().saturating_sub(6);
    format!("…/{}", segments[start..].join("/"))
}

/// Location of the recent-folders file.
fn recent_folders_path(data_dir: &Path) -> PathBuf {
    data_dir.join(RECENT_FOLDERS_FILE)
}

/// Display name for a granted root (its last path segment).
fn folder_display_name(path: &Path) -> String {
    path.file_name().map(|value| value.to_string_lossy().into_owned()).unwrap_or_else(|| "project".to_string())
}

/// Reads the recorded grants. A missing or corrupt file means an empty list and
/// never blocks granting a new folder. Legacy files holding plain path strings
/// are upgraded and written back immediately, so the generated ids stay stable
/// across restarts (a regenerated id would break `openFolderRef`).
fn load_recent_folders(data_dir: &Path) -> Vec<RecentFolderRecord> {
    let Ok(raw) = std::fs::read(recent_folders_path(data_dir)) else {
        return Vec::new();
    };
    if let Ok(records) = serde_json::from_slice::<Vec<RecentFolderRecord>>(&raw) {
        return records;
    }
    let migrated: Vec<RecentFolderRecord> = serde_json::from_slice::<Vec<String>>(&raw)
        .unwrap_or_default()
        .into_iter()
        .map(|path| RecentFolderRecord {
            id: Uuid::new_v4().to_string(),
            name: folder_display_name(Path::new(&path)),
            path,
            read_only: false,
            identity: None,
            install_token: None,
        })
        .collect();
    if !migrated.is_empty() {
        let _ = write_recent_folders(data_dir, &migrated);
    }
    migrated
}

/// Atomically replaces the list (temp file + fsync + rename) so a crash cannot
/// corrupt the previous history.
fn write_recent_folders(data_dir: &Path, records: &[RecentFolderRecord]) -> Result<(), String> {
    create_dir_all(data_dir).map_err(|error| format!("cannot create plugin data directory: {error}"))?;
    let encoded = serde_json::to_vec(records).map_err(|error| format!("cannot encode recent folders: {error}"))?;
    let target = recent_folders_path(data_dir);
    let temp = format!("{}.tmp", target.to_string_lossy());
    {
        let mut file =
            File::create(&temp).map_err(|error| format!("cannot create recent folders temp file: {error}"))?;
        file.write_all(&encoded).map_err(|error| format!("cannot write recent folders: {error}"))?;
        file.sync_all().map_err(|error| format!("cannot flush recent folders: {error}"))?;
    }
    std::fs::rename(&temp, &target).map_err(|error| format!("cannot replace recent folders: {error}"))
}

/// Reads (or lazily creates) the token that identifies the current
/// installation of a plugin, from its installation container.
///
/// `None` means the token cannot be established, in which case no persisted
/// grant is considered valid and the user is asked again: consent that cannot
/// be bound to an installation must not be reopened silently.
pub(super) fn install_token(plugin_dir: &Path) -> Option<String> {
    let path = plugin_dir.join(INSTALL_TOKEN_FILE);
    match std::fs::read_to_string(&path) {
        Ok(token) if !token.trim().is_empty() => return Some(token.trim().to_string()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            log::warn!("plugin folder: cannot read the install token: {error}");
            return None;
        }
    }
    let token = Uuid::new_v4().to_string();
    if let Err(error) = std::fs::write(&path, &token) {
        log::warn!("plugin folder: cannot record the install token: {error}");
        return None;
    }
    Some(token)
}

/// Locks the grant store for one read-modify-write cycle.
///
/// Every update of `recent-folders.json` — recording a consent, reordering on
/// reopen, dropping a revoked record, and the cleanup in [`recent_folder_metas`]
/// — runs while holding this gate. Without it two concurrent writers each load
/// the whole list and write it back, so the later write silently drops the other
/// change: a revocation can be resurrected, or a freshly recorded grant lost.
fn lock_grant_store(state: &PluginFileState) -> std::sync::MutexGuard<'_, ()> {
    // A panic while the gate was held must not fail every later grant operation.
    // The guarded value is unit and the file is always replaced atomically, so
    // there is no invariant a poisoning could keep inconsistent.
    state.recent_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Records one user consent (canonical path), deduplicated and capped, and
/// returns the stable opaque id for it. Only a successful native-picker
/// selection calls this, so the renderer can never add a grant on its own.
///
/// `identity` must come from the descriptor the grant was opened on (see
/// [`grant_identity`]) and `install_token` from [`install_token`]: re-reading
/// either value here would let a directory that replaced the selected one
/// between the dialog and this write become the recorded consent.
pub(super) fn remember_recent_folder(
    state: &PluginFileState,
    data_dir: &Path,
    root: &Path,
    read_only: bool,
    identity: DirIdentity,
    install_token: Option<&str>,
) -> String {
    let _gate = lock_grant_store(state);
    let mut records = load_recent_folders(data_dir);
    let canonical = root.to_string_lossy().into_owned();
    let existing = records.iter().find(|record| record.path == canonical).cloned();
    let id = existing.as_ref().map(|record| record.id.clone()).unwrap_or_else(|| Uuid::new_v4().to_string());
    let name = existing.map(|record| record.name).unwrap_or_else(|| folder_display_name(root));
    records.retain(|record| record.path != canonical);
    records.insert(
        0,
        RecentFolderRecord {
            id: id.clone(),
            name,
            path: canonical,
            read_only,
            identity: Some(identity),
            install_token: install_token.map(str::to_string),
        },
    );
    records.truncate(MAX_RECENT_FOLDERS);
    // History is a convenience: a failed write must not fail the grant.
    let _ = write_recent_folders(data_dir, &records);
    id
}

/// Moves an existing record to the front without recomputing or overwriting
/// its identity. `openFolderRef` uses this after verification so a race during
/// the reorder cannot re-anchor the grant to a different directory.
///
/// The caller must hold the grant gate ([`lock_grant_store`]).
pub(super) fn touch_recent_folder(data_dir: &Path, id: &str) {
    let mut records = load_recent_folders(data_dir);
    if let Some(index) = records.iter().position(|record| record.id == id) {
        let record = records.remove(index);
        records.insert(0, record);
        let _ = write_recent_folders(data_dir, &records);
    }
}

/// Resolves an opaque id to a recorded grant; callers validate the directory
/// still exists before opening it.
///
/// The caller must hold the grant gate ([`lock_grant_store`]).
pub(super) fn find_recent_folder(data_dir: &Path, id: &str) -> Option<RecentFolderRecord> {
    load_recent_folders(data_dir).into_iter().find(|record| record.id == id)
}

/// Resolves a recent grant for the native picker while holding the same gate
/// used by every other recent-folder read-modify-write operation. The lock is
/// released before the picker dialog is shown.
pub(super) fn find_recent_folder_for_picker(
    state: &PluginFileState,
    data_dir: &Path,
    id: &str,
) -> Option<RecentFolderRecord> {
    let _gate = lock_grant_store(state);
    find_recent_folder(data_dir, id)
}

/// Drops one persisted grant, which is how a user withdraws consent for a
/// folder without uninstalling the plugin. Reports whether a record existed.
///
/// The caller must hold the grant gate ([`lock_grant_store`]).
pub(super) fn forget_recent_folder(data_dir: &Path, id: &str) -> bool {
    let mut records = load_recent_folders(data_dir);
    let before = records.len();
    records.retain(|record| record.id != id);
    if records.len() == before {
        return false;
    }
    match write_recent_folders(data_dir, &records) {
        Ok(()) => true,
        Err(error) => {
            // The record is gone from memory either way, but reporting success
            // would tell the user a permission they still have was revoked.
            log::warn!("plugin folder: cannot persist the revoked grant: {error}");
            false
        }
    }
}

/// Revokes one persisted grant and every live handle opened through it.
///
/// Dropping only the record would leave a workbench that is already open with a
/// working grant, so the handles anchored on the same directory are released
/// too (their staged uploads included). Reports whether a record existed.
///
/// The removal and the sweep happen under the reopen gate (see
/// [`open_recent_folder`]), so a `openFolderRef` that verified the record just
/// before the user revoked it cannot insert a handle afterwards.
pub(crate) fn revoke_recent_folder(state: &PluginFileState, data_dir: &Path, plugin_id: &str, id: &str) -> bool {
    let _gate = lock_grant_store(state);
    let Some(record) = find_recent_folder(data_dir, id) else {
        return false;
    };
    let root = Path::new(&record.path);
    // The record goes first, and nothing else happens until it is gone: a saved
    // grant that could not be removed would still authorize a reopen, so
    // releasing the live handles alone would leave the user believing consent
    // was withdrawn while `openFolderRef` kept working. On a failed write the
    // handles stay and the caller keeps showing the grant.
    if !forget_recent_folder(data_dir, id) {
        log::warn!("plugin folder: could not remove grant {id} from disk; keeping its live handles");
        return false;
    }
    let (removed, activities): (Vec<String>, Vec<Arc<FolderActivity>>) = {
        let mut folders = state.folders.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let handles: Vec<String> = folders
            .iter()
            .filter(|(_, open)| open.plugin_id == plugin_id && open.root.as_path() == root)
            .map(|(handle, _)| handle.clone())
            .collect();
        let activities =
            handles.iter().filter_map(|handle| folders.get(handle).map(|open| Arc::clone(&open.activity))).collect();
        for handle in &handles {
            folders.remove(handle);
        }
        (handles, activities)
    };
    if !removed.is_empty() {
        discard_chunk_uploads(state, |upload| removed.contains(&upload.folder_handle_id));
        for activity in activities {
            activity.close();
        }
        log::info!("plugin folder: revoked {} live handle(s) with the grant", removed.len());
    }
    true
}

/// Reopens a persisted grant while holding the same gate revocation takes.
///
/// Verification and the handle insert are one critical section, so the two
/// operations cannot interleave: either the handle exists when the sweep runs
/// and is released with the record, or the record is already gone and this
/// verification fails. Accepting a record that is being revoked would leave the
/// plugin with a working handle after the user withdrew consent.
pub(super) fn open_recent_folder(
    state: &PluginFileState,
    data_dir: &Path,
    plugin_id: &str,
    reference: &str,
    session_id: &str,
    install_token: Option<&str>,
) -> Result<FolderHandleMeta, String> {
    let _gate = lock_grant_store(state);
    let (record, path, identity) =
        verify_recent_grant(data_dir, reference, install_token).map_err(|error| match error {
            RecentGrantError::Missing => "folder is not in this plugin's recent grants".to_string(),
            RecentGrantError::NeedsConfirmation => "grant_needs_confirmation".to_string(),
        })?;
    // Reopening counts as recent use. Reorder without recomputing the identity:
    // a race here must not re-anchor the grant elsewhere.
    touch_recent_folder(data_dir, reference);
    let mut meta = open_folder_with_identity(state, plugin_id, &path, session_id, identity, record.read_only)?;
    meta.id = Some(reference.to_string());
    Ok(meta)
}

/// True when a persisted record may still be reopened without asking again:
/// the install that recorded it is the current install, the recorded identity
/// is present, and the path still resolves to that exact directory.
fn grant_matches(record: &RecentFolderRecord, install_token: Option<&str>) -> bool {
    let (Some(expected), Some(current)) = (record.identity, install_token) else {
        return false;
    };
    if record.install_token.as_deref() != Some(current) {
        return false;
    }
    dir_identity(Path::new(&record.path)).map(|actual| actual == expected).unwrap_or(false)
}

/// Why a persisted grant cannot be reopened silently.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RecentGrantError {
    /// The id is not in this plugin's history.
    Missing,
    /// The directory was replaced, became a link, the record predates identity
    /// tracking, or it was recorded by another installation; native re-consent
    /// is required.
    NeedsConfirmation,
}

/// Verifies that a persisted grant still points at the exact directory the
/// user consented to before any handle is issued. Kept free of Tauri types so
/// the identity rules are directly unit-testable.
pub(super) fn verify_recent_grant(
    data_dir: &Path,
    id: &str,
    install_token: Option<&str>,
) -> Result<(RecentFolderRecord, PathBuf, DirIdentity), RecentGrantError> {
    let record = find_recent_folder(data_dir, id).ok_or(RecentGrantError::Missing)?;
    let current = install_token.ok_or(RecentGrantError::NeedsConfirmation)?;
    if record.install_token.as_deref() != Some(current) {
        return Err(RecentGrantError::NeedsConfirmation);
    }
    let expected = record.identity.ok_or(RecentGrantError::NeedsConfirmation)?;
    let actual = dir_identity(Path::new(&record.path)).map_err(|_| RecentGrantError::NeedsConfirmation)?;
    if actual != expected {
        return Err(RecentGrantError::NeedsConfirmation);
    }
    let path = PathBuf::from(&record.path);
    Ok((record, path, actual))
}

/// Lists recent projects, dropping folders that were deleted or moved.
///
/// The cleanup is a read-modify-write, so it takes the grant gate: a listing
/// that ran unlocked could write a list it read before a revocation and undo it.
pub(crate) fn recent_folder_metas(
    state: &PluginFileState,
    data_dir: &Path,
    install_token: Option<&str>,
) -> Vec<RecentFolderMeta> {
    let _gate = lock_grant_store(state);
    let mut stored = load_recent_folders(data_dir);
    let before = stored.len();
    stored.retain(|record| Path::new(&record.path).is_dir());
    if stored.len() != before {
        let _ = write_recent_folders(data_dir, &stored);
    }
    stored
        .into_iter()
        .map(|record| {
            let needs_confirmation = !grant_matches(&record, install_token);
            RecentFolderMeta {
                label: display_label(Path::new(&record.path)),
                id: record.id,
                name: record.name,
                needs_confirmation,
            }
        })
        .collect()
}

/// One granted directory. `root` is canonical and **frozen** at
/// `open_folder` time. Every subsequent call starts from `handle`, the
/// descriptor opened on that directory when the user consented, so the work
/// stays inside the directory object that was actually granted even if the
/// path is renamed or replaced in between; the path is re-checked too, and a
/// diverged root is refused immediately.
#[derive(Clone)]
pub(crate) struct OpenFolder {
    /// Canonical absolute path captured at `open_folder`. Immutable.
    root: PathBuf,
    /// Identity of the directory behind `root` at consent time. Immutable.
    identity: DirIdentity,
    /// Directory descriptor opened at consent time. Every relative lookup,
    /// listing and write is anchored here instead of re-opening the path.
    handle: Arc<File>,
    plugin_id: String,
    /// Workbench instance that requested the grant. Handles are reclaimed per
    /// (plugin, session), so closing one workbench never revokes a sibling's.
    session_id: String,
    read_only: bool,
    activity: Arc<FolderActivity>,
}

/// Tracks filesystem operations that have passed the handle lookup. Closing a
/// handle marks it inactive and waits for these operations to finish, so a
/// session sweep cannot return while an already-authorized write is still able
/// to commit.
struct FolderActivity {
    state: Mutex<FolderActivityState>,
    idle: Condvar,
}

struct FolderActivityState {
    accepting: bool,
    active: usize,
}

impl FolderActivity {
    fn new() -> Self {
        Self { state: Mutex::new(FolderActivityState { accepting: true, active: 0 }), idle: Condvar::new() }
    }

    fn acquire(self: &Arc<Self>) -> Result<FolderLease, String> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.accepting {
            return Err("unknown plugin folder handle".to_string());
        }
        state.active += 1;
        Ok(FolderLease { token: Arc::new(FolderLeaseToken { activity: Arc::clone(self) }) })
    }

    fn close(&self) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.accepting = false;
        while state.active > 0 {
            state = self.idle.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

#[derive(Clone)]
pub(super) struct FolderLease {
    // The token is intentionally held for its Drop implementation.
    #[allow(dead_code)]
    token: Arc<FolderLeaseToken>,
}

struct FolderLeaseToken {
    activity: Arc<FolderActivity>,
}

impl Drop for FolderLeaseToken {
    fn drop(&mut self) {
        let mut state = self.activity.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active = state.active.saturating_sub(1);
        if state.active == 0 {
            self.activity.idle.notify_all();
        }
    }
}

/// The verified anchor for one call: the frozen canonical path plus the
/// directory descriptor every filesystem operation must start from. Returned by
/// [`check_root_unchanged`] so no caller can fall back to opening the path
/// again and lose the anchor.
struct GrantRoot {
    path: PathBuf,
    handle: Arc<File>,
    lease: FolderLease,
}

impl GrantRoot {
    /// Frozen canonical root, used for display and for handing an entry to an
    /// external opener.
    fn path(&self) -> &Path {
        &self.path
    }

    /// Directory descriptor every relative lookup starts from.
    fn handle(&self) -> &File {
        &self.handle
    }
}

/// Wire shape for the handle metadata returned by `pickFolder` / `openFolderRef`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderHandleMeta {
    pub(crate) folder_handle_id: String,
    pub(crate) name: String,
    /// Opaque id of the persisted recent-grant record. It is the only value a
    /// plugin can hand back to reopen the folder; the absolute path stays here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    /// Masked path label for the plugin's UI (see `display_label`).
    pub(crate) label: String,
}

/// One directory entry on the wire.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderEntry {
    pub(crate) name: String,
    pub(crate) relative_path: String,
    pub(crate) kind: String, // "file" | "directory"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) modified_at: Option<u64>,
}

/// Recursive listing result; `truncated` mirrors the drop-expansion contract.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderListResult {
    pub(crate) entries: Vec<FolderEntry>,
    pub(crate) truncated: bool,
}

/// Registers `root` as a folder handle for `plugin_id`. The caller must have
/// obtained consent already (a native picker); this function only validates
/// and records it. The canonical root is frozen here and never re-derived
/// from the OS path afterwards.
pub(super) fn open_folder(
    state: &PluginFileState,
    plugin_id: &str,
    root: &Path,
    session_id: &str,
    read_only: bool,
) -> Result<FolderHandleMeta, String> {
    open_folder_impl(state, plugin_id, root, session_id, None, read_only)
}

/// Opens a folder whose identity was already checked by `verify_recent_grant`.
/// Refusing a mismatch here closes the gap between verifying a persisted grant
/// and issuing the session handle.
pub(super) fn open_folder_with_identity(
    state: &PluginFileState,
    plugin_id: &str,
    root: &Path,
    session_id: &str,
    expected: DirIdentity,
    read_only: bool,
) -> Result<FolderHandleMeta, String> {
    open_folder_impl(state, plugin_id, root, session_id, Some(expected), read_only)
}

fn open_folder_impl(
    state: &PluginFileState,
    plugin_id: &str,
    root: &Path,
    session_id: &str,
    expected: Option<DirIdentity>,
    read_only: bool,
) -> Result<FolderHandleMeta, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    // The session anchors teardown to one workbench; an empty value would make
    // every grant unwind together, which is the bug this field fixes.
    if session_id.trim().is_empty() {
        return Err("workbench session id is required".to_string());
    }
    let canonical = root.canonicalize().map_err(|error| format!("cannot resolve folder path: {error}"))?;
    let meta = std::fs::metadata(&canonical).map_err(|error| format!("folder is not accessible: {error}"))?;
    if !meta.is_dir() {
        return Err("path is not a directory".to_string());
    }
    // The descriptor opened here is the grant. Its identity is recorded from the
    // same handle that later operations use, so there is no window in which the
    // checked directory and the working directory can differ.
    let handle = open_dir_handle(&canonical)?;
    let identity = identity_of(&handle)?;
    if expected.is_some_and(|expected| expected != identity) {
        log::warn!("plugin folder: persisted grant changed between verification and open");
        return Err("granted folder was modified on disk".to_string());
    }
    let name = canonical.file_name().and_then(|value| value.to_str()).unwrap_or("project").to_string();
    let label = display_label(&canonical);
    let folder_handle_id = Uuid::new_v4().to_string();
    let mut folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
    folders.insert(
        folder_handle_id.clone(),
        OpenFolder {
            root: canonical,
            identity,
            handle: Arc::new(handle),
            plugin_id: plugin_id.to_string(),
            session_id: session_id.to_string(),
            read_only,
            activity: Arc::new(FolderActivity::new()),
        },
    );
    Ok(FolderHandleMeta { folder_handle_id, name, id: None, label })
}

/// Identity of the directory a live grant was opened on, taken from the
/// descriptor itself rather than from the path. `pickFolder` persists exactly
/// this value, so the recorded consent can only ever describe the directory
/// object that was opened — never whatever the path names at record time.
pub(super) fn grant_identity(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
) -> Result<DirIdentity, String> {
    let folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
    Ok(lookup(&folders, plugin_id, folder_handle_id)?.identity)
}

/// Looks up a handle and enforces plugin ownership. Callers **must** invoke
/// [`check_root_unchanged`] on the result before doing any filesystem work so
/// a replaced grant root (symlink swap / rename) is refused before a single
/// byte is read or written.
fn lookup<'a>(
    folders: &'a HashMap<String, OpenFolder>,
    plugin_id: &str,
    folder_handle_id: &str,
) -> Result<&'a OpenFolder, String> {
    let entry = folders.get(folder_handle_id).ok_or_else(|| "unknown plugin folder handle".to_string())?;
    if entry.plugin_id != plugin_id {
        log::warn!("plugin folder handle belongs to another plugin (caller: {plugin_id})");
        return Err("unknown plugin folder handle".to_string());
    }
    Ok(entry)
}

/// Verifies that the grant root still names the directory that was consented
/// to, and hands back the anchored descriptor for the call.
///
/// The held descriptor is the ground truth: it cannot be redirected, so its
/// identity is what every operation is anchored on. The path is checked as well
/// so a folder the user moved away (or something replaced) is refused instead
/// of being written to invisibly — that check is advisory for containment,
/// since the work always goes through the handle.
fn check_root_unchanged(open: &OpenFolder) -> Result<GrantRoot, String> {
    let lease = open.activity.acquire()?;
    let held = identity_of(&open.handle).map_err(|_| "granted folder is no longer accessible".to_string())?;
    if held != open.identity {
        log::warn!("plugin folder: grant root handle identity changed");
        return Err("granted folder was modified on disk".to_string());
    }
    let meta =
        std::fs::symlink_metadata(&open.root).map_err(|_| "granted folder is no longer accessible".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        log::warn!("plugin folder: grant root is no longer a real directory");
        return Err("granted folder was modified on disk".to_string());
    }
    let on_disk =
        identity_of(&open_dir_handle(&open.root)?).map_err(|_| "granted folder is no longer accessible".to_string())?;
    if on_disk != open.identity {
        log::warn!("plugin folder: grant root identity changed at {}", open.root.display());
        return Err("granted folder was modified on disk".to_string());
    }
    Ok(GrantRoot { path: open.root.clone(), handle: open.handle.clone(), lease })
}

/// Joins `relative` onto the grant root after lexical validation.
/// Rejects absolute paths, `..` components, and platform prefixes, so the
/// result is always lexically under the root; callers still canonicalize to
/// defeat symlink escapes.
fn join_under_root(root: &Path, relative: &str) -> Result<PathBuf, String> {
    // Convert any '/' separators (the cross-platform bridge contract) to the
    // host's native MAIN_SEPARATOR before PathBuf sees it.
    let rel = PathBuf::from(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
    if rel.is_absolute() {
        return Err("absolute paths are not allowed".to_string());
    }
    for component in rel.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => return Err("relative path resolves outside grant".to_string()),
            Component::RootDir | Component::Prefix(_) => return Err("absolute paths are not allowed".to_string()),
        }
    }
    Ok(root.join(rel))
}

/// Walks every component below `root` using `symlink_metadata` (no-follow).
/// Parent components must be real directories; the final component may be a
/// regular file or missing, but a symlink is rejected at any position.
/// Encountering a missing component means the rest of the suffix is missing
/// too, so there is nothing left to inspect.
///
/// Only the platforms without `openat`/`NtCreateFile` fall back to a path walk,
/// so this helper is compiled for them alone.
#[cfg(not(any(unix, windows)))]
fn assert_no_symlink_components(root: &Path, candidate: &Path) -> Result<(), String> {
    let relative = candidate.strip_prefix(root).map_err(|_| "relative path resolves outside grant".to_string())?;
    let components: Vec<_> = relative.components().collect();
    let mut current = root.to_path_buf();
    for (index, component) in components.iter().enumerate() {
        if matches!(component, Component::CurDir) {
            continue;
        }
        current.push(component);
        let is_leaf = index + 1 == components.len();
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                log::warn!("plugin folder: symlink component rejected at {}", current.display());
                return Err("path crosses a symbolic link inside the grant".to_string());
            }
            Ok(meta) if !is_leaf && !meta.is_dir() => {
                return Err("path component is not a directory".to_string());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("cannot inspect path".to_string()),
        }
    }
    Ok(())
}

/// Creates missing parent directories one level at a time. `create_dir` never
/// follows a link, and an already-existing component is re-checked with
/// `symlink_metadata` before it is accepted as a safe parent.
#[cfg(not(unix))]
fn create_dirs_verified(root: &Path, parent: &Path) -> Result<(), String> {
    let relative = parent.strip_prefix(root).map_err(|_| "relative path resolves outside grant".to_string())?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if matches!(component, Component::CurDir) {
            continue;
        }
        current.push(component);
        match std::fs::create_dir(&current) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = std::fs::symlink_metadata(&current).map_err(|_| "cannot inspect path".to_string())?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err("path crosses a symbolic link inside the grant".to_string());
                }
            }
            Err(_) => return Err("cannot create parent directory".to_string()),
        }
    }
    Ok(())
}

/// Opens a writable file without following a symlink at the final component.
/// Unix writes use `openat` from the anchored parent instead; this path is the
/// fallback for platforms without directory descriptors.
#[cfg(not(unix))]
fn open_no_follow(path: &Path, truncate: bool) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.create(true).write(true).truncate(truncate);
    if std::fs::symlink_metadata(path).map(|meta| meta.file_type().is_symlink()).unwrap_or(false) {
        return Err("target is a symbolic link".to_string());
    }
    options.open(path).map_err(|error| format!("cannot open target file: {error}"))
}

/// Canonicalizes the nearest existing ancestor of `path` and rebuilds the
/// remaining (not-yet-created) suffix, then verifies the result stays under
/// `canonical_root`. Every probe uses `symlink_metadata`: a dangling symlink
/// is "present" as a link and is rejected instead of being treated as a
/// missing segment that can be recreated by `create_dir_all`.
#[cfg(not(any(unix, windows)))]
fn resolve_allowing_missing(path: &Path, canonical_root: &Path) -> Result<PathBuf, String> {
    let mut probe = path;
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let existing = loop {
        match std::fs::symlink_metadata(probe) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    log::warn!("plugin folder: symlink component rejected near {}", probe.display());
                    return Err("path crosses a symbolic link inside the grant".to_string());
                }
                break probe.to_path_buf();
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = probe.file_name().ok_or_else(|| "relative path resolves outside grant".to_string())?;
                missing.push(name.to_os_string());
                probe = probe.parent().ok_or_else(|| "relative path resolves outside grant".to_string())?;
            }
            Err(_) => return Err("cannot resolve path".to_string()),
        }
    };
    let canonical_existing = existing.canonicalize().map_err(|_| "cannot resolve path".to_string())?;
    if !canonical_existing.starts_with(canonical_root) {
        log::warn!(
            "plugin folder: escape attempt rejected near {}",
            missing.last().and_then(|name| name.to_str()).unwrap_or("<unknown>")
        );
        return Err("relative path resolves outside grant".to_string());
    }
    let mut rebuilt = canonical_existing;
    for segment in missing.iter().rev() {
        rebuilt.push(segment);
    }
    assert_no_symlink_components(canonical_root, &rebuilt)?;
    Ok(rebuilt)
}

/// Resolves a relative path to a canonical absolute path inside the grant.
///
/// The caller must have already called [`check_root_unchanged`] on the
/// [`OpenFolder`] — this function trusts the root that was validated there.
#[cfg(not(any(unix, windows)))]
fn resolve_relative(canonical_root: &Path, relative: &str) -> Result<PathBuf, String> {
    let joined = join_under_root(canonical_root, relative)?;
    // Single no-follow choke point shared by reads, listings and writes: a
    // link at any position (including a dangling one) is rejected before
    // canonicalize can resolve it away.
    assert_no_symlink_components(canonical_root, &joined)?;
    if joined.exists() {
        let canonical = joined.canonicalize().map_err(|_| "cannot resolve path".to_string())?;
        if !canonical.starts_with(canonical_root) {
            log::warn!("plugin folder: escape attempt rejected");
            return Err("relative path resolves outside grant".to_string());
        }
        Ok(canonical)
    } else {
        resolve_allowing_missing(&joined, canonical_root)
    }
}

/// Opens `relative` under the granted directory without following a symbolic
/// link at any component.
///
/// Unix walks the path with `openat` from the anchored root descriptor, so a
/// component swapped for a link between validation and the operation can no
/// longer redirect it outside the grant.
#[cfg(unix)]
fn open_under_root(grant: &GrantRoot, relative: &str, want_dir: bool) -> Result<File, String> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let parts = relative_components(relative);
    // Duplicate the anchor so the descriptor handed out is independent of the
    // registry entry that owns the original.
    let mut current = grant.handle().try_clone().map_err(|_| "granted folder is no longer accessible".to_string())?;
    if parts.is_empty() {
        return if want_dir { Ok(current) } else { Err("path is not a file".to_string()) };
    }
    for (index, part) in parts.iter().enumerate() {
        let name = std::ffi::CString::new(part.as_str()).map_err(|_| "invalid path component".to_string())?;
        let last = index + 1 == parts.len();
        let mut flags = ::libc::O_RDONLY | ::libc::O_NOFOLLOW | ::libc::O_CLOEXEC;
        if !last || want_dir {
            flags |= ::libc::O_DIRECTORY;
        }
        // SAFETY: `current` owns a live descriptor and `name` is NUL-terminated,
        // so openat only reads them; a fresh owned descriptor is returned on
        // success and closed together with `current` on failure.
        let fd = unsafe { ::libc::openat(current.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            log::warn!("plugin folder: refusing to cross a link while opening a grant entry");
            return Err("path crosses a symbolic link inside the grant".to_string());
        }
        // SAFETY: `fd` was just returned by openat and is owned by this scope.
        current = unsafe { File::from_raw_fd(fd) };
    }
    Ok(current)
}

/// Windows walks the same path with `NtCreateFile` relative to the anchored
/// root handle, so every component is resolved by the object manager inside the
/// granted directory and cannot be redirected by a path swap.
#[cfg(windows)]
fn open_under_root(grant: &GrantRoot, relative: &str, want_dir: bool) -> Result<File, String> {
    use windows_sys::Wdk::Storage::FileSystem::{
        FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
    };

    let parts = relative_components(relative);
    let mut current = grant.handle().try_clone().map_err(|_| "granted folder is no longer accessible".to_string())?;
    if parts.is_empty() {
        return if want_dir { Ok(current) } else { Err("path is not a file".to_string()) };
    }
    for (index, part) in parts.iter().enumerate() {
        let last = index + 1 == parts.len();
        let directory = !last || want_dir;
        let mut options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;
        options |= if directory { FILE_DIRECTORY_FILE } else { FILE_NON_DIRECTORY_FILE };
        let access = if directory { FILE_TRAVERSE_SYNC } else { FILE_READ_SYNC };
        // FILE_OPEN_REPARSE_POINT resolves the entry itself: a reparse point in
        // any position is returned as a link (and rejected below) instead of
        // being followed.
        let next = nt_open_child(&current, part, access, FILE_OPEN, options, 0)
            .map_err(|_| "path crosses a symbolic link inside the grant".to_string())?;
        if is_reparse_point(&next) {
            log::warn!("plugin folder: refusing to cross a reparse point while opening a grant entry");
            return Err("path crosses a symbolic link inside the grant".to_string());
        }
        current = next;
    }
    Ok(current)
}

/// Remaining platforms have neither `openat` nor Win32 relative creates: the
/// path is resolved with the no-follow walk and the opened entry is
/// identity-checked against a second open.
#[cfg(not(any(unix, windows)))]
fn open_under_root(grant: &GrantRoot, relative: &str, want_dir: bool) -> Result<File, String> {
    let absolute = resolve_relative(grant.path(), relative)?;
    let meta = std::fs::symlink_metadata(&absolute).map_err(|_| "cannot inspect path".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("path crosses a symbolic link inside the grant".to_string());
    }
    if want_dir != meta.is_dir() {
        return Err(if want_dir { "path is not a directory" } else { "path is not a file" }.to_string());
    }
    let file = open_for_identity(&absolute).map_err(|_| "cannot open grant entry".to_string())?;
    let opened = identity_of(&file)?;
    // A second handle confirms the path still resolves to the same entry, so a
    // swap between validation and the first open cannot slip through.
    let confirmation = open_for_identity(&absolute).map_err(|_| "cannot open grant entry".to_string())?;
    if identity_of(&confirmation)? != opened {
        log::warn!("plugin folder: entry changed between validation and open");
        return Err("path was replaced while opening".to_string());
    }
    Ok(file)
}

/// Splits a bridge-relative path into normal components. `join_under_root` has
/// already rejected absolute paths and `..`, so this only drops empty and `.`
/// segments; it never re-interprets the path.
fn relative_components(relative: &str) -> Vec<String> {
    // The bridge contract uses '/', but Windows callers may naturally send '\\'.
    // Treat both spellings as separators before any handle-relative lookup so a
    // reparse point cannot hide inside one unsplit component.
    #[cfg(windows)]
    let parts = relative.split(['/', '\\']);
    #[cfg(not(windows))]
    let parts = relative.split('/');
    parts.filter(|part| !part.is_empty() && *part != ".").map(str::to_string).collect()
}

/// One child of an anchored listing, already resolved without following links
/// so the walk never needs a second path lookup.
struct DirChild {
    name: String,
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
    size: u64,
    modified_at: Option<u64>,
}

/// One batch of children plus the work it took to produce it.
///
/// `inspected` counts **every** directory entry the enumeration looked at,
/// including the ones filtered out afterwards (`.`, `..`, dot-entries), so the
/// scan budgets bound the real enumeration cost instead of the size of the
/// surviving list.
#[derive(Default)]
struct ChildPage {
    children: Vec<DirChild>,
    inspected: usize,
    truncated: bool,
}

/// Lists the children of an open directory descriptor while respecting both
/// budgets **inside** the enumeration loop.
///
/// Unix reads the entries with `fdopendir`/`readdir` on a duplicate of the
/// descriptor and stats each one with `fstatat(AT_SYMLINK_NOFOLLOW)`: names and
/// metadata come from the granted directory object itself, so a directory
/// swapped at the path mid-scan cannot surface outside entries. Windows queries
/// the same directory handle with `NtQueryDirectoryFile`, so no path is involved
/// on either platform; listing never writes.
///
/// `child_budget` bounds the entries returned and `scan_budget` the entries
/// inspected; hitting either one stops the loop and flags `truncated`.
#[cfg(unix)]
fn list_children(handle: &File, child_budget: usize, scan_budget: usize) -> Result<ChildPage, String> {
    use std::os::fd::AsRawFd;

    // Re-open "." so the listing gets its own directory offset. `dup` would
    // share the position with the caller and a second listing of the same
    // directory would start at EOF.
    let dot = c".";
    // SAFETY: `handle` owns a live directory descriptor and `dot` is
    // NUL-terminated; the call returns a fresh owned descriptor.
    let listing_fd = unsafe {
        ::libc::openat(
            handle.as_raw_fd(),
            dot.as_ptr(),
            ::libc::O_RDONLY | ::libc::O_DIRECTORY | ::libc::O_NOFOLLOW | ::libc::O_CLOEXEC,
        )
    };
    if listing_fd < 0 {
        return Err("cannot list directory".to_string());
    }
    // SAFETY: `listing_fd` is owned by this scope and fdopendir takes it over.
    let directory = unsafe { ::libc::fdopendir(listing_fd) };
    if directory.is_null() {
        // SAFETY: fdopendir failed, so the descriptor is still ours to close.
        unsafe { ::libc::close(listing_fd) };
        return Err("cannot list directory".to_string());
    }
    let mut page = ChildPage::default();
    loop {
        // Budgets are checked before the next entry is read, so a directory with
        // millions of children never materialises: the loop stops at the cap.
        if page.children.len() >= child_budget || page.inspected >= scan_budget {
            page.truncated = true;
            break;
        }
        // SAFETY: readdir returns a pointer owned by `directory` and valid until
        // the next call; the name is copied out before then.
        let entry = unsafe { ::libc::readdir(directory) };
        if entry.is_null() {
            break;
        }
        // SAFETY: `entry` is non-null and its `d_name` is NUL-terminated.
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_string_lossy().into_owned();
        // Every entry counts against the scan budget, including the ones that
        // are filtered out below.
        page.inspected += 1;
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let Ok(component) = std::ffi::CString::new(name.clone()) else {
            continue;
        };
        let mut status: ::libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `status` is a writable out-parameter and both other arguments
        // are live for the duration of the call.
        let inspected = unsafe {
            ::libc::fstatat(handle.as_raw_fd(), component.as_ptr(), &mut status, ::libc::AT_SYMLINK_NOFOLLOW)
        };
        if inspected != 0 {
            continue;
        }
        let kind = status.st_mode & ::libc::S_IFMT;
        page.children.push(DirChild {
            name,
            is_dir: kind == ::libc::S_IFDIR,
            is_file: kind == ::libc::S_IFREG,
            is_symlink: kind == ::libc::S_IFLNK,
            size: status.st_size.max(0) as u64,
            modified_at: modified_millis(status.st_mtime, status.st_mtime_nsec),
        });
    }
    // SAFETY: `directory` came from fdopendir and is still live.
    unsafe { ::libc::closedir(directory) };
    Ok(page)
}

/// Converts a split second/nanosecond timestamp into milliseconds since the
/// Unix epoch, matching the value the wire contract advertises.
#[cfg(unix)]
fn modified_millis(seconds: i64, nanos: i64) -> Option<u64> {
    if seconds < 0 {
        return None;
    }
    Some(seconds as u64 * 1000 + (nanos.max(0) as u64) / 1_000_000)
}

/// Windows listing straight off the verified directory handle.
///
/// `NtQueryDirectoryFile` with `FileIdBothDirectoryInformation` returns names and
/// attributes in the same call, so the enumeration never converts the handle back
/// to a path (a rename between the two would have listed a different directory)
/// and never opens the entries again to stat them. Reparse points are reported,
/// then filtered by the walk like on Unix.
#[cfg(windows)]
fn list_children(handle: &File, child_budget: usize, scan_budget: usize) -> Result<ChildPage, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Wdk::Storage::FileSystem::{
        FileIdBothDirectoryInformation, NtQueryDirectoryFile, FILE_ID_BOTH_DIR_INFORMATION,
    };
    use windows_sys::Win32::Foundation::{STATUS_BUFFER_OVERFLOW, STATUS_NO_MORE_FILES, STATUS_SUCCESS};
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    // 64 KiB holds a few dozen records per call, so the buffer stays small while
    // still amortising the syscall on directories with many children.
    let mut buffer = vec![0u8; 64 * 1024];
    let mut page = ChildPage::default();
    let mut restart_scan = true;
    loop {
        if page.children.len() >= child_budget || page.inspected >= scan_budget {
            page.truncated = true;
            return Ok(page);
        }
        let mut status_block: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        // SAFETY: the handle is live, `buffer` is writable for its whole length
        // and `status_block` is a valid out-parameter for the duration of the call.
        let status = unsafe {
            NtQueryDirectoryFile(
                handle.as_raw_handle() as _,
                std::ptr::null_mut(),
                None,
                std::ptr::null(),
                &mut status_block,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                FileIdBothDirectoryInformation,
                false,
                std::ptr::null(),
                restart_scan,
            )
        };
        restart_scan = false;
        if status == STATUS_NO_MORE_FILES {
            return Ok(page);
        }
        if status != STATUS_SUCCESS && status != STATUS_BUFFER_OVERFLOW {
            return Err("cannot list directory".to_string());
        }
        // `Information` is the number of bytes actually filled; iterate only what
        // the kernel produced instead of trusting the buffer length.
        let filled = status_block.Information as usize;
        let mut offset = 0usize;
        loop {
            if page.children.len() >= child_budget || page.inspected >= scan_budget {
                page.truncated = true;
                return Ok(page);
            }
            if offset + std::mem::size_of::<FILE_ID_BOTH_DIR_INFORMATION>() > filled {
                return Err("cannot list directory".to_string());
            }
            // SAFETY: `offset` stays inside `filled`, and the record header fits
            // in the bytes the kernel reported.
            let record = unsafe { &*buffer.as_ptr().add(offset).cast::<FILE_ID_BOTH_DIR_INFORMATION>() };
            let name_units = record.FileNameLength as usize / 2;
            // SAFETY: the record's variable-length name follows the fixed header
            // and `FileNameLength` bounds it inside the filled region.
            let name_units_slice = unsafe { std::slice::from_raw_parts(record.FileName.as_ptr(), name_units) };
            let name = String::from_utf16_lossy(name_units_slice);
            page.inspected += 1;
            if !name.is_empty() && !name.starts_with('.') {
                let is_dir = record.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
                let is_symlink = record.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
                page.children.push(DirChild {
                    name,
                    is_dir,
                    is_file: !is_dir && !is_symlink,
                    is_symlink,
                    size: record.EndOfFile.max(0) as u64,
                    modified_at: filetime_millis(record.LastWriteTime),
                });
            }
            if record.NextEntryOffset == 0 {
                break;
            }
            offset += record.NextEntryOffset as usize;
        }
        if status == STATUS_BUFFER_OVERFLOW && filled == 0 {
            // A single record did not fit; grow once and retry the same batch.
            if buffer.len() >= 1024 * 1024 {
                return Err("cannot list directory".to_string());
            }
            buffer.resize(buffer.len() * 2, 0);
        }
    }
}

/// Converts a Windows FILETIME (100 ns ticks since 1601-01-01) to milliseconds
/// since the Unix epoch, matching the value Unix listings report. Timestamps
/// before 1970 yield `None`, like the Unix helper.
#[cfg(windows)]
fn filetime_millis(filetime: i64) -> Option<u64> {
    const EPOCH_DIFFERENCE_MS: i64 = 11_644_473_600_000;
    let millis = filetime / 10_000 - EPOCH_DIFFERENCE_MS;
    (millis >= 0).then_some(millis as u64)
}

/// Remaining platforms have no anchored enumeration; refusing is safer than
/// falling back to a path-based listing the grant does not cover.
#[cfg(not(any(unix, windows)))]
fn list_children(_handle: &File, _child_budget: usize, _scan_budget: usize) -> Result<ChildPage, String> {
    Err("directory listing is unavailable on this platform".to_string())
}

/// Validates the base64 length of one `folderWriteBinary` request against the
/// documented single-request ceiling, so the bridge and the backend reject the
/// same boundary instead of disagreeing by a factor of two.
pub(super) fn check_folder_binary_payload(base64_len: usize) -> Result<(), String> {
    if base64_len > MAX_FOLDER_BINARY_BASE64_BYTES {
        return Err("binary payload exceeds the folder write limit".to_string());
    }
    Ok(())
}

/// Recursively lists entries under a granted folder handle. Dot-entries are
/// skipped (same policy as drop expansion) and ordering is deterministic.
pub(super) fn folder_list(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    sub_path: Option<&str>,
    extensions: Option<&[String]>,
) -> Result<FolderListResult, String> {
    let (grant, read_only) = {
        let folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        let open = lookup(&folders, plugin_id, folder_handle_id)?;
        (check_root_unchanged(open)?, open.read_only)
    };
    // The sub path is validated lexically and then opened from the anchor, so a
    // link swapped in after validation cannot redirect the walk.
    let start_relative = match sub_path {
        Some(path) if !path.trim().is_empty() => {
            join_under_root(grant.path(), path)?;
            relative_components(path).join("/")
        }
        _ => String::new(),
    };
    if !start_relative.is_empty() {
        open_under_root(&grant, &start_relative, true).map_err(|_| "subpath is not a directory".to_string())?;
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    let mut scanned = 0usize;
    walk_dir(&grant, &start_relative, 0, &mut entries, &mut truncated, extensions, &mut scanned)?;
    // read-only has no effect on listing, but keep the contract explicit.
    let _ = read_only;
    Ok(FolderListResult { entries, truncated })
}

/// Depth-first walk; directory entries are emitted before their children so
/// the plugin can rebuild the tree from a flat list.
///
/// Every level is opened from the grant anchor and listed through that
/// descriptor, so the whole scan reads the granted directory object rather than
/// a path that may be swapped underneath it. Per-directory and total scan
/// counters keep both memory and time bounded on huge trees.
fn walk_dir(
    grant: &GrantRoot,
    relative: &str,
    depth: usize,
    out: &mut Vec<FolderEntry>,
    truncated: &mut bool,
    extensions: Option<&[String]>,
    scanned: &mut usize,
) -> Result<(), String> {
    if depth > MAX_FOLDER_DEPTH {
        *truncated = true;
        return Ok(());
    }
    let dir_handle = open_under_root(grant, relative, true)?;
    // Both budgets travel into the enumeration, so a huge directory stops being
    // read at the cap instead of being collected first and trimmed afterwards.
    let page = list_children(&dir_handle, MAX_DIR_CHILDREN, MAX_FOLDER_SCAN_ENTRIES.saturating_sub(*scanned))?;
    *scanned += page.inspected;
    if page.truncated {
        *truncated = true;
    }
    let mut children = page.children;
    children.sort_by(|left, right| left.name.cmp(&right.name));
    for child in children {
        if out.len() >= MAX_FOLDER_ENTRIES || *scanned >= MAX_FOLDER_SCAN_ENTRIES {
            *truncated = true;
            return Ok(());
        }
        // A symlink inside the grant is never returned or descended into, even
        // when it points at another directory inside the grant.
        if child.is_symlink {
            continue;
        }
        let child_relative =
            if relative.is_empty() { child.name.clone() } else { format!("{relative}/{}", child.name) };
        if child.is_dir {
            out.push(FolderEntry {
                name: child.name,
                relative_path: child_relative.clone(),
                kind: "directory".to_string(),
                size: None,
                modified_at: None,
            });
            walk_dir(grant, &child_relative, depth + 1, out, truncated, extensions, scanned)?;
        } else if child.is_file {
            if let Some(wanted) = extensions {
                // Case-insensitive extension match on the entry's own name.
                let ext =
                    Path::new(&child.name).extension().and_then(|value| value.to_str()).map(str::to_ascii_lowercase);
                let matched = ext.is_some_and(|ext| wanted.iter().any(|item| item.eq_ignore_ascii_case(&ext)));
                if !matched {
                    continue;
                }
            }
            out.push(FolderEntry {
                name: child.name,
                relative_path: child_relative,
                kind: "file".to_string(),
                size: Some(child.size),
                modified_at: child.modified_at,
            });
        }
        // Special files are skipped, matching drop expansion.
    }
    Ok(())
}

/// Opens a readable regular file inside the grant without following links and
/// returns it with its metadata, so callers can gate a large read before
/// loading any bytes **and then read from the same descriptor**. Sizing and
/// reading through one handle is what makes the gate meaningful: a swap between
/// the two can no longer substitute a much larger file for the checked one.
pub(super) fn open_read_entry(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
) -> Result<(File, std::fs::Metadata, FolderLease), String> {
    let grant = {
        let folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        let open = lookup(&folders, plugin_id, folder_handle_id)?;
        check_root_unchanged(open)?
    };
    // Lexical validation runs first: absolute paths and `..` are rejected
    // before any descriptor is requested.
    join_under_root(grant.path(), relative_path)?;
    let file = open_under_root(&grant, relative_path, false)?;
    let meta = file.metadata().map_err(|_| "cannot stat file".to_string())?;
    if !meta.is_file() {
        return Err("path is not a file".to_string());
    }
    Ok((file, meta, grant.lease.clone()))
}

/// Reads a whole text entry from the descriptor that was just sized. The read is
/// capped at that size plus one byte, so a file that grows after the check can
/// never load more than the size the user approved.
pub(super) fn read_entry_text(file: File, size: u64) -> Result<String, String> {
    let mut text = String::new();
    file.take(size.saturating_add(1)).read_to_string(&mut text).map_err(|_| "cannot read file".to_string())?;
    if text.len() as u64 > size {
        return Err("file changed while it was being read".to_string());
    }
    Ok(text)
}

/// Binary counterpart of [`read_entry_text`] with the same size cap.
pub(super) fn read_entry_binary(file: File, size: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.take(size.saturating_add(1)).read_to_end(&mut bytes).map_err(|_| "cannot read file".to_string())?;
    if bytes.len() as u64 > size {
        return Err("file changed while it was being read".to_string());
    }
    Ok(bytes)
}

/// Absolute path of the entry a descriptor refers to.
///
/// Callers that must hand the file to another process (the OS default handler)
/// use this instead of the path the entry had when it was requested: the name
/// comes from the object that was opened and verified, so a replacement between
/// the check and the hand-off cannot point the second open somewhere else.
pub(super) fn descriptor_path(file: &File) -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let path = std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
            .map_err(|_| "cannot locate the opened entry".to_string())?;
        if path.as_os_str().to_string_lossy().ends_with(" (deleted)") {
            return Err("the opened entry was removed".to_string());
        }
        Ok(path)
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::io::AsRawFd;
        let mut buffer = [0i8; 4096];
        // SAFETY: F_GETPATH writes a NUL-terminated path into the caller's buffer
        // and the descriptor stays valid for the duration of the call.
        let written = unsafe { ::libc::fcntl(file.as_raw_fd(), ::libc::F_GETPATH, buffer.as_mut_ptr()) };
        if written < 0 {
            return Err("cannot locate the opened entry".to_string());
        }
        let bytes: Vec<u8> = buffer.iter().take_while(|byte| **byte != 0).map(|byte| *byte as u8).collect();
        Ok(PathBuf::from(String::from_utf8_lossy(&bytes).into_owned()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
        };
        let mut buffer = vec![0u16; 512];
        loop {
            // SAFETY: the handle belongs to `file` and the buffer is writable for
            // the length that is passed with it.
            let written = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle() as _,
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            };
            if written == 0 {
                return Err("cannot locate the opened entry".to_string());
            }
            if (written as usize) < buffer.len() {
                let path = String::from_utf16_lossy(&buffer[..written as usize]);
                // `\\?\C:\...` and `\\?\UNC\server\share` are the verbatim forms
                // the OS handler does not accept.
                let stripped = path.strip_prefix(r"\\?\UNC\").map(|rest| format!(r"\\{rest}"));
                return Ok(PathBuf::from(
                    stripped.unwrap_or_else(|| path.strip_prefix(r"\\?\").unwrap_or(&path).to_string()),
                ));
            }
            // The path grew between the two calls: retry with the reported size.
            buffer.resize(written as usize + 1, 0);
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = file;
        Err("cannot locate the opened entry".to_string())
    }
}

/// Parent directory anchored for the whole write operation.
///
/// `handle` is a descriptor reached from the grant anchor (`openat`/`mkdirat`
/// on Unix, `NtCreateFile` with `RootDirectory` on Windows), so the staging
/// file, the replace and the directory fsync all stay inside the directory that
/// was actually validated: a parent swapped for a link afterwards can no longer
/// redirect the write.
pub(super) struct WriteDir {
    handle: File,
    /// Resolved parent path, used for log messages only — never for I/O.
    parent: PathBuf,
    name: String,
    // Keeps the folder activity lease alive for the entire write, including
    // staged chunk commit and cleanup.
    #[allow(dead_code)]
    lease: FolderLease,
}

impl WriteDir {
    /// Identity of the anchored parent, compared across the chunks of one staged
    /// upload so a path that now resolves to a different directory aborts it.
    fn identity(&self) -> Result<DirIdentity, String> {
        identity_of(&self.handle)
    }
}

/// Shared write path: validates the grant, then opens the parent directory
/// without following links at any component.
fn prepare_write_dir(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    create: bool,
) -> Result<WriteDir, String> {
    let (grant, read_only) = {
        let folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        let open = lookup(&folders, plugin_id, folder_handle_id)?;
        (check_root_unchanged(open)?, open.read_only)
    };
    if read_only {
        return Err("folder handle is read-only".to_string());
    }
    open_write_parent(&grant, relative_path, create)
}

/// Opens the parent of `relative` for writing. The returned descriptor, not the
/// path string, is what the write uses from here on.
fn open_write_parent(grant: &GrantRoot, relative: &str, create: bool) -> Result<WriteDir, String> {
    // Reject absolute paths and `..` before any descriptor is requested.
    join_under_root(grant.path(), relative)?;
    #[cfg(unix)]
    {
        open_write_parent_unix(grant, relative, create)
    }
    #[cfg(windows)]
    {
        open_write_parent_windows(grant, relative, create)
    }
    #[cfg(not(any(unix, windows)))]
    {
        open_write_parent_portable(grant, relative, create)
    }
}

/// Unix: walks the components with `openat(O_NOFOLLOW)` from the grant anchor and
/// creates missing parents with `mkdirat`, so no validated component can be
/// swapped for a link before it is used.
#[cfg(unix)]
fn open_write_parent_unix(grant: &GrantRoot, relative: &str, create: bool) -> Result<WriteDir, String> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let parts = relative_components(relative);
    let name = parts.last().ok_or_else(|| "path is not a file".to_string())?;
    let mut current = grant.handle().try_clone().map_err(|_| "granted folder is no longer accessible".to_string())?;
    for part in &parts[..parts.len() - 1] {
        let component = std::ffi::CString::new(part.as_str()).map_err(|_| "invalid path component".to_string())?;
        let flags = ::libc::O_RDONLY | ::libc::O_DIRECTORY | ::libc::O_NOFOLLOW | ::libc::O_CLOEXEC;
        // SAFETY: `current` owns a live descriptor and `component` is
        // NUL-terminated, so openat only reads them and returns a new one.
        let mut fd = unsafe { ::libc::openat(current.as_raw_fd(), component.as_ptr(), flags) };
        if fd < 0 && create && std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound {
            // SAFETY: same live descriptor and NUL-terminated name; mkdirat only
            // creates the directory entry, it never follows a link.
            let created = unsafe { ::libc::mkdirat(current.as_raw_fd(), component.as_ptr(), 0o777) };
            if created == 0 || std::io::Error::last_os_error().kind() == std::io::ErrorKind::AlreadyExists {
                // SAFETY: as above; reopen the component we just created.
                fd = unsafe { ::libc::openat(current.as_raw_fd(), component.as_ptr(), flags) };
            }
        }
        if fd < 0 {
            log::warn!("plugin folder: refusing to cross a link while preparing a write");
            return Err("path crosses a symbolic link inside the grant".to_string());
        }
        // SAFETY: `fd` was just returned by openat and is owned by this scope.
        current = unsafe { File::from_raw_fd(fd) };
    }
    // Inspect the leaf without following it: a link in the final position could
    // redirect the replace outside the grant.
    let leaf = std::ffi::CString::new(name.as_str()).map_err(|_| "invalid path component".to_string())?;
    let mut status: ::libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `status` is a plain out-parameter and the other two are live.
    let inspected =
        unsafe { ::libc::fstatat(current.as_raw_fd(), leaf.as_ptr(), &mut status, ::libc::AT_SYMLINK_NOFOLLOW) };
    if inspected == 0 {
        let kind = status.st_mode & ::libc::S_IFMT;
        if kind == ::libc::S_IFLNK {
            log::warn!("plugin folder: refusing to write through a leaf link");
            return Err("path crosses a symbolic link inside the grant".to_string());
        }
        if kind == ::libc::S_IFDIR {
            return Err("path points to a directory".to_string());
        }
    } else if !create {
        return Err("target file does not exist".to_string());
    }
    let target = join_under_root(grant.path(), relative)?;
    let parent = target.parent().map(Path::to_path_buf).unwrap_or_else(|| grant.path().to_path_buf());
    Ok(WriteDir { handle: current, parent, name: name.to_string(), lease: grant.lease.clone() })
}

/// Windows: walks the components with `NtCreateFile` relative to the anchored
/// parent and creates missing directories with `FILE_OPEN_IF`, so no component
/// is ever resolved through a path.
#[cfg(windows)]
fn open_write_parent_windows(grant: &GrantRoot, relative: &str, create: bool) -> Result<WriteDir, String> {
    use windows_sys::Wdk::Storage::FileSystem::{
        FILE_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
    };

    let parts = relative_components(relative);
    let name = parts.last().ok_or_else(|| "path is not a file".to_string())?;
    let mut current = grant.handle().try_clone().map_err(|_| "granted folder is no longer accessible".to_string())?;
    // Missing parents may only be created when the write allows it.
    let disposition = if create { FILE_OPEN_IF } else { FILE_OPEN };
    for part in &parts[..parts.len() - 1] {
        let options = FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;
        let next = nt_open_child(&current, part, FILE_TRAVERSE_SYNC, disposition, options, FILE_ATTRIBUTE_NORMAL)
            .map_err(|_| "path crosses a symbolic link inside the grant".to_string())?;
        if is_reparse_point(&next) {
            log::warn!("plugin folder: refusing to cross a reparse point while preparing a write");
            return Err("path crosses a symbolic link inside the grant".to_string());
        }
        current = next;
    }
    // Inspect the leaf without following it and without opening its data.
    let leaf_options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;
    match nt_open_child(&current, name, FILE_READ_ATTRIBUTES_SYNC, FILE_OPEN, leaf_options, FILE_ATTRIBUTE_NORMAL) {
        Ok(leaf) => {
            if is_reparse_point(&leaf) {
                log::warn!("plugin folder: refusing to write through a leaf link");
                return Err("path crosses a symbolic link inside the grant".to_string());
            }
            if is_directory(&leaf) {
                return Err("path points to a directory".to_string());
            }
        }
        Err(_) if create => {}
        Err(_) => return Err("target file does not exist".to_string()),
    }
    let target = join_under_root(grant.path(), relative)?;
    let parent = target.parent().map(Path::to_path_buf).unwrap_or_else(|| grant.path().to_path_buf());
    Ok(WriteDir { handle: current, parent, name: name.to_string(), lease: grant.lease.clone() })
}

/// Other platforms: the target is resolved with the no-follow walk, and the
/// parent descriptor identity is compared against the resolved path so a swap
/// during preparation is refused.
#[cfg(not(any(unix, windows)))]
fn open_write_parent_portable(grant: &GrantRoot, relative: &str, create: bool) -> Result<WriteDir, String> {
    let root = grant.path();
    let target = resolve_relative(root, relative)?;
    if target.is_dir() {
        return Err("path points to a directory".to_string());
    }
    if !create && !target.exists() {
        return Err("target file does not exist".to_string());
    }
    let parent = target.parent().ok_or_else(|| "relative path resolves outside grant".to_string())?.to_path_buf();
    // Parents were only inspected, not created. Create them one level at a time
    // so a link cannot appear between the walk and the directory creation.
    create_dirs_verified(root, &parent)?;
    let handle = open_for_identity(&parent).map_err(|_| "cannot open parent directory".to_string())?;
    let opened = identity_of(&handle)?;
    if dir_identity(&parent).map_err(|_| "cannot inspect parent directory".to_string())? != opened {
        log::warn!("plugin folder: parent directory changed while preparing a write");
        return Err("parent directory was replaced".to_string());
    }
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_string)
        .ok_or_else(|| "invalid file name".to_string())?;
    Ok(WriteDir { handle, parent, name, lease: grant.lease.clone() })
}

/// Creates an exclusive staging entry inside the anchored directory. The random
/// name cannot collide with a concurrent writer, and the entry is never opened
/// through an existing link.
fn create_staging_file(directory: &WriteDir, prefix: &str) -> Result<(File, String), String> {
    let name = format!("{prefix}{}", Uuid::new_v4());
    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd};

        let temp = std::ffi::CString::new(name.clone()).map_err(|_| "invalid temp name".to_string())?;
        let flags = ::libc::O_WRONLY | ::libc::O_CREAT | ::libc::O_EXCL | ::libc::O_NOFOLLOW | ::libc::O_CLOEXEC;
        // SAFETY: `directory.handle` is a live descriptor and `temp` is
        // NUL-terminated, so openat only reads them.
        let fd = unsafe { ::libc::openat(directory.handle.as_raw_fd(), temp.as_ptr(), flags, 0o600) };
        if fd < 0 {
            return Err("cannot create temp file".to_string());
        }
        // SAFETY: `fd` was just returned by openat and is owned by this scope.
        Ok((unsafe { File::from_raw_fd(fd) }, name))
    }
    #[cfg(windows)]
    {
        use windows_sys::Wdk::Storage::FileSystem::{
            FILE_CREATE, FILE_NON_DIRECTORY_FILE, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
        };

        let options = FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;
        let file =
            nt_open_child(&directory.handle, &name, FILE_WRITE_SYNC, FILE_CREATE, options, FILE_ATTRIBUTE_NORMAL)
                .map_err(|_| "cannot create temp file".to_string())?;
        Ok((file, name))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.parent.join(&name))
            .map_err(|_| "cannot create temp file".to_string())?;
        Ok((file, name))
    }
}

/// Replaces the destination with the staged entry, then makes the replace
/// durable. Both names resolve inside the anchored parent, so the replace can
/// never be redirected to another directory.
fn commit_staged(directory: &WriteDir, temp: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;

        let dir_fd = directory.handle.as_raw_fd();
        let temp_name = std::ffi::CString::new(temp).map_err(|_| "invalid temp name".to_string())?;
        let target = std::ffi::CString::new(directory.name.clone()).map_err(|_| "invalid file name".to_string())?;
        // SAFETY: both names are NUL-terminated and `dir_fd` is live; renameat
        // replaces the target entry itself and never follows a link.
        let replaced = unsafe { ::libc::renameat(dir_fd, temp_name.as_ptr(), dir_fd, target.as_ptr()) };
        if replaced != 0 {
            log::warn!("plugin folder: cannot replace an entry under {}", directory.parent.display());
            return Err("cannot replace file".to_string());
        }
        // SAFETY: `dir_fd` is live; the directory fsync makes the rename durable.
        unsafe { ::libc::fsync(dir_fd) };
        Ok(())
    }
    #[cfg(windows)]
    {
        rename_child_at(&directory.handle, temp, &directory.name)
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::rename(directory.parent.join(temp), directory.parent.join(&directory.name))
            .map_err(|_| "cannot replace file".to_string())
    }
}

/// Removes a staging entry that will never be committed.
fn remove_staged(directory: &WriteDir, temp: &str) {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;

        let Ok(temp_name) = std::ffi::CString::new(temp) else {
            return;
        };
        // SAFETY: `dir_fd` is live and the name is NUL-terminated; unlinking a
        // missing staging entry is a harmless failure.
        unsafe { ::libc::unlinkat(directory.handle.as_raw_fd(), temp_name.as_ptr(), 0) };
    }
    #[cfg(not(unix))]
    {
        let _ = std::fs::remove_file(directory.parent.join(temp));
    }
}

/// Atomic whole-file write: stage the bytes next to the target, fsync them and
/// replace the destination. A failure at any point leaves the previous contents
/// intact and removes the staging entry.
fn write_atomic_in_dir(directory: &WriteDir, bytes: &[u8]) -> Result<(), String> {
    let (mut file, temp) = create_staging_file(directory, ".dbx-tmp-")?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        remove_staged(directory, &temp);
        return Err(format!("cannot write temp file: {error}"));
    }
    drop(file);
    if let Err(error) = commit_staged(directory, &temp) {
        remove_staged(directory, &temp);
        return Err(error);
    }
    Ok(())
}

/// One in-flight chunked upload.
///
/// The staging descriptor and the anchored parent are captured when the first
/// chunk arrives, so every later chunk lands in the same directory object and
/// the destination is only replaced once `finish` proves the upload completed.
pub(crate) struct ChunkUpload {
    plugin_id: String,
    folder_handle_id: String,
    directory: WriteDir,
    /// Parent identity at the first chunk; a path that now resolves elsewhere
    /// aborts the upload instead of mixing two directories.
    parent_identity: DirIdentity,
    temp_name: String,
    file: File,
    written: u64,
    updated_at: Instant,
}

impl ChunkUpload {
    /// Flushes the staged bytes and replaces the destination with them. This is
    /// the only place a chunked write touches the previous file.
    fn complete(self) -> Result<(), String> {
        if let Err(error) = self.file.sync_all() {
            // Bytes that cannot be flushed are not a valid export: drop the
            // staging entry so a half-flushed file is never left behind for a
            // later attempt to commit.
            self.discard();
            return Err(format!("cannot flush staged file: {error}"));
        }
        let committed = commit_staged(&self.directory, &self.temp_name);
        if committed.is_err() {
            self.discard();
        }
        committed
    }

    /// Drops the staging entry; a no-op once it has been renamed into place.
    fn discard(self) {
        drop(self.file);
        remove_staged(&self.directory, &self.temp_name);
    }
}

/// Key of one staged upload: the plugin and grant scope it, the relative path
/// names the destination.
fn chunk_key(plugin_id: &str, folder_handle_id: &str, relative_path: &str) -> String {
    // The filesystem helpers already treat redundant separators and `.` as
    // equivalent. Use the same normalized components for the in-flight key so
    // two spellings of one destination cannot own separate staging files.
    let normalized_path = relative_components(relative_path).join("/");
    format!("{plugin_id}\u{0}{folder_handle_id}\u{0}{normalized_path}")
}

/// Drops uploads that outlived [`CHUNK_UPLOAD_TTL`]:
/// a plugin that vanished mid-export must not pin staging files forever.
fn discard_stale_chunks(uploads: &mut HashMap<String, ChunkUpload>) {
    let now = Instant::now();
    let stale: Vec<String> = uploads
        .iter()
        .filter(|(_, upload)| now.duration_since(upload.updated_at) > CHUNK_UPLOAD_TTL)
        .map(|(key, _)| key.clone())
        .collect();
    for key in stale {
        if let Some(upload) = uploads.remove(&key) {
            log::warn!("plugin folder: discarding an abandoned chunked write");
            upload.discard();
        }
    }
}

/// Drops staged uploads selected by `predicate` (grant closed, session swept,
/// plugin stopped). Staging entries are removed with them.
fn discard_chunk_uploads(state: &PluginFileState, predicate: impl Fn(&ChunkUpload) -> bool) {
    let mut uploads = state.folder_chunks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let keys: Vec<String> =
        uploads.iter().filter(|(_, upload)| predicate(upload)).map(|(key, _)| key.clone()).collect();
    for key in keys {
        if let Some(upload) = uploads.remove(&key) {
            upload.discard();
        }
    }
}

/// Writes UTF-8 text inside a granted folder via atomic replace.
pub(super) fn folder_write_text(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    content: &str,
    create: bool,
) -> Result<(), String> {
    let directory = prepare_write_dir(state, plugin_id, folder_handle_id, relative_path, create)?;
    write_atomic_in_dir(&directory, content.as_bytes())
}

/// Saves editor text through the granted directory handle and reports the
/// resulting external-file version. The destination is always replaced by the
/// descriptor-anchored atomic writer, so a path swap cannot redirect the save.
pub(super) fn folder_write_editor_entry(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    content: &str,
    encoding: &str,
    expected_content_hash: Option<&str>,
    expected_missing: bool,
) -> Result<external_sql::ExternalSqlFileWriteResult, String> {
    let directory = prepare_write_dir(state, plugin_id, folder_handle_id, relative_path, true)?;
    let current = match open_read_entry(state, plugin_id, folder_handle_id, relative_path) {
        Ok((file, metadata, lease)) => {
            let _lease = lease;
            if encoding == "auto" {
                let bytes = read_entry_binary(file, metadata.len())?;
                let (_, version, detected_encoding) =
                    external_sql::verified_bytes_snapshot(&metadata, &bytes, Some("auto"))?;
                Some((version, detected_encoding))
            } else {
                let hash =
                    external_sql::content_hash_reader(file.take(metadata.len().saturating_add(1)), metadata.len())?;
                let version = external_sql::external_sql_file_version_with_hash(&metadata, hash);
                Some((version, encoding.to_string()))
            }
        }
        Err(_) => None,
    };
    if expected_missing {
        if let Some((version, _)) = current.as_ref() {
            return Ok(external_sql::ExternalSqlFileWriteResult::Conflict { current_version: version.clone() });
        }
    }
    if let Some(expected) = expected_content_hash {
        match current.as_ref() {
            Some((version, _)) if version.content_hash != expected => {
                return Ok(external_sql::ExternalSqlFileWriteResult::Conflict { current_version: version.clone() });
            }
            None => return Ok(external_sql::ExternalSqlFileWriteResult::Missing),
            _ => {}
        }
    }
    let effective_encoding = if encoding == "auto" {
        current.as_ref().map(|(_, detected)| detected.as_str()).unwrap_or("utf8")
    } else {
        encoding
    };
    let bytes = encode_sql_file_text(content, &effective_encoding)?;
    let written_hash = external_sql::content_hash(&bytes);
    write_atomic_in_dir(&directory, &bytes)?;

    let (_file, metadata, lease) = open_read_entry(state, plugin_id, folder_handle_id, relative_path)?;
    let _lease = lease;
    let version = external_sql::external_sql_file_version_with_hash(&metadata, written_hash);
    Ok(external_sql::ExternalSqlFileWriteResult::Written { version })
}

/// Inspects an editor entry through the granted directory handle without
/// resolving the renderer-provided absolute path. Entries that can no longer
/// be opened are reported as missing so callers never fall back to a path read.
pub(super) fn folder_inspect_editor_entry(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
) -> Result<external_sql::ExternalSqlFileStatus, String> {
    match open_read_entry(state, plugin_id, folder_handle_id, relative_path) {
        Ok((_file, metadata, lease)) => {
            drop(lease);
            Ok(external_sql::ExternalSqlFileStatus::Present {
                size_bytes: metadata.len(),
                modified_ns: external_sql::modified_ns(&metadata),
            })
        }
        Err(_) => Ok(external_sql::ExternalSqlFileStatus::Missing),
    }
}

/// Writes raw bytes inside a granted folder via atomic replace (PNG / XLSX
/// exports).
pub(super) fn folder_write_bytes(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    bytes: &[u8],
    create: bool,
) -> Result<(), String> {
    let directory = prepare_write_dir(state, plugin_id, folder_handle_id, relative_path, create)?;
    write_atomic_in_dir(&directory, bytes)
}

/// Stages one chunk of a large binary export.
///
/// Large exports (PNG/XLSX) do not fit in a single bridge request, so the plugin
/// uploads them in chunks. Chunks accumulate in a staging entry next to the
/// destination and the destination is replaced only by the chunk that sets
/// `finish`, so an aborted export — a failed chunk, a closed workbench — leaves
/// the previous file untouched instead of truncating it.
pub(super) fn folder_write_bytes_chunk(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    bytes: &[u8],
    create: bool,
    offset: u64,
    finish: bool,
) -> Result<(), String> {
    // A later chunk must not require the destination to exist yet: it stays
    // absent until `finish`. Only the first chunk honours `create`.
    let create_target = if offset == 0 { create } else { true };
    let directory = prepare_write_dir(state, plugin_id, folder_handle_id, relative_path, create_target)?;
    let key = chunk_key(plugin_id, folder_handle_id, relative_path);
    let mut uploads = state.folder_chunks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    discard_stale_chunks(&mut uploads);
    // Identity of the directory this path resolves to *now*; every chunk must
    // agree with the one captured when the upload started.
    let current_identity = directory.identity()?;
    if offset == 0 {
        // Only one export may own a destination at a time. Chunks carry no
        // upload id and are routed by (plugin, grant, path) alone, so replacing
        // the staging file here would let a second export take over A's upload:
        // when both first chunks have the same length, A's next chunk passes the
        // offset check and the destination is committed as a mix of both. A
        // second start is therefore refused until the first upload finishes,
        // fails, or its handle is closed.
        if uploads.contains_key(&key) {
            return Err("another chunked write to this path is still in progress".to_string());
        }
        if uploads.len() >= MAX_CHUNK_UPLOADS {
            return Err("too many pending folder writes".to_string());
        }
        let (file, temp_name) = create_staging_file(&directory, CHUNK_TEMP_PREFIX)?;
        uploads.insert(
            key.clone(),
            ChunkUpload {
                plugin_id: plugin_id.to_string(),
                folder_handle_id: folder_handle_id.to_string(),
                directory,
                parent_identity: current_identity,
                temp_name,
                file,
                written: 0,
                updated_at: Instant::now(),
            },
        );
    }
    let upload = uploads.get_mut(&key).ok_or_else(|| "chunked write must start at offset 0".to_string())?;
    if upload.parent_identity != current_identity {
        log::warn!("plugin folder: parent directory changed during a chunked write");
        if let Some(upload) = uploads.remove(&key) {
            upload.discard();
        }
        return Err("parent directory was replaced".to_string());
    }
    if offset != upload.written {
        return Err(format!("chunked write offset mismatch: expected {}", upload.written));
    }
    if let Err(error) = upload.file.write_all(bytes) {
        // A partially written chunk would corrupt every chunk after it, so the
        // upload is dropped and the destination is left untouched.
        if let Some(upload) = uploads.remove(&key) {
            upload.discard();
        }
        return Err(format!("cannot write staged file: {error}"));
    }
    upload.written += bytes.len() as u64;
    upload.updated_at = Instant::now();
    if !finish {
        return Ok(());
    }
    let upload = uploads.remove(&key).ok_or_else(|| "chunked write state disappeared".to_string())?;
    drop(uploads);
    upload.complete()
}

/// Releases one folder handle owned by `plugin_id`, dropping any staged upload
/// it still had in flight.
pub(super) fn close_folder(state: &PluginFileState, plugin_id: &str, folder_handle_id: &str) -> Result<(), String> {
    let activity = {
        let mut folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        lookup(&folders, plugin_id, folder_handle_id)?;
        folders
            .remove(folder_handle_id)
            .map(|open| open.activity)
            .ok_or_else(|| "unknown plugin folder handle".to_string())?
    };
    discard_chunk_uploads(state, |upload| upload.folder_handle_id == folder_handle_id);
    activity.close();
    Ok(())
}

/// Releases every folder handle created by one workbench session. A plugin can
/// have several workbenches open at once; closing one must not revoke grants
/// its siblings are still using.
pub(crate) fn close_session_folders(state: &PluginFileState, plugin_id: &str, session_id: &str) -> usize {
    let mut closed_ids: Vec<String> = Vec::new();
    let mut activities: Vec<Arc<FolderActivity>> = Vec::new();
    let closed = {
        let mut folders = state.folders.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = folders.len();
        folders.retain(|id, entry| {
            let drop_entry = entry.plugin_id == plugin_id && entry.session_id == session_id;
            if drop_entry {
                closed_ids.push(id.clone());
                activities.push(Arc::clone(&entry.activity));
            }
            !drop_entry
        });
        before - folders.len()
    };
    discard_chunk_uploads(state, |upload| closed_ids.contains(&upload.folder_handle_id));
    for activity in activities {
        activity.close();
    }
    if closed > 0 {
        log::info!("plugin folder session sweep reclaimed {closed} entries for plugin \"{plugin_id}\"");
    }
    closed
}

/// Sweeps every folder handle owned by one plugin (called on uninstall).
pub(crate) fn close_all_plugin_folders(state: &PluginFileState, plugin_id: &str) -> usize {
    let mut activities: Vec<Arc<FolderActivity>> = Vec::new();
    let closed = {
        let mut folders = state.folders.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let before = folders.len();
        folders.retain(|_, entry| {
            if entry.plugin_id == plugin_id {
                activities.push(Arc::clone(&entry.activity));
                false
            } else {
                true
            }
        });
        before - folders.len()
    };
    discard_chunk_uploads(state, |upload| upload.plugin_id == plugin_id);
    for activity in activities {
        activity.close();
    }
    if closed > 0 {
        log::info!("plugin folder sweep reclaimed {closed} entries for plugin \"{plugin_id}\"");
    }
    closed
}

/// Revokes the persisted folder grants of an uninstalled plugin.
///
/// `recent-folders.json` is what `openFolderRef` reopens without a dialog, so
/// leaving it behind would let a reinstalled plugin with the same id regain
/// access to the user's folders without asking again. Only that grant file is
/// removed: unrelated plugin data (storage, settings) is preserved.
pub(crate) fn forget_recent_folders(state: &PluginFileState, data_dir: &Path) {
    let _gate = lock_grant_store(state);
    let path = recent_folders_path(data_dir);
    match std::fs::remove_file(&path) {
        Ok(()) => log::info!("plugin folder: revoked persisted grants for an uninstalled plugin"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            // The file cannot be unlinked (locked or read-only directory): clear
            // its contents instead, so a reinstall still has nothing to reopen.
            // If even that write fails, the install token keeps the leftover
            // records unusable because the container carrying it is gone.
            log::warn!("plugin folder: cannot remove persisted grants ({error}); clearing them instead");
            if let Err(error) = write_recent_folders(data_dir, &[]) {
                log::warn!("plugin folder: cannot clear persisted grants: {error}");
            }
        }
    }
}

// ──────────────────────────────────────────────────────────────────────────────
// Windows relative-path primitives. `NtCreateFile` with
// `OBJECT_ATTRIBUTES.RootDirectory` resolves a name inside an already-open
// directory handle — the Win32 equivalent of `openat`. The lookup therefore
// cannot be redirected by swapping the parent path, and the final component is
// opened with `FILE_OPEN_REPARSE_POINT` so links are inspected, never followed.
// ──────────────────────────────────────────────────────────────────────────────

#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_LIST_DIRECTORY,
    FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
    FILE_WRITE_DATA, SYNCHRONIZE,
};

/// Access for opening a file whose bytes will be read.
#[cfg(windows)]
const FILE_READ_SYNC: u32 = FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
/// Access for walking into a directory: list and traverse only.
#[cfg(windows)]
const FILE_TRAVERSE_SYNC: u32 = FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
/// Access for inspecting an entry: attributes and nothing else.
#[cfg(windows)]
const FILE_READ_ATTRIBUTES_SYNC: u32 = FILE_READ_ATTRIBUTES | SYNCHRONIZE;
/// Access for staging a file: write plus delete, so the same handle can rename
/// the entry into place or remove it.
#[cfg(windows)]
const FILE_WRITE_SYNC: u32 = FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE | DELETE;

/// Opens `name` relative to `parent` with `NtCreateFile`.
///
/// `disposition` decides whether a missing entry is created, `options` carries
/// the directory / reparse-point behaviour. Every argument is resolved by the
/// object manager inside `parent`, so the operation is anchored on the directory
/// descriptor rather than on a path.
#[cfg(windows)]
fn nt_open_child(
    parent: &File,
    name: &str,
    access: u32,
    disposition: u32,
    options: u32,
    attributes: u32,
) -> Result<File, String> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
    use windows_sys::Wdk::Storage::FileSystem::NtCreateFile;
    use windows_sys::Win32::Foundation::{HANDLE, UNICODE_STRING};
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    // OBJ_CASE_INSENSITIVE keeps lookups consistent with Win32 path semantics.
    const OBJ_CASE_INSENSITIVE: u32 = 0x40;

    let wide: Vec<u16> = name.encode_utf16().collect();
    if wide.is_empty() || wide.len() > (u16::MAX as usize) / 2 {
        return Err("invalid path component".to_string());
    }
    let mut object_name = UNICODE_STRING {
        Length: (wide.len() * 2) as u16,
        MaximumLength: (wide.len() * 2) as u16,
        Buffer: wide.as_ptr() as *mut u16,
    };
    let mut object_attributes = OBJECT_ATTRIBUTES {
        Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle() as HANDLE,
        ObjectName: &mut object_name,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: std::ptr::null(),
        SecurityQualityOfService: std::ptr::null(),
    };
    let mut status_block: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let mut handle: HANDLE = std::ptr::null_mut();
    // SAFETY: every pointer refers to a live local for the duration of the call,
    // and `RootDirectory` is a live directory handle, so the name is resolved
    // inside that directory instead of through a path.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access,
            &mut object_attributes,
            &mut status_block,
            std::ptr::null(),
            attributes,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            disposition,
            options,
            std::ptr::null(),
            0,
        )
    };
    // NTSTATUS values below zero are failures.
    if status < 0 {
        log::warn!("plugin folder: cannot open an entry inside the grant (ntstatus {status:#010x})");
        return Err("cannot open grant entry".to_string());
    }
    // SAFETY: a successful NtCreateFile returns an owned handle.
    Ok(unsafe { File::from_raw_handle(handle as _) })
}

/// Reads the Win32 attributes of an open handle.
#[cfg(windows)]
fn file_attributes(file: &File) -> Option<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `file` owns a live handle and `info` is a writable out-parameter.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
        return None;
    }
    Some(info.dwFileAttributes)
}

/// True when the handle refers to a reparse point (a symlink or junction).
#[cfg(windows)]
fn is_reparse_point(file: &File) -> bool {
    file_attributes(file).is_some_and(|attributes| attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

/// True when the handle refers to a directory.
#[cfg(windows)]
fn is_directory(file: &File) -> bool {
    file_attributes(file).is_some_and(|attributes| attributes & FILE_ATTRIBUTE_DIRECTORY != 0)
}

/// Replaces `to` inside the anchored directory with the staged entry `from`.
///
/// `FILE_RENAME_INFO.RootDirectory` makes the destination name relative to a
/// directory handle, so the replace cannot be redirected by swapping the parent
/// path between validation and the rename.
#[cfg(windows)]
fn rename_child_at(directory: &File, from: &str, to: &str) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Wdk::Storage::FileSystem::{
        FileRenameInformation, NtSetInformationFile, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT,
        FILE_SYNCHRONOUS_IO_NONALERT,
    };
    use windows_sys::Win32::Storage::FileSystem::{FILE_RENAME_INFO, FILE_RENAME_INFO_0};
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    // FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS: replace the
    // destination even when a reader still holds it open.
    const REPLACE: u32 = 0x1;
    const POSIX: u32 = 0x2;

    let source = nt_open_child(
        directory,
        from,
        FILE_READ_ATTRIBUTES_SYNC | DELETE,
        FILE_OPEN,
        FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
        FILE_ATTRIBUTE_NORMAL,
    )
    .map_err(|_| "cannot replace file".to_string())?;
    let wide: Vec<u16> = to.encode_utf16().collect();
    let name_bytes = wide.len() * 2;
    // `FileName` is declared as a one-element array, so the header is copied up
    // to that field and the real name follows it in the same buffer.
    let name_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let mut buffer = vec![0u8; name_offset + name_bytes];
    // SAFETY: the destination buffer holds the header plus the name.
    unsafe {
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, buffer.as_mut_ptr().add(name_offset), name_bytes);
    }
    // `NtSetInformationFile` is called directly instead of going through
    // `SetFileInformationByHandle`: the Win32 wrapper rejects a destination that
    // is relative to `RootDirectory` with ERROR_INVALID_PARAMETER, which made
    // every save fail on Windows. The NT call performs the anchored rename.
    let mut last_status = 0;
    for flags in [REPLACE | POSIX, REPLACE] {
        let header = FILE_RENAME_INFO {
            Anonymous: FILE_RENAME_INFO_0 { Flags: flags },
            RootDirectory: directory.as_raw_handle() as _,
            FileNameLength: name_bytes as u32,
            FileName: [0u16; 1],
        };
        // SAFETY: `header` is exactly `name_offset` bytes up to `FileName`.
        unsafe {
            std::ptr::copy_nonoverlapping(
                &header as *const FILE_RENAME_INFO as *const u8,
                buffer.as_mut_ptr(),
                name_offset,
            );
        }
        let mut status_block: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        // SAFETY: `source` owns a live handle with DELETE access, the buffer is
        // valid for its length, and the class expects a FILE_RENAME_INFORMATION
        // layout.
        let status = unsafe {
            NtSetInformationFile(
                source.as_raw_handle() as _,
                &mut status_block,
                buffer.as_ptr() as *const _,
                buffer.len() as u32,
                FileRenameInformation,
            )
        };
        if status >= 0 {
            return Ok(());
        }
        last_status = status;
        // Some filesystems reject POSIX semantics; the plain replace below still
        // covers the common case, and both codes are logged for diagnosis.
        log::warn!("plugin folder: cannot replace an entry (flags {flags:#x}, ntstatus {status:#010x})");
    }
    Err(format!("cannot replace file ({last_status:#010x})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "io.dbx.test";
    const OTHER: &str = "io.dbx.other";
    /// Default workbench session for tests that do not exercise teardown.
    const SESSION: &str = "session-a";

    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("dbx-plugin-folder-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    /// Reads a whole entry the way the command layer does — one descriptor is
    /// sized and then read — so the tests exercise the same production path.
    fn folder_read_text(
        state: &PluginFileState,
        plugin_id: &str,
        folder_handle_id: &str,
        relative_path: &str,
    ) -> Result<String, String> {
        let (file, meta, _lease) = open_read_entry(state, plugin_id, folder_handle_id, relative_path)?;
        read_entry_text(file, meta.len())
    }

    /// Builds the verified anchor the way `check_root_unchanged` hands it out,
    /// for tests that drive the anchoring helpers directly.
    fn grant_for(root: &Path) -> GrantRoot {
        let activity = Arc::new(FolderActivity::new());
        let lease = activity.acquire().expect("acquire dir lease");
        GrantRoot { path: root.to_path_buf(), handle: Arc::new(open_dir_handle(root).expect("open dir anchor")), lease }
    }

    /// Directory standing in for the plugin's installation container: the
    /// install token lives inside it, so deleting it models a reinstall.
    const INSTALL_CONTAINER: &str = "plugin-container";

    /// Records a grant exactly the way `pickFolder` does: the canonical path the
    /// dialog resolved, identity from the descriptor that was opened, and the
    /// token of the installation container.
    fn record_grant(data: &Path, dir: &Path) -> String {
        let container = data.join(INSTALL_CONTAINER);
        std::fs::create_dir_all(&container).unwrap();
        let token = install_token(&container).expect("install token");
        let canonical = dir.canonicalize().expect("canonical folder");
        remember_recent_folder(
            &PluginFileState::default(),
            data,
            &canonical,
            false,
            dir_identity(&canonical).unwrap(),
            Some(&token),
        )
    }

    /// Token of the current installation, creating it on demand like the
    /// command layer does.
    fn current_token(data: &Path) -> Option<String> {
        let container = data.join(INSTALL_CONTAINER);
        std::fs::create_dir_all(&container).unwrap();
        install_token(&container)
    }

    #[test]
    fn open_folder_registers_handle() {
        let dir = temp_dir("open");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).expect("open folder");
        assert_eq!(meta.name, dir.file_name().unwrap().to_str().unwrap());
        let folders = state.folders.lock().unwrap();
        let entry = folders.get(&meta.folder_handle_id).expect("registered");
        assert_eq!(entry.plugin_id, OWNER);
        assert_eq!(entry.session_id, SESSION);
        assert!(!entry.read_only);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_read_entry_reports_bytes_without_loading() {
        let dir = temp_dir("size");
        std::fs::write(dir.join("data.bin"), vec![0u8; 64]).unwrap();
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let (_, size, _lease) = open_read_entry(&state, OWNER, &meta.folder_handle_id, "data.bin").unwrap();
        assert_eq!(size.len(), 64);
        // Same containment and ownership gates as an actual read.
        assert!(open_read_entry(&state, OWNER, &meta.folder_handle_id, "../escape").is_err());
        assert!(open_read_entry(&state, OTHER, &meta.folder_handle_id, "data.bin").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_walks_recursively_and_filters_extensions() {
        let dir = temp_dir("list");
        std::fs::create_dir_all(dir.join("nested/deeper")).unwrap();
        std::fs::write(dir.join("a.erm"), "A").unwrap();
        std::fs::write(dir.join("b.txt"), "B").unwrap();
        std::fs::write(dir.join("nested/c.ERM"), "C").unwrap();
        std::fs::write(dir.join("nested/deeper/d.erm"), "D").unwrap();
        std::fs::write(dir.join(".hidden.erm"), "skip").unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let all = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        assert!(!all.truncated);
        let names: Vec<&str> = all.entries.iter().map(|entry| entry.name.as_str()).collect();
        // Directories are emitted before their children; dot-entries are skipped.
        assert_eq!(names, vec!["a.erm", "b.txt", "nested", "c.ERM", "deeper", "d.erm"]);

        let filtered = folder_list(&state, OWNER, &meta.folder_handle_id, None, Some(&["erm".to_string()])).unwrap();
        let names: Vec<&str> = filtered.entries.iter().map(|entry| entry.name.as_str()).collect();
        assert!(names.contains(&"a.erm"));
        assert!(names.contains(&"c.ERM"), "extension match must be case-insensitive");
        assert!(names.contains(&"d.erm"));
        assert!(!names.contains(&"b.txt"));
        // Directories survive the filter so the tree keeps its shape.
        assert!(names.contains(&"nested"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A directory with more children than the per-directory bound must stop
    /// scanning early instead of materialising every entry first.
    #[test]
    fn list_bounds_large_directory_scans() {
        let dir = temp_dir("large-dir");
        for index in 0..(MAX_DIR_CHILDREN + 500) {
            std::fs::write(dir.join(format!("file-{index}.txt")), "x").unwrap();
        }
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let result = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        assert!(result.truncated, "the scan reports truncation");
        assert!(result.entries.len() <= MAX_DIR_CHILDREN);

        // The budget must stop the enumeration itself, not the list that survives
        // it: `inspected` stays at the cap instead of walking every child.
        let handle = open_under_root(&grant_for(&dir), "", true).unwrap();
        let page = list_children(&handle, MAX_DIR_CHILDREN, MAX_FOLDER_SCAN_ENTRIES).unwrap();
        assert_eq!(page.children.len(), MAX_DIR_CHILDREN, "the child budget bounds the result");
        assert!(page.truncated, "hitting a budget is reported");
        // `.` and `..` are counted as inspected even though they are skipped,
        // which is exactly the accounting the budget relies on.
        assert!(
            page.inspected <= MAX_DIR_CHILDREN + 2,
            "enumeration must stop at the budget, inspected {}",
            page.inspected
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The backend must reject exactly where the bridge validator and the
    /// documentation draw the line: 8 MiB of base64, about 6 MiB of bytes.
    #[test]
    fn folder_binary_payload_limit_matches_the_documented_contract() {
        assert!(check_folder_binary_payload(MAX_FOLDER_BINARY_BASE64_BYTES).is_ok());
        assert!(check_folder_binary_payload(MAX_FOLDER_BINARY_BASE64_BYTES + 1).is_err());
    }

    #[test]
    fn read_and_write_roundtrip() {
        let dir = temp_dir("rw");
        std::fs::write(dir.join("core.erm"), "old content").unwrap();
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let text = folder_read_text(&state, OWNER, &meta.folder_handle_id, "core.erm").unwrap();
        assert_eq!(text, "old content");

        folder_write_text(&state, OWNER, &meta.folder_handle_id, "core.erm", "new", true).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("core.erm")).unwrap(), "new");

        // Missing parents are created for export-style writes.
        folder_write_text(&state, OWNER, &meta.folder_handle_id, "db/nested/core.sql", "SELECT 1", true)
            .expect("write into new directory");
        assert_eq!(std::fs::read_to_string(dir.join("db/nested/core.sql")).unwrap(), "SELECT 1");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chunked_binary_write_is_staged_until_finish() {
        let dir = temp_dir("chunk");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        // Chunks accumulate in a staging entry; the destination only appears
        // once the chunk that carries `finish` lands.
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "out/big.png", b"hello ", true, 0, false)
            .unwrap();
        assert!(!dir.join("out/big.png").exists(), "an unfinished upload must not create the destination");
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "out/big.png", b"world", false, 6, true)
            .unwrap();
        assert_eq!(std::fs::read(dir.join("out/big.png")).unwrap(), b"hello world");

        // Rewriting shorter content replaces the whole file instead of leaving
        // the previous tail behind.
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "out/big.png", b"hi", true, 0, true).unwrap();
        assert_eq!(std::fs::read(dir.join("out/big.png")).unwrap(), b"hi");
        // No staging entries survive a completed upload.
        let leftovers: Vec<_> = std::fs::read_dir(dir.join("out"))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(CHUNK_TEMP_PREFIX))
            .collect();
        assert!(leftovers.is_empty(), "staging entries must be renamed away, found {leftovers:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An export abandoned mid-flight (a failed chunk, a closed workbench) must
    /// leave the previous file exactly as it was.
    #[test]
    fn abandoned_chunked_write_preserves_original_file() {
        let dir = temp_dir("chunk-abandoned");
        std::fs::write(dir.join("export.png"), b"original contents").unwrap();
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "export.png", b"partial ", true, 0, false)
            .unwrap();
        // The workbench goes away without finishing: closing the grant drops the
        // staging entry and the destination is still the original file.
        close_folder(&state, OWNER, &meta.folder_handle_id).unwrap();

        assert_eq!(std::fs::read(dir.join("export.png")).unwrap(), b"original contents");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(CHUNK_TEMP_PREFIX))
            .collect();
        assert!(leftovers.is_empty(), "the staging entry must be removed, found {leftovers:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Compares two paths from different producers. Windows hands back verbatim
    /// paths (`\\?\C:\...`, `\\?\UNC\server\share`) from both
    /// `GetFinalPathNameByHandleW` and `canonicalize`, and only one side strips
    /// the prefix, so both are canonicalized and stripped before comparing.
    fn normalize(path: &Path) -> PathBuf {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let text = canonical.to_string_lossy();
        let stripped = text
            .strip_prefix(r"\\?\UNC\")
            .map(|rest| format!(r"\\{rest}"))
            .unwrap_or_else(|| text.strip_prefix(r"\\?\").unwrap_or(&text).to_string());
        PathBuf::from(stripped)
    }

    /// Every update of the grant store loads and rewrites the whole list, so one
    /// gate has to cover all of them: without it the later writer silently drops
    /// the other change, which can resurrect a revocation or lose a consent that
    /// was just recorded.
    #[test]
    fn concurrent_grant_store_updates_do_not_overwrite_each_other() {
        let dir = temp_dir("grant-store-race");
        let data = dir.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let revoking = dir.join("revoking");
        let recording = dir.join("recording");
        std::fs::create_dir_all(&revoking).unwrap();
        std::fs::create_dir_all(&recording).unwrap();
        let identity = DirIdentity { a: 7, b: 8 };
        let state = Arc::new(PluginFileState::default());

        for round in 0..40 {
            let revoked_id = remember_recent_folder(&state, &data, &revoking, false, identity, None);
            // Both writers start together so their load/write cycles overlap.
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let writer = {
                let (state, data, recording, barrier) =
                    (Arc::clone(&state), data.clone(), recording.clone(), Arc::clone(&barrier));
                std::thread::spawn(move || {
                    barrier.wait();
                    remember_recent_folder(&state, &data, &recording, false, identity, None)
                })
            };
            barrier.wait();
            assert!(revoke_recent_folder(&state, &data, OWNER, &revoked_id), "round {round}: seed must be revoked");
            let recorded_id = writer.join().unwrap();

            assert!(
                find_recent_folder(&data, &revoked_id).is_none(),
                "round {round}: a concurrent write resurrected a revoked grant"
            );
            assert!(
                find_recent_folder(&data, &recorded_id).is_some(),
                "round {round}: a concurrent write lost the grant that was just recorded"
            );
            let _ = forget_recent_folder(&data, &recorded_id);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The hand-off to another consumer must stay anchored on the descriptor
    /// that was verified: replacing the entry with a symlink after the open may
    /// not change what is read, and the reported path must point at the file
    /// that was opened rather than at whatever the name resolves to later.
    #[test]
    fn entry_handoff_is_anchored_to_the_verified_descriptor() {
        let dir = temp_dir("handoff-anchored");
        let outside = temp_dir("handoff-outside");
        std::fs::write(outside.join("secret.sql"), "secret").unwrap();
        std::fs::write(dir.join("doc.sql"), "select 1;").unwrap();
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let (file, opened, _lease) = open_read_entry(&state, OWNER, &meta.folder_handle_id, "doc.sql").unwrap();
        let handed_off = descriptor_path(&file).unwrap();
        assert_eq!(normalize(&handed_off), normalize(&dir.join("doc.sql")));

        // Swap the entry out from under the caller: the read and the reported
        // path must still describe the file that was opened.
        std::fs::rename(dir.join("doc.sql"), dir.join("moved.sql")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("secret.sql"), dir.join("doc.sql")).unwrap();

        assert_eq!(read_entry_text(file, opened.len()).unwrap(), "select 1;");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// Chunks must arrive in order and a later chunk cannot start a write.
    #[test]
    fn chunked_write_validates_offset_and_start() {
        let dir = temp_dir("chunk-offset");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        assert!(folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "a.bin", b"x", true, 4, false).is_err());
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "a.bin", b"x", true, 0, false).unwrap();
        assert!(folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "a.bin", b"y", true, 2, false).is_err());
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "a.bin", b"y", true, 1, true).unwrap();
        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), b"xy");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two exports to the same path must not share one staging file: a second
    /// start is refused, so the first export's remaining chunks can only ever
    /// append to its own bytes.
    #[test]
    fn concurrent_chunked_writes_cannot_interleave() {
        let dir = temp_dir("chunk-interleaved");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        // Export A starts; the chunk length is the one B will send too, which is
        // the case that used to slip past the offset check.
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "both.bin", b"AAAAAAAA", true, 0, false)
            .unwrap();
        // Export B starts after A for the same destination: refused instead of
        // taking over A's staging file.
        let collision =
            folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "both.bin", b"BBBBBBBB", true, 0, false);
        assert_eq!(collision.unwrap_err(), "another chunked write to this path is still in progress");
        assert!(!dir.join("both.bin").exists(), "a refused start must not touch the destination");

        // A finishes and the committed file contains A's bytes only.
        folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "both.bin", b"!A", false, 8, true).unwrap();
        assert_eq!(std::fs::read(dir.join("both.bin")).unwrap(), b"AAAAAAAA!A");
        // The refused start left no staging entry of its own behind.
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(CHUNK_TEMP_PREFIX))
            .collect();
        assert!(leftovers.is_empty(), "staging entries must be renamed away, found {leftovers:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Revoking a grant while `openFolderRef` runs must not leave a usable handle
    /// behind: record removal and the sweep share one critical section with the
    /// verification and the insert.
    #[test]
    fn concurrent_revocation_and_reopen_leave_no_live_handle() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let data = temp_dir("revoke-race-data");
        let dir = temp_dir("revoke-race-target");
        let state = Arc::new(PluginFileState::default());
        let opened = Arc::new(AtomicUsize::new(0));

        for _ in 0..8 {
            // A revocation consumes the record, so each round grants it again.
            let id = record_grant(&data, &dir);
            let token = current_token(&data);
            let stop = Arc::new(AtomicBool::new(false));
            let openers: Vec<_> = (0..4)
                .map(|_| {
                    let state = Arc::clone(&state);
                    let opened = Arc::clone(&opened);
                    let stop = Arc::clone(&stop);
                    let data = data.clone();
                    let id = id.clone();
                    let token = token.clone();
                    std::thread::spawn(move || {
                        while !stop.load(Ordering::Relaxed) {
                            if open_recent_folder(&state, &data, OWNER, &id, SESSION, token.as_deref()).is_ok() {
                                opened.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    })
                })
                .collect();

            // Give the openers a moment to verify and insert, then revoke under
            // them: the gate has to close the window between those two steps.
            std::thread::sleep(Duration::from_millis(2));
            assert!(revoke_recent_folder(&state, &data, OWNER, &id), "the grant must exist");
            stop.store(true, Ordering::Relaxed);
            for opener in openers {
                opener.join().unwrap();
            }

            assert!(
                state.folders.lock().unwrap().is_empty(),
                "revocation must release every handle opened through the grant"
            );
            // And the record is gone, so a later reopen cannot resurrect it.
            assert_eq!(
                open_recent_folder(&state, &data, OWNER, &id, SESSION, token.as_deref()).unwrap_err(),
                "folder is not in this plugin's recent grants"
            );
        }
        assert!(opened.load(Ordering::Relaxed) > 0, "the openers must have opened at least one handle");

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Replacing an existing destination must work everywhere: the atomic write
    /// swaps the directory entry, so a save never fails just because the file
    /// already exists.
    #[test]
    fn atomic_write_replaces_existing_destination() {
        let state = PluginFileState::default();
        let dir = temp_dir("replace-existing");
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        folder_write_text(&state, OWNER, &meta.folder_handle_id, "doc.erm", "one", true).unwrap();
        folder_write_text(&state, OWNER, &meta.folder_handle_id, "doc.erm", "two", true).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("doc.erm")).unwrap(), "two");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Windows refuses to replace an entry that another handle still has open, so
    /// the save reports the failure and keeps the previous content; Unix replaces
    /// the entry in place.
    #[test]
    fn save_while_a_reader_holds_the_destination() {
        let state = PluginFileState::default();
        let dir = temp_dir("replace-open-reader");
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        folder_write_text(&state, OWNER, &meta.folder_handle_id, "doc.erm", "one", true).unwrap();
        let reader = std::fs::File::open(dir.join("doc.erm")).unwrap();
        let written = folder_write_text(&state, OWNER, &meta.folder_handle_id, "doc.erm", "two", true);
        if cfg!(windows) {
            assert!(written.is_err(), "windows must refuse to replace an open entry");
            assert_eq!(std::fs::read_to_string(dir.join("doc.erm")).unwrap(), "one");
        } else {
            written.unwrap();
            assert_eq!(std::fs::read_to_string(dir.join("doc.erm")).unwrap(), "two");
        }
        drop(reader);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn windows_relative_components_split_backslashes() {
        assert_eq!(relative_components(r"nested\link\file.sql"), vec!["nested", "link", "file.sql"]);
    }

    #[test]
    fn traversal_and_absolute_paths_are_rejected() {
        let dir = temp_dir("escape");
        std::fs::write(dir.join("inside.erm"), "inside").unwrap();
        let outside = std::env::temp_dir().join(format!("dbx-plugin-outside-{}", std::process::id()));
        std::fs::write(&outside, "secret").unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let escape = folder_read_text(&state, OWNER, &meta.folder_handle_id, "../outside.erm");
        assert!(escape.is_err(), "parent-dir traversal must be rejected");

        let absolute = folder_read_text(&state, OWNER, &meta.folder_handle_id, "/etc/passwd");
        assert!(absolute.is_err(), "absolute paths must be rejected");

        let escape_write = folder_write_text(&state, OWNER, &meta.folder_handle_id, "../evil.txt", "x", true);
        assert!(escape_write.is_err(), "traversal writes must be rejected");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn symlink_escape_is_rejected() {
        // 授权目录内部的 symlink 指向外部 → resolve_relative 会 canonicalize
        // symlink 目标，发现它在 grant root 外 → 拒绝。
        let dir = temp_dir("sym-escape");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-sym-outside-{}", std::process::id()));
        std::fs::write(&outside, "secret-bytes").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("escape-link")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let read_through_symlink = folder_read_text(&state, OWNER, &meta.folder_handle_id, "escape-link");
        assert!(read_through_symlink.is_err(), "reading through a symlink outside the grant must be rejected");

        let write_through_symlink =
            folder_write_text(&state, OWNER, &meta.folder_handle_id, "escape-link", "hacked", true);
        assert!(write_through_symlink.is_err(), "writing through a symlink outside the grant must be rejected");
        // 原文件完好
        assert_eq!(std::fs::read(&outside).unwrap(), b"secret-bytes", "external file was never touched");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&outside);
    }

    /// The descriptor returned by `open_under_root` keeps pointing at the
    /// consented file even when its parent is swapped for an outside link.
    #[test]
    #[cfg(unix)]
    fn open_under_root_reads_the_anchor_after_parent_swap() {
        use std::io::Read as _;

        let dir = temp_dir("anchor");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/secret.txt"), "INSIDE").unwrap();
        let outside = temp_dir("anchor-outside");
        std::fs::write(outside.join("secret.txt"), "OUTSIDE").unwrap();

        let mut file = open_under_root(&grant_for(&dir), "sub/secret.txt", false).unwrap();
        std::fs::rename(dir.join("sub"), dir.join("sub-moved")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("sub")).unwrap();

        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, "INSIDE");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// A process replacing a directory with an outside link while a read or a
    /// listing runs must never surface outside content.
    #[test]
    #[cfg(unix)]
    fn concurrent_directory_swap_never_leaks_outside_content() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = temp_dir("swap-race");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/inside.txt"), "INSIDE").unwrap();
        let outside = temp_dir("swap-race-outside");
        std::fs::write(outside.join("secret.txt"), "OUTSIDE").unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let stop = Arc::clone(&stop);
            let dir = dir.clone();
            let outside = outside.clone();
            std::thread::spawn(move || {
                let real = dir.join("sub");
                let moved = dir.join("sub-real");
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::fs::rename(&real, &moved);
                    let _ = std::os::unix::fs::symlink(&outside, &real);
                    let _ = std::fs::remove_file(&real);
                    let _ = std::fs::rename(&moved, &real);
                }
            })
        };
        for _ in 0..200 {
            if let Ok(text) = folder_read_text(&state, OWNER, &meta.folder_handle_id, "sub/inside.txt") {
                assert_eq!(text, "INSIDE", "a read must never surface outside content");
            }
            if let Ok(list) = folder_list(&state, OWNER, &meta.folder_handle_id, None, None) {
                assert!(
                    list.entries.iter().all(|entry| entry.name != "secret.txt"),
                    "a listing must never surface outside entries"
                );
            }
        }
        stop.store(true, Ordering::Relaxed);
        worker.join().unwrap();

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn text_write_rejects_replaced_parent() {
        let dir = temp_dir("write-text-replaced");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/keep.erm"), "INSIDE").unwrap();
        let outside = temp_dir("write-text-replaced-outside");

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        // Replace the parent of the write target with a link to an outside
        // directory; the write must be refused instead of following it.
        std::fs::rename(dir.join("sub"), dir.join("sub-real")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("sub")).unwrap();

        let outcome = folder_write_text(&state, OWNER, &meta.folder_handle_id, "sub/keep.erm", "OUTSIDE", false);
        assert_eq!(outcome.unwrap_err(), "path crosses a symbolic link inside the grant");
        assert!(!outside.join("keep.erm").exists(), "no write may land outside the grant");
        assert_eq!(std::fs::read_to_string(dir.join("sub-real/keep.erm")).unwrap(), "INSIDE");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn binary_write_rejects_replaced_parent() {
        let dir = temp_dir("write-binary-replaced");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/export.bin"), b"INSIDE").unwrap();
        let outside = temp_dir("write-binary-replaced-outside");

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        std::fs::rename(dir.join("sub"), dir.join("sub-real")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("sub")).unwrap();

        let outcome = folder_write_bytes(&state, OWNER, &meta.folder_handle_id, "sub/export.bin", b"OUTSIDE", false);
        assert_eq!(outcome.unwrap_err(), "path crosses a symbolic link inside the grant");
        assert!(!outside.join("export.bin").exists(), "no write may land outside the grant");
        assert_eq!(std::fs::read(dir.join("sub-real/export.bin")).unwrap(), b"INSIDE");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn chunked_write_rejects_replaced_parent() {
        let dir = temp_dir("write-chunk-replaced");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/export.bin"), b"INSIDE").unwrap();
        let outside = temp_dir("write-chunk-replaced-outside");

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        std::fs::rename(dir.join("sub"), dir.join("sub-real")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("sub")).unwrap();

        let first = folder_write_bytes_chunk(
            &state,
            OWNER,
            &meta.folder_handle_id,
            "sub/export.bin",
            b"OUTSIDE",
            false,
            0,
            true,
        );
        assert_eq!(first.unwrap_err(), "path crosses a symbolic link inside the grant");
        let later =
            folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "sub/export.bin", b"-more", true, 7, true);
        assert_eq!(later.unwrap_err(), "path crosses a symbolic link inside the grant");
        assert!(!outside.join("export.bin").exists(), "no chunk may land outside the grant");
        assert_eq!(std::fs::read(dir.join("sub-real/export.bin")).unwrap(), b"INSIDE");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// The directory descriptor opened before the swap decides where the write
    /// lands: the replace stays in the directory that was validated even when
    /// its path now points at an outside link.
    #[test]
    #[cfg(unix)]
    fn anchored_write_lands_in_the_opened_parent() {
        let dir = temp_dir("write-anchor");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let outside = temp_dir("write-anchor-outside");

        let directory = open_write_parent(&grant_for(&dir), "sub/anchor.erm", true).unwrap();
        std::fs::rename(dir.join("sub"), dir.join("sub-real")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("sub")).unwrap();

        write_atomic_in_dir(&directory, b"ANCHORED").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("sub-real/anchor.erm")).unwrap(), "ANCHORED");
        assert!(!outside.join("anchor.erm").exists(), "the written file must stay inside the grant");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// All three write shapes race against a parent swap; nothing may ever be
    /// created outside the grant, and a partial temp entry must not survive.
    #[test]
    #[cfg(unix)]
    fn concurrent_parent_replacement_never_writes_outside() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = temp_dir("write-race");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let outside = temp_dir("write-race-outside");

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let stop = Arc::clone(&stop);
            let dir = dir.clone();
            let outside = outside.clone();
            std::thread::spawn(move || {
                let real = dir.join("sub");
                let moved = dir.join("sub-real");
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::fs::rename(&real, &moved);
                    let _ = std::os::unix::fs::symlink(&outside, &real);
                    let _ = std::fs::remove_file(&real);
                    let _ = std::fs::rename(&moved, &real);
                }
            })
        };
        for _ in 0..200 {
            let _ = folder_write_text(&state, OWNER, &meta.folder_handle_id, "sub/text.erm", "TEXT", true);
            let _ = folder_write_bytes(&state, OWNER, &meta.folder_handle_id, "sub/whole.bin", b"WHOLE", true);
            let _ = folder_write_bytes_chunk(
                &state,
                OWNER,
                &meta.folder_handle_id,
                "sub/chunk.bin",
                b"CHUNK",
                true,
                0,
                true,
            );
            for name in ["text.erm", "whole.bin", "chunk.bin"] {
                assert!(!outside.join(name).exists(), "a write must never land outside the grant: {name}");
            }
        }
        stop.store(true, Ordering::Relaxed);
        worker.join().unwrap();

        // Whatever the race did, outside content is untouched.
        let leaked: Vec<_> =
            std::fs::read_dir(&outside).unwrap().filter_map(|entry| entry.ok()).map(|e| e.file_name()).collect();
        assert!(leaked.is_empty(), "outside directory must stay empty, found {leaked:?}");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn dangling_symlink_parent_rejects_text_write() {
        let dir = temp_dir("dangling-parent-text");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-dangling-outside-text-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let result = folder_write_text(&state, OWNER, &meta.folder_handle_id, "link/a/b.txt", "hacked", true);
        assert!(result.is_err(), "writing below a dangling symlink must be refused");
        assert!(!outside.exists(), "the symlink target must not be created");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn dangling_symlink_parent_rejects_chunked_write() {
        let dir = temp_dir("dangling-parent-chunk");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-dangling-outside-chunk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        // Both chunks pass create=true: with create=false the later chunk would
        // fail simply because the target is missing and the test would pass
        // even with the symlink bug still present.
        let first =
            folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "link/a/b.bin", b"hello ", true, 0, false);
        assert!(first.is_err(), "the first chunk below a dangling symlink must be refused");
        let rest =
            folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "link/a/b.bin", b"world", true, 6, true);
        assert!(rest.is_err(), "a later chunk below a dangling symlink must be refused");
        assert!(!outside.exists(), "the symlink target must not be created");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn symlink_file_target_rejects_write() {
        let dir = temp_dir("symlink-file-target");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-symlink-file-outside-{}", std::process::id()));
        std::fs::write(&outside, "original").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("victim.txt")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let atomic = folder_write_text(&state, OWNER, &meta.folder_handle_id, "victim.txt", "hacked", true);
        assert!(atomic.is_err(), "atomic writes must not follow a symlink target");
        let chunk =
            folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "victim.txt", b"hacked", true, 0, true);
        assert!(chunk.is_err(), "chunked writes must not follow a symlink target");
        assert_eq!(std::fs::read(&outside).unwrap(), b"original", "external file must remain untouched");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn symlink_intermediate_component_rejected() {
        let dir = temp_dir("symlink-intermediate");
        let inside = dir.join("real");
        std::fs::create_dir_all(&inside).unwrap();
        std::os::unix::fs::symlink(&inside, dir.join("alias")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let result = folder_write_text(&state, OWNER, &meta.folder_handle_id, "alias/x.txt", "hacked", true);
        assert!(result.is_err(), "an in-grant symlink component must be refused even without escape");
        assert!(!inside.join("x.txt").exists(), "the symlink target directory must not be written to");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn folder_list_does_not_follow_symlinked_directories() {
        let dir = temp_dir("list-symlink");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-list-symlink-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(outside.join("nested")).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("escape")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let listed = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        let names: Vec<&str> = listed.entries.iter().map(|entry| entry.name.as_str()).collect();
        assert!(!names.contains(&"secret.txt"), "listing must not follow a symlinked directory");
        assert!(!names.contains(&"escape"), "symlink entries must be skipped");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn folder_list_skips_nested_symlink_directory() {
        let dir = temp_dir("list-nested-symlink");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-list-nested-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(outside.join("deep")).unwrap();
        std::fs::write(outside.join("deep/hidden.erm"), "secret").unwrap();
        std::fs::create_dir_all(dir.join("real")).unwrap();
        std::fs::write(dir.join("real/visible.erm"), "ok").unwrap();
        // Link nested one level down: the walk must not descend into it even
        // though its parent is a legitimate directory inside the grant.
        std::os::unix::fs::symlink(&outside, dir.join("real/link")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let listed = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        let paths: Vec<&str> = listed.entries.iter().map(|entry| entry.relative_path.as_str()).collect();
        assert_eq!(paths, vec!["real", "real/visible.erm"]);
        assert!(!paths.iter().any(|path| path.contains("hidden.erm")), "link targets must stay hidden");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn folder_list_skips_symlinks_under_extension_filter_and_cycles() {
        let dir = temp_dir("list-symlink-filter");
        let outside = std::env::temp_dir().join(format!("dbx-plugin-list-filter-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("external.erm"), "secret").unwrap();
        std::fs::write(dir.join("local.erm"), "ok").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("escape")).unwrap();
        // A self-referencing link would recurse forever if it were followed.
        std::os::unix::fs::symlink(&dir, dir.join("loop")).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let filtered = folder_list(&state, OWNER, &meta.folder_handle_id, None, Some(&["erm".to_string()])).unwrap();
        let names: Vec<&str> = filtered.entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["local.erm"]);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn replaced_grant_root_is_refused() {
        // 授权目录被整体替换成指向外部的 symlink → check_root_unchanged
        // 检测到 canonical path 变化 → 所有操作立即拒绝。
        let dir = temp_dir("root-replace");
        std::fs::write(dir.join("keep.erm"), "original").unwrap();
        let replacement = std::env::temp_dir().join(format!("dbx-plugin-root-replaced-target-{}", std::process::id()));
        std::fs::create_dir_all(&replacement).unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        // 用户把授权目录 mv 走，换成 symlink 指向别处。
        std::fs::rename(&dir, dir.with_extension("moved")).unwrap();
        std::os::unix::fs::symlink(&replacement, &dir).unwrap();

        let read_after_replace = folder_read_text(&state, OWNER, &meta.folder_handle_id, "anything");
        assert!(read_after_replace.is_err(), "a replaced grant root must refuse reads");
        let list_after_replace = folder_list(&state, OWNER, &meta.folder_handle_id, None, None);
        assert!(list_after_replace.is_err(), "a replaced grant root must refuse listing");
        let write_after_replace = folder_write_text(&state, OWNER, &meta.folder_handle_id, "hacked.txt", "x", true);
        assert!(write_after_replace.is_err(), "a replaced grant root must refuse writes");

        // 恢复清理
        let _ = std::fs::remove_file(&dir);
        let _ = std::fs::rename(dir.with_extension("moved"), &dir);
        let _ = std::fs::remove_dir_all(&replacement);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_atomic_write_preserves_original_file() {
        // 无法模拟磁盘满，但可以模拟权限问题：让目标父目录变只读 →
        // write 创建 temp 文件失败 → rename 不会执行 → 原文件完好。
        //
        // 在 macOS/Linux 上用 chmod 去掉写权限；Windows 跳过（权限模型不同）。
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = temp_dir("atomic-fail");
            let file = dir.join("precious.erm");
            std::fs::write(&file, "precious original content").unwrap();

            let state = PluginFileState::default();
            let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

            // 让父目录只读 → create_dir_all 和 File::create 都会失败。
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();

            let result = folder_write_text(
                &state,
                OWNER,
                &meta.folder_handle_id,
                "precious.erm",
                "new content that must NOT survive",
                true,
            );
            assert!(result.is_err(), "write must fail on read-only parent");

            // 父目录恢复可写后读取 → 原文件完好。
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            let preserved = std::fs::read_to_string(&file).unwrap();
            assert_eq!(preserved, "precious original content", "original file must survive a failed write");

            let _ = std::fs::remove_dir_all(&dir);
        }
        #[cfg(not(unix))]
        {
            // Windows: atomic write still exercised by the roundtrip test above.
        }
    }

    #[test]
    fn other_plugins_cannot_use_or_close_handles() {
        let dir = temp_dir("owner");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        assert!(folder_list(&state, OTHER, &meta.folder_handle_id, None, None).is_err());
        assert!(folder_read_text(&state, OTHER, &meta.folder_handle_id, "").is_err());
        assert!(folder_write_text(&state, OTHER, &meta.folder_handle_id, "x.txt", "y", true).is_err());
        assert!(close_folder(&state, OTHER, &meta.folder_handle_id).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_only_grants_reject_writes() {
        let dir = temp_dir("readonly");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, true).unwrap();

        assert!(folder_write_text(&state, OWNER, &meta.folder_handle_id, "a.txt", "x", true).is_err());
        assert!(folder_list(&state, OWNER, &meta.folder_handle_id, None, None).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweep_only_closes_owned_handles() {
        let mine = temp_dir("sweep-mine");
        let theirs = temp_dir("sweep-theirs");
        let state = PluginFileState::default();
        let mine_meta = open_folder(&state, OWNER, &mine, SESSION, false).unwrap();
        let theirs_meta = open_folder(&state, OTHER, &theirs, "session-b", false).unwrap();

        assert_eq!(close_all_plugin_folders(&state, OWNER), 1);
        assert!(folder_list(&state, OWNER, &mine_meta.folder_handle_id, None, None).is_err());
        assert!(folder_list(&state, OTHER, &theirs_meta.folder_handle_id, None, None).is_ok());

        let _ = std::fs::remove_dir_all(&mine);
        let _ = std::fs::remove_dir_all(&theirs);
    }

    #[test]
    fn open_folder_requires_session() {
        let dir = temp_dir("session-required");
        let state = PluginFileState::default();
        assert!(open_folder(&state, OWNER, &dir, "  ", false).is_err());
        assert!(state.folders.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn closing_one_session_keeps_sibling_handles() {
        let dir = temp_dir("session-sibling");
        let state = PluginFileState::default();
        let project_a = open_folder(&state, OWNER, &dir, "session-a", false).unwrap();
        let project_b = open_folder(&state, OWNER, &dir, "session-b", false).unwrap();

        assert_eq!(close_session_folders(&state, OWNER, "session-a"), 1);
        assert!(folder_list(&state, OWNER, &project_a.folder_handle_id, None, None).is_err());
        // The sibling workbench must keep working after the first one closes.
        assert!(folder_list(&state, OWNER, &project_b.folder_handle_id, None, None).is_ok());

        assert_eq!(close_session_folders(&state, OWNER, "session-b"), 1);
        assert!(folder_list(&state, OWNER, &project_b.folder_handle_id, None, None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn close_session_is_scoped_to_plugin() {
        let mine = temp_dir("session-mine");
        let theirs = temp_dir("session-theirs");
        let state = PluginFileState::default();
        let mine_meta = open_folder(&state, OWNER, &mine, "session-a", false).unwrap();
        // Same session id on another plugin must stay untouched: sessions are
        // renderer-chosen strings and are only unique per workbench instance.
        let theirs_meta = open_folder(&state, OTHER, &theirs, "session-a", false).unwrap();

        assert_eq!(close_session_folders(&state, OWNER, "session-a"), 1);
        assert!(folder_list(&state, OWNER, &mine_meta.folder_handle_id, None, None).is_err());
        assert!(folder_list(&state, OTHER, &theirs_meta.folder_handle_id, None, None).is_ok());

        let _ = std::fs::remove_dir_all(&mine);
        let _ = std::fs::remove_dir_all(&theirs);
    }

    #[test]
    fn closed_handle_rejects_further_operations() {
        let dir = temp_dir("closed");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        folder_write_text(&state, OWNER, &meta.folder_handle_id, "a.txt", "x", true).unwrap();

        close_folder(&state, OWNER, &meta.folder_handle_id).unwrap();

        // Revoking the grant must invalidate every operation on the old handle.
        assert!(folder_read_text(&state, OWNER, &meta.folder_handle_id, "a.txt").is_err());
        assert!(folder_write_text(&state, OWNER, &meta.folder_handle_id, "a.txt", "y", true).is_err());
        assert!(folder_list(&state, OWNER, &meta.folder_handle_id, None, None).is_err());
        assert!(open_read_entry(&state, OWNER, &meta.folder_handle_id, "a.txt").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_recent_folders_migrate_to_stable_ids() {
        let data = temp_dir("recent-migrate");
        let granted = temp_dir("recent-migrate-target");
        let legacy = serde_json::to_vec(&vec![granted.to_string_lossy().into_owned()]).unwrap();
        std::fs::write(recent_folders_path(&data), legacy).unwrap();

        let first = recent_folder_metas(&PluginFileState::default(), &data, None);
        assert_eq!(first.len(), 1);
        // The legacy list is upgraded on disk immediately, so a restart (which
        // re-reads the file) keeps the same opaque id and `openFolderRef` works.
        let second = recent_folder_metas(&PluginFileState::default(), &data, None);
        assert_eq!(second[0].id, first[0].id);
        // A legacy record has no identity to compare against, so it must ask
        // for native re-consent instead of silently re-granting access.
        assert!(second[0].needs_confirmation);
        assert_eq!(
            verify_recent_grant(&data, &second[0].id, current_token(&data).as_deref()).unwrap_err(),
            RecentGrantError::NeedsConfirmation
        );
        assert!(find_recent_folder(&data, &second[0].id).is_some());

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&granted);
    }

    #[test]
    fn recent_folders_dedupe_and_cap() {
        let data = temp_dir("recent-data");
        let dirs: Vec<PathBuf> = (0..12)
            .map(|index| {
                let dir = data.join(format!("project-{index}"));
                std::fs::create_dir_all(&dir).unwrap();
                dir
            })
            .collect();
        for dir in &dirs {
            record_grant(&data, dir);
        }
        // Re-granting an older folder moves it back to the front instead of duplicating.
        let kept_id = record_grant(&data, &dirs[2]);
        let metas = recent_folder_metas(&PluginFileState::default(), &data, current_token(&data).as_deref());
        assert_eq!(metas.len(), MAX_RECENT_FOLDERS);
        assert_eq!(metas[0].id, kept_id);
        assert_eq!(metas[0].name, "project-2");
        // The label is the masked display form, not a real absolute path.
        assert!(metas[0].label.ends_with("project-2"));
        assert!(metas[0].label.starts_with("…/") || metas[0].label.starts_with("~/"));
        // The opaque id resolves back to the recorded directory, and no path is
        // exposed on the plugin-facing entry.
        assert_eq!(
            find_recent_folder(&data, &kept_id).unwrap().path,
            dirs[2].canonicalize().unwrap().to_string_lossy()
        );

        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn recent_folders_drop_missing_directories() {
        let data = temp_dir("recent-missing");
        let alive = data.join("alive");
        let gone = data.join("gone");
        std::fs::create_dir_all(&alive).unwrap();
        std::fs::create_dir_all(&gone).unwrap();
        record_grant(&data, &alive);
        record_grant(&data, &gone);
        std::fs::remove_dir_all(&gone).unwrap();

        let metas = recent_folder_metas(&PluginFileState::default(), &data, current_token(&data).as_deref());
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].name, "alive");

        let _ = std::fs::remove_dir_all(&data);
    }

    /// Same canonical path, different directory instance: the grant must refuse
    /// every operation. Runs on all platforms, which is the Windows coverage for
    /// root replacement.
    #[test]
    fn same_path_replacement_rejects_live_handle() {
        let dir = temp_dir("identity-live");
        std::fs::write(dir.join("keep.erm"), "original").unwrap();
        let moved = dir.with_extension("moved");
        let _ = std::fs::remove_dir_all(&moved);

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        // Same canonical path, different directory instance.
        std::fs::rename(&dir, &moved).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("keep.erm"), "replacement").unwrap();

        let expected = "granted folder was modified on disk";
        assert_eq!(folder_read_text(&state, OWNER, &meta.folder_handle_id, "keep.erm").unwrap_err(), expected);
        assert!(folder_list(&state, OWNER, &meta.folder_handle_id, None, None).is_err());
        assert!(open_read_entry(&state, OWNER, &meta.folder_handle_id, "keep.erm").is_err());
        assert!(folder_write_text(&state, OWNER, &meta.folder_handle_id, "hacked.txt", "x", true).is_err());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&moved);
    }

    /// The descriptor captured when the parent was opened decides where the
    /// write lands. The parent is renamed away and a *different real directory*
    /// takes its place, which is the directory swap every platform can perform;
    /// the bytes must land in the directory that was opened.
    #[test]
    fn anchored_write_ignores_a_parent_replaced_with_another_directory() {
        let dir = temp_dir("write-anchor-real");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::create_dir_all(dir.join("sub-replaced")).unwrap();

        let directory = open_write_parent(&grant_for(&dir), "sub/anchor.erm", true).unwrap();
        std::fs::rename(dir.join("sub"), dir.join("sub-moved")).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();

        write_atomic_in_dir(&directory, b"ANCHORED").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("sub-moved/anchor.erm")).unwrap(), "ANCHORED");
        assert!(!dir.join("sub/anchor.erm").exists(), "the replacement directory must stay untouched");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A process replacing the **grant root itself** while reads, listings and
    /// writes run must never surface or modify outside content: everything is
    /// anchored on the handle captured at consent time.
    #[test]
    #[cfg(unix)]
    fn concurrent_root_replacement_never_escapes() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = temp_dir("root-race");
        std::fs::write(dir.join("keep.erm"), "INSIDE").unwrap();
        let outside = temp_dir("root-race-outside");
        std::fs::write(outside.join("secret.erm"), "OUTSIDE").unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let stop = Arc::clone(&stop);
            let dir = dir.clone();
            let outside = outside.clone();
            std::thread::spawn(move || {
                let moved = dir.with_extension("moved");
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::fs::rename(&dir, &moved);
                    let _ = std::os::unix::fs::symlink(&outside, &dir);
                    let _ = std::fs::remove_file(&dir);
                    let _ = std::fs::rename(&moved, &dir);
                }
            })
        };
        for _ in 0..200 {
            if let Ok(text) = folder_read_text(&state, OWNER, &meta.folder_handle_id, "keep.erm") {
                assert_eq!(text, "INSIDE", "a read must never surface outside content");
            }
            if let Ok(list) = folder_list(&state, OWNER, &meta.folder_handle_id, None, None) {
                assert!(
                    list.entries.iter().all(|entry| entry.name != "secret.erm"),
                    "a listing must never surface outside entries"
                );
            }
            let _ = folder_write_text(&state, OWNER, &meta.folder_handle_id, "out.erm", "TEXT", true);
            let _ =
                folder_write_bytes_chunk(&state, OWNER, &meta.folder_handle_id, "chunk.bin", b"CHUNK", true, 0, true);
            for name in ["out.erm", "chunk.bin"] {
                assert!(!outside.join(name).exists(), "a write must never land outside the grant: {name}");
            }
        }
        stop.store(true, Ordering::Relaxed);
        worker.join().unwrap();

        let leaked: Vec<_> =
            std::fs::read_dir(&outside).unwrap().filter_map(|entry| entry.ok()).map(|e| e.file_name()).collect();
        assert_eq!(leaked, vec![std::ffi::OsString::from("secret.erm")], "outside content must stay untouched");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// Uninstalling a plugin revokes the persisted grants, so reinstalling the
    /// same plugin id has to ask for folder access again instead of reopening
    /// through `openFolderRef`.
    #[test]
    fn uninstall_revokes_persisted_folder_grants() {
        let data = temp_dir("uninstall-data");
        let granted = temp_dir("uninstall-target");
        let id = record_grant(&data, &granted);
        assert!(find_recent_folder(&data, &id).is_some());
        // Unrelated plugin data must survive the revocation.
        std::fs::write(data.join("storage.json"), b"{\"key\":1}").unwrap();

        forget_recent_folders(&PluginFileState::default(), &data);

        assert!(find_recent_folder(&data, &id).is_none(), "the grant must be gone after uninstall");
        assert_eq!(
            verify_recent_grant(&data, &id, current_token(&data).as_deref()).unwrap_err(),
            RecentGrantError::Missing
        );
        assert!(recent_folder_metas(&PluginFileState::default(), &data, current_token(&data).as_deref()).is_empty());
        assert!(data.join("storage.json").exists(), "unrelated plugin data must be preserved");
        // Revoking twice (or on a plugin that never had grants) is a no-op.
        forget_recent_folders(&PluginFileState::default(), &data);

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&granted);
    }

    /// Concurrent replacement of the **grant root** on every platform: the root is
    /// swapped for another real directory while reads, listings and writes run.
    /// Only `rename`, so it also exercises the Windows handle-anchored path.
    #[test]
    fn concurrent_root_replacement_keeps_the_grant_on_its_own_directory() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir = temp_dir("root-swap");
        std::fs::write(dir.join("keep.erm"), "INSIDE").unwrap();
        let replacement = temp_dir("root-swap-replacement");
        std::fs::write(replacement.join("keep.erm"), "OUTSIDE").unwrap();
        std::fs::write(replacement.join("secret.erm"), "OUTSIDE").unwrap();

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let stop = stop.clone();
            let dir = dir.clone();
            let replacement = replacement.clone();
            let parked = dir.with_extension("parked");
            let _ = std::fs::remove_dir_all(&parked);
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    // Swap the consented directory out and another one in, then
                    // restore it: the path keeps changing under the grant.
                    if std::fs::rename(&dir, &parked).is_ok() {
                        let _ = std::fs::rename(&replacement, &dir);
                        let _ = std::fs::rename(&dir, &replacement);
                        let _ = std::fs::rename(&parked, &dir);
                    }
                }
            })
        };
        for _ in 0..200 {
            if let Ok(text) = folder_read_text(&state, OWNER, &meta.folder_handle_id, "keep.erm") {
                assert_eq!(text, "INSIDE", "a read must only see the granted directory");
            }
            if let Ok(list) = folder_list(&state, OWNER, &meta.folder_handle_id, None, None) {
                assert!(
                    list.entries.iter().all(|entry| entry.name != "secret.erm"),
                    "a listing must only see the granted directory"
                );
            }
            let _ = folder_write_text(&state, OWNER, &meta.folder_handle_id, "out.erm", "TEXT", true);
        }
        stop.store(true, Ordering::Relaxed);
        worker.join().unwrap();

        assert!(!replacement.join("out.erm").exists(), "a write must never land in the replacement");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&replacement);
    }

    /// Windows coverage for the no-follow walk: a directory reparse point inside
    /// the grant must never be crossed. Creating one needs Developer Mode or an
    /// elevated process, so the test reports a skip instead of failing where the
    /// link cannot be created.
    #[test]
    #[cfg(windows)]
    fn windows_directory_reparse_point_is_rejected() {
        let dir = temp_dir("win-reparse");
        let outside = temp_dir("win-reparse-outside");

        let link = dir.join("link");
        if std::os::windows::fs::symlink_dir(&outside, &link).is_err() {
            eprintln!("skipping: a directory symlink needs Developer Mode on this host");
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::remove_dir_all(&outside);
            return;
        }

        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();

        assert!(folder_write_text(&state, OWNER, &meta.folder_handle_id, "link/hacked.txt", "x", true).is_err());
        assert!(!outside.join("hacked.txt").exists(), "no write may cross a reparse point");
        assert!(folder_read_text(&state, OWNER, &meta.folder_handle_id, "link/anything").is_err());
        let listed = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        assert!(listed.entries.iter().all(|entry| entry.name != "link"), "reparse points are never listed");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn persisted_grant_rejects_replaced_directory() {
        let data = temp_dir("identity-data");
        let dir = temp_dir("identity-persisted");
        let id = record_grant(&data, &dir);
        assert!(verify_recent_grant(&data, &id, current_token(&data).as_deref()).is_ok());

        let moved = dir.with_extension("moved");
        let _ = std::fs::remove_dir_all(&moved);
        std::fs::rename(&dir, &moved).unwrap();
        std::fs::create_dir_all(&dir).unwrap();

        let token = current_token(&data);
        assert_eq!(verify_recent_grant(&data, &id, token.as_deref()).unwrap_err(), RecentGrantError::NeedsConfirmation);
        let metas = recent_folder_metas(&PluginFileState::default(), &data, token.as_deref());
        assert_eq!(metas.len(), 1);
        assert!(metas[0].needs_confirmation, "a replaced directory must require re-consent");

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&moved);
    }

    #[test]
    #[cfg(unix)]
    fn persisted_grant_rejects_symlink_replacement() {
        let data = temp_dir("identity-symlink-data");
        let dir = temp_dir("identity-symlink-target");
        let id = record_grant(&data, &dir);
        assert!(verify_recent_grant(&data, &id, current_token(&data).as_deref()).is_ok());

        let moved = dir.with_extension("moved");
        let _ = std::fs::remove_dir_all(&moved);
        std::fs::rename(&dir, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &dir).unwrap();

        // symlink_metadata sees the link itself and refuses it, even though the
        // link points at the original directory.
        let token = current_token(&data);
        assert_eq!(verify_recent_grant(&data, &id, token.as_deref()).unwrap_err(), RecentGrantError::NeedsConfirmation);
        assert!(recent_folder_metas(&PluginFileState::default(), &data, token.as_deref())[0].needs_confirmation);

        let _ = std::fs::remove_file(&dir);
        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&moved);
    }

    #[test]
    fn legacy_record_without_identity_requires_consent() {
        let data = temp_dir("identity-legacy-data");
        let dir = temp_dir("identity-legacy-target");
        let legacy = serde_json::json!([{
            "id": "legacy-id",
            "name": "legacy-target",
            "path": dir.to_string_lossy().into_owned(),
        }]);
        std::fs::write(recent_folders_path(&data), serde_json::to_vec(&legacy).unwrap()).unwrap();

        let token = current_token(&data);
        assert_eq!(
            verify_recent_grant(&data, "legacy-id", token.as_deref()).unwrap_err(),
            RecentGrantError::NeedsConfirmation
        );
        assert!(recent_folder_metas(&PluginFileState::default(), &data, token.as_deref())[0].needs_confirmation);

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A reinstall must not inherit the previous install's grants, even when the
    /// uninstall could not delete `recent-folders.json`: the install token lives
    /// in the installation container, which the uninstall does remove.
    #[test]
    fn reinstall_invalidates_leftover_grants() {
        let data = temp_dir("reinstall-data");
        let granted = temp_dir("reinstall-target");
        let id = record_grant(&data, &granted);
        assert!(verify_recent_grant(&data, &id, current_token(&data).as_deref()).is_ok());

        // Uninstall removed the container but the grant file survived (a locked
        // or read-only data directory), then the plugin was installed again.
        std::fs::remove_dir_all(data.join(INSTALL_CONTAINER)).unwrap();
        assert!(find_recent_folder(&data, &id).is_some(), "the leftover record is still on disk");

        let token = current_token(&data);
        assert_eq!(verify_recent_grant(&data, &id, token.as_deref()).unwrap_err(), RecentGrantError::NeedsConfirmation);
        assert!(
            recent_folder_metas(&PluginFileState::default(), &data, token.as_deref())[0].needs_confirmation,
            "a leftover record from another install must require re-consent"
        );

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&granted);
    }

    /// The settings surface revokes one saved folder permission at a time: the
    /// record disappears and any live handle opened through it is released.
    #[test]
    fn revoking_one_grant_releases_its_live_handle() {
        let data = temp_dir("revoke-data");
        let first = temp_dir("revoke-first");
        let second = temp_dir("revoke-second");
        let state = PluginFileState::default();
        let first_meta = open_folder(&state, OWNER, &first, SESSION, false).unwrap();
        let second_meta = open_folder(&state, OWNER, &second, SESSION, false).unwrap();
        let first_id = record_grant(&data, &first);
        let second_id = record_grant(&data, &second);

        assert!(revoke_recent_folder(&state, &data, OWNER, &first_id));
        assert!(find_recent_folder(&data, &first_id).is_none());
        // The revoked folder can no longer be read through its handle.
        assert!(folder_list(&state, OWNER, &first_meta.folder_handle_id, None, None).is_err());
        // The other grant keeps working.
        assert!(find_recent_folder(&data, &second_id).is_some());
        assert!(folder_list(&state, OWNER, &second_meta.folder_handle_id, None, None).is_ok());
        // Revoking what is already gone reports no record.
        assert!(!revoke_recent_folder(&state, &data, OWNER, &first_id));

        let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&first);
        let _ = std::fs::remove_dir_all(&second);
    }
}
