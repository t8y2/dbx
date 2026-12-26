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
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::PluginFileState;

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
/// How many folders one plugin may keep open in the in-memory recent list. The
/// list lives for the process only, so a few entries are enough for the usual
/// project rotation while bounding retained descriptors.
const MAX_SESSION_GRANTS: usize = 10;
/// Ceiling for one `folderWriteBinary` request expressed as base64 characters,
/// matching the bridge validator and the documented contract (8 MiB of base64,
/// about 6 MiB of file bytes).
pub(super) const MAX_FOLDER_BINARY_BASE64_BYTES: usize = 8 * 1024 * 1024;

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
/// Only the portable (non-Unix, non-Windows) walk needs it: both real platforms
/// start from an anchored descriptor instead.
#[cfg(not(any(unix, windows)))]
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
#[cfg(not(any(unix, windows)))]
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
}

/// A folder the user consented to during this app run, kept in memory so a
/// plugin can switch back to a project without another native dialog.
///
/// Nothing is written to disk and nothing survives the process: a restart asks
/// again, and uninstalling the plugin drops its entries. The resumed grant reuses
/// the descriptor opened at consent time, so resuming never re-opens a path that
/// could meanwhile point at a different directory.
pub(crate) struct SessionGrant {
    pub(crate) id: String,
    pub(crate) plugin_id: String,
    pub(crate) root: PathBuf,
    pub(crate) name: String,
    pub(crate) label: String,
    pub(super) identity: DirIdentity,
    pub(crate) handle: Arc<File>,
    pub(crate) read_only: bool,
}

/// Plugin-facing entry for the in-memory recent list: an opaque id, a display
/// name and a masked label. The absolute path never leaves the host.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecentFolderMeta {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) label: String,
}

/// The verified anchor for one call: the frozen canonical path plus the
/// directory descriptor every filesystem operation must start from. Returned by
/// [`check_root_unchanged`] so no caller can fall back to opening the path
/// again and lose the anchor.
struct GrantRoot {
    path: PathBuf,
    handle: Arc<File>,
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

/// Wire shape for the handle metadata returned by `pickFolder`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderHandleMeta {
    pub(crate) folder_handle_id: String,
    pub(crate) name: String,
    /// Opaque id of the in-memory recent entry, so the plugin can switch back to
    /// this folder later in the same app run without another dialog.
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
    open_folder_impl(state, plugin_id, root, session_id, read_only)
}

fn open_folder_impl(
    state: &PluginFileState,
    plugin_id: &str,
    root: &Path,
    session_id: &str,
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
    let name = canonical.file_name().and_then(|value| value.to_str()).unwrap_or("project").to_string();
    let label = display_label(&canonical);
    let folder_handle_id = Uuid::new_v4().to_string();
    let handle = Arc::new(handle);
    let recent_id = remember_session_grant(
        state,
        plugin_id,
        SessionGrant {
            id: String::new(),
            plugin_id: plugin_id.to_string(),
            root: canonical.clone(),
            name: name.clone(),
            label: label.clone(),
            identity,
            handle: handle.clone(),
            read_only,
        },
    );
    let mut folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
    folders.insert(
        folder_handle_id.clone(),
        OpenFolder {
            root: canonical,
            identity,
            handle,
            plugin_id: plugin_id.to_string(),
            session_id: session_id.to_string(),
            read_only,
        },
    );
    Ok(FolderHandleMeta { folder_handle_id, name, id: Some(recent_id), label })
}

/// Records one consent in the in-memory recent list and returns its stable id.
/// Records are keyed by (plugin, canonical root): selecting the same folder again
/// keeps the id the plugin already knows.
fn remember_session_grant(state: &PluginFileState, plugin_id: &str, mut grant: SessionGrant) -> String {
    let Ok(mut grants) = state.session_grants.lock() else {
        return Uuid::new_v4().to_string();
    };
    if let Some(existing) = grants.iter_mut().find(|item| item.plugin_id == plugin_id && item.root == grant.root) {
        // Drop the stale entry and re-insert it at the front below, keeping the id.
        grant.id = existing.id.clone();
        existing.handle = grant.handle.clone();
        existing.identity = grant.identity;
        existing.read_only = grant.read_only;
        let id = existing.id.clone();
        let moved = grants.iter().position(|item| item.id == id).map(|index| grants.remove(index));
        if let Some(moved) = moved {
            grants.insert(0, moved);
        }
        return id;
    }
    if grant.id.is_empty() {
        grant.id = Uuid::new_v4().to_string();
    }
    let id = grant.id.clone();
    grants.insert(0, grant);
    // Keep the list small: only this plugin's own entries are capped.
    let mut seen = 0usize;
    grants.retain(|item| {
        if item.plugin_id != plugin_id {
            return true;
        }
        seen += 1;
        seen <= MAX_SESSION_GRANTS
    });
    id
}

/// Lists the folders this plugin was granted during this app run, newest first.
pub(crate) fn recent_folder_metas(state: &PluginFileState, plugin_id: &str) -> Vec<RecentFolderMeta> {
    let Ok(grants) = state.session_grants.lock() else {
        return Vec::new();
    };
    grants
        .iter()
        .filter(|item| item.plugin_id == plugin_id)
        .map(|item| RecentFolderMeta { id: item.id.clone(), name: item.name.clone(), label: item.label.clone() })
        .collect()
}

/// Reopens a folder granted earlier in this app run without a dialog.
///
/// The resumed grant clones the descriptor captured at consent time, so the new
/// handle references the very same directory object — resuming cannot land on a
/// replacement directory, and no path is opened again.
pub(super) fn resume_folder(
    state: &PluginFileState,
    plugin_id: &str,
    session_id: &str,
    reference: &str,
) -> Result<Option<FolderHandleMeta>, String> {
    if session_id.trim().is_empty() {
        return Err("workbench session id is required".to_string());
    }
    let grant = {
        let Ok(grants) = state.session_grants.lock() else {
            return Ok(None);
        };
        let Some(found) = grants.iter().find(|item| item.plugin_id == plugin_id && item.id == reference) else {
            return Ok(None);
        };
        SessionGrant {
            id: found.id.clone(),
            plugin_id: found.plugin_id.clone(),
            root: found.root.clone(),
            name: found.name.clone(),
            label: found.label.clone(),
            identity: found.identity,
            handle: found.handle.clone(),
            read_only: found.read_only,
        }
    };
    // A grant the user revoked (folder deleted or replaced) must not be resumed.
    let held = identity_of(&grant.handle).map_err(|_| "granted folder is no longer accessible".to_string())?;
    if held != grant.identity {
        log::warn!("plugin folder: refusing to resume a grant whose directory changed");
        return Ok(None);
    }
    let folder_handle_id = Uuid::new_v4().to_string();
    {
        let mut folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        folders.insert(
            folder_handle_id.clone(),
            OpenFolder {
                root: grant.root,
                identity: grant.identity,
                handle: grant.handle,
                plugin_id: plugin_id.to_string(),
                session_id: session_id.to_string(),
                read_only: grant.read_only,
            },
        );
    }
    Ok(Some(FolderHandleMeta { folder_handle_id, name: grant.name, id: Some(grant.id), label: grant.label }))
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
    Ok(GrantRoot { path: open.root.clone(), handle: open.handle.clone() })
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
        let name = std::ffi::CString::new(*part).map_err(|_| "invalid path component".to_string())?;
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
fn relative_components(relative: &str) -> Vec<&str> {
    relative.split('/').filter(|part| !part.is_empty() && *part != ".").collect()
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
) -> Result<(File, std::fs::Metadata), String> {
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
    Ok((file, meta))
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

/// Resolves a file inside a granted folder to its canonical absolute path,
/// for handing to other openers without exposing the grant root.
pub(super) fn folder_resolve_entry(
    state: &PluginFileState,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
) -> Result<PathBuf, String> {
    let grant = {
        let folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
        let open = lookup(&folders, plugin_id, folder_handle_id)?;
        check_root_unchanged(open)?
    };
    let absolute = resolve_relative(grant.path(), relative_path)?;
    if !absolute.exists() {
        return Err("path does not exist".to_string());
    }
    // Anchor one last no-follow check at the moment the path is handed to the
    // external opener. The opener re-opens by path, which is the residual
    // boundary of an API that cannot pass a descriptor across processes.
    open_under_root(&grant, relative_path, absolute.is_dir())?;
    Ok(absolute)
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
    let name = parts.last().copied().ok_or_else(|| "path is not a file".to_string())?;
    let mut current = grant.handle().try_clone().map_err(|_| "granted folder is no longer accessible".to_string())?;
    for part in &parts[..parts.len() - 1] {
        let component = std::ffi::CString::new(*part).map_err(|_| "invalid path component".to_string())?;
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
    let leaf = std::ffi::CString::new(name).map_err(|_| "invalid path component".to_string())?;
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
    Ok(WriteDir { handle: current, parent, name: name.to_string() })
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
    let name = parts.last().copied().ok_or_else(|| "path is not a file".to_string())?;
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
    Ok(WriteDir { handle: current, parent, name: name.to_string() })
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
    Ok(WriteDir { handle, parent, name })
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

/// Releases one folder handle owned by `plugin_id`.
pub(super) fn close_folder(state: &PluginFileState, plugin_id: &str, folder_handle_id: &str) -> Result<(), String> {
    let mut folders = state.folders.lock().map_err(|_| "plugin folder registry poisoned".to_string())?;
    lookup(&folders, plugin_id, folder_handle_id)?;
    folders.remove(folder_handle_id);
    Ok(())
}

/// Releases every folder handle created by one workbench session. A plugin can
/// have several workbenches open at once; closing one must not revoke grants
/// its siblings are still using.
pub(crate) fn close_session_folders(state: &PluginFileState, plugin_id: &str, session_id: &str) -> usize {
    let closed = {
        let Ok(mut folders) = state.folders.lock() else {
            return 0;
        };
        let before = folders.len();
        folders.retain(|_, entry| !(entry.plugin_id == plugin_id && entry.session_id == session_id));
        before - folders.len()
    };
    if closed > 0 {
        log::info!("plugin folder session sweep reclaimed {closed} entries for plugin \"{plugin_id}\"");
    }
    closed
}

/// Sweeps every folder handle owned by one plugin (called on uninstall).
pub(crate) fn close_all_plugin_folders(state: &PluginFileState, plugin_id: &str) -> usize {
    let closed = {
        let Ok(mut folders) = state.folders.lock() else {
            return 0;
        };
        let before = folders.len();
        folders.retain(|_, entry| entry.plugin_id != plugin_id);
        before - folders.len()
    };
    if closed > 0 {
        log::info!("plugin folder sweep reclaimed {closed} entries for plugin \"{plugin_id}\"");
    }
    // The in-memory recent list is part of the grant the user gave this plugin:
    // unloading it keeps a reinstall from resuming folders silently.
    if let Ok(mut grants) = state.session_grants.lock() {
        grants.retain(|item| item.plugin_id != plugin_id);
    }
    closed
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
        FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileRenameInfo, SetFileInformationByHandle, FILE_RENAME_INFO, FILE_RENAME_INFO_0,
    };

    // FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS: replace the
    // destination even when a reader still holds it open.
    const RENAME_FLAGS: u32 = 0x1 | 0x2;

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
    let header = FILE_RENAME_INFO {
        Anonymous: FILE_RENAME_INFO_0 { Flags: RENAME_FLAGS },
        RootDirectory: directory.as_raw_handle() as _,
        FileNameLength: name_bytes as u32,
        FileName: [0u16; 1],
    };
    // SAFETY: `header` is exactly `name_offset` bytes up to `FileName` and the
    // destination buffer holds the header plus the name.
    unsafe {
        std::ptr::copy_nonoverlapping(
            &header as *const FILE_RENAME_INFO as *const u8,
            buffer.as_mut_ptr(),
            name_offset,
        );
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, buffer.as_mut_ptr().add(name_offset), name_bytes);
    }
    // SAFETY: `source` is a live handle with DELETE access, the buffer is valid
    // for its length, and the class expects a FILE_RENAME_INFO layout.
    let renamed = unsafe {
        SetFileInformationByHandle(
            source.as_raw_handle() as _,
            FileRenameInfo,
            buffer.as_ptr() as *const _,
            buffer.len() as u32,
        )
    };
    if renamed == 0 {
        log::warn!("plugin folder: cannot replace an entry inside the granted directory");
        return Err("cannot replace file".to_string());
    }
    Ok(())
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
        let (file, meta) = open_read_entry(state, plugin_id, folder_handle_id, relative_path)?;
        read_entry_text(file, meta.len())
    }

    /// Builds the verified anchor the way `check_root_unchanged` hands it out,
    /// for tests that drive the anchoring helpers directly.
    fn grant_for(root: &Path) -> GrantRoot {
        GrantRoot { path: root.to_path_buf(), handle: Arc::new(open_dir_handle(root).expect("open dir anchor")) }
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

        let (_, size) = open_read_entry(&state, OWNER, &meta.folder_handle_id, "data.bin").unwrap();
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
            for name in ["text.erm", "whole.bin"] {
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

    /// The in-memory recent list is what lets a plugin switch projects without
    /// another dialog: resuming clones the descriptor captured at consent time.
    #[test]
    fn session_recent_list_resumes_without_a_dialog() {
        let dir = temp_dir("session-resume");
        std::fs::write(dir.join("keep.erm"), "PROJECT").unwrap();
        let state = PluginFileState::default();
        let first = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let recent_id = first.id.clone().expect("pick returns an opaque recent id");

        let metas = recent_folder_metas(&state, OWNER);
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].id, recent_id);
        // Another plugin never sees this entry.
        assert!(recent_folder_metas(&state, OTHER).is_empty());

        let resumed = resume_folder(&state, OWNER, "session-b", &recent_id).unwrap().expect("resume");
        assert_ne!(resumed.folder_handle_id, first.folder_handle_id);
        assert_eq!(resumed.id.as_deref(), Some(recent_id.as_str()));
        assert_eq!(folder_read_text(&state, OWNER, &resumed.folder_handle_id, "keep.erm").unwrap(), "PROJECT");

        // The resumed handle belongs to the requesting workbench and is swept
        // with it, while the original stays usable.
        assert!(resume_folder(&state, OTHER, SESSION, &recent_id).unwrap().is_none());
        assert_eq!(close_session_folders(&state, OWNER, "session-b"), 1);
        assert_eq!(folder_read_text(&state, OWNER, &first.folder_handle_id, "keep.erm").unwrap(), "PROJECT");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Uninstalling drops the in-memory grants, so a reinstall cannot resume a
    /// folder the previous installation was allowed to use.
    #[test]
    fn uninstall_drops_session_grants() {
        let dir = temp_dir("session-uninstall");
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let recent_id = meta.id.clone().expect("recent id");

        crate::commands::plugin_file::folder::close_all_plugin_folders(&state, OWNER);
        assert!(recent_folder_metas(&state, OWNER).is_empty());
        assert!(resume_folder(&state, OWNER, SESSION, &recent_id).unwrap().is_none());
        assert!(folder_list(&state, OWNER, &meta.folder_handle_id, None, None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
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
        assert!(folder_read_text(&state, OWNER, &meta.folder_handle_id, "a.txt").is_err());
        assert!(folder_write_text(&state, OWNER, &meta.folder_handle_id, "b.txt", "y", true).is_err());
        assert!(close_folder(&state, OWNER, &meta.folder_handle_id).is_err());

        let _ = std::fs::remove_dir_all(&dir);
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
            let _ = folder_write_bytes(&state, OWNER, &meta.folder_handle_id, "chunk.bin", b"CHUNK", true);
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
        assert!(!replacement.join("hacked.erm").exists());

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

        // A reparse point inside the grant is reported by the handle-anchored
        // enumeration and then dropped by the walk: it is never returned as an
        // entry and never descended into.
        let state = PluginFileState::default();
        let meta = open_folder(&state, OWNER, &dir, SESSION, false).unwrap();
        let result = folder_list(&state, OWNER, &meta.folder_handle_id, None, None).unwrap();
        assert!(result.entries.iter().all(|entry| entry.relative_path != "link"), "reparse points are hidden");
        assert!(result.entries.iter().all(|entry| !entry.relative_path.starts_with("link/")), "and never crossed");

        let _ = std::fs::remove_dir_all(&link);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
