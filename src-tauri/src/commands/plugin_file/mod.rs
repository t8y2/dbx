//! Streaming local-file access for plugin workbench bridges.
//!
//! Plugin sandboxes run with an opaque origin, so they can neither read local
//! files dropped onto the window nor stream multi-gigabyte transfers through a
//! one-shot IPC. Handles are opened through this registry, and every path
//! enters it through a Rust-anchored consent channel — never a path string the
//! renderer merely claims:
//! - `plugin_file_pick_files` / `plugin_file_save_as` open the native dialog
//!   on the Rust side and return handles for exactly what the user picked;
//! - OS drops are captured by the native drag-drop pipeline
//!   ([`tauri::Builder::on_window_event`]) and registered per webview, and
//!   `plugin_file_open_dropped` only accepts paths that this webview actually
//!   received, consuming the grant on use; a dropped folder expands to the
//!   regular files it contains, so the plugin gets files, not the folder.
//!   Drop entries are lazily opened: the grant registers metadata only, and
//!   the fd exists just for the duration of each chunk read, so a folder of
//!   any practical size cannot exhaust the handle registry.
//!
//! Every handle is owned by the plugin that opened it: all operations carry the
//! caller's plugin id and are rejected unless it matches, and ids come from
//! uuid v4 so a malicious plugin cannot enumerate another plugin's handles.

use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use tauri::{Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use uuid::Uuid;

use super::connection::AppState;

/// Mirrors the bridge binary cap: one read/write chunk never exceeds it.
pub const MAX_CHUNK_BYTES: usize = 8 * 1024 * 1024;

/// Chunk size advertised to plugins for `beginSave` writes: comfortably below
/// the 2 MiB bridge payload limit after base64 inflation.
pub const SAVE_CHUNK_BYTES: usize = 1024 * 1024;

/// Folder reads above this size ask the user for confirmation first, instead
/// of silently loading a huge file into memory.
const LARGE_READ_CONFIRM_BYTES: u64 = 10 * 1024 * 1024;

/// Hard ceiling for one `folderReadText` response. The confirmation above asks
/// the user, but this bounds what a single IPC can return: a text response
/// crosses the bridge as one UTF-8 string, so a pathological file must fail
/// instead of exhausting the renderer — the same reasoning as the bounded
/// folder listing.
const MAX_FOLDER_TEXT_BYTES: u64 = 32 * 1024 * 1024;
/// Hard ceiling for one binary folder read. The response is base64 encoded
/// before it crosses the bridge, so keeping the raw bytes below 16 MiB bounds
/// both the decoded buffer and the larger response copy. Larger files should
/// be read through a future chunked-read API.
const MAX_FOLDER_BINARY_READ_BYTES: u64 = 16 * 1024 * 1024;

const MAX_OPEN_HANDLES: usize = 64;

/// A dropped folder expands to at most this many contained files. Entries are
/// metadata-only (no fd, no registry slot), so the cap only bounds the
/// synchronous expansion walk and the filedrop message size, not handles.
const MAX_DROP_FOLDER_FILES: usize = 2000;
/// Recursion guard for the folder expansion walk; deeper trees are ignored.
const MAX_DROP_FOLDER_DEPTH: usize = 8;
/// Total lazy drop entries alive at once, across plugins: metadata is cheap
/// but not free, and an unbounded session of large folder drops should fail
/// loudly at the door instead of growing forever.
const MAX_DROPPED_FILES: usize = 10_000;
/// A drop grant expires. Consent is anchored to the drop event: a path from a
/// drag that happened minutes ago must not open in a renderer that never saw
/// it. Generous enough for the immediate open flow, including slow
/// network-volume expansion.
const GRANT_TTL: Duration = Duration::from_secs(60);

struct OpenFile {
    file: File,
    write: bool,
    size: u64,
    owner: String,
}

/// A drop-granted file held as metadata only: opened just-in-time for each
/// chunk read, so it never occupies a slot in the 64-handle registry.
#[derive(Clone)]
struct DroppedFile {
    path: std::path::PathBuf,
    owner: String,
    /// Platform file identity (dev, ino) captured at registration. Reads
    /// fstat the opened file and refuse on mismatch, so a path that was
    /// swapped out after the drop cannot be read through the grant. `None`
    /// where the platform has no stable id.
    identity: Option<(u64, u64)>,
}

/// One outstanding drop grant: the OS delivered this path to the webview, and
/// the renderer may claim exactly one open attempt for it within the TTL.
struct DroppedGrant {
    path: String,
    granted_at: Instant,
}

/// Identity of the file a grant points at, from resolved (follows symlinks)
/// metadata — the same resolution a later read performs.
#[cfg(unix)]
fn file_identity(metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_metadata: &std::fs::Metadata) -> Option<(u64, u64)> {
    None
}

#[derive(Default)]
pub struct PluginFileState {
    handles: Mutex<HashMap<String, OpenFile>>,
    /// Drop-granted files waiting to be read. Metadata only: reads open the
    /// path on demand and never hold a persistent fd.
    dropped_files: Mutex<HashMap<String, DroppedFile>>,
    /// Local paths the native drag-drop pipeline delivered to each webview,
    /// waiting to be claimed by `plugin_file_open_dropped`. Registered only by
    /// the window-event hook (one grant per dropped path — file or folder),
    /// consumed on open; a claimed folder expands to its contained files.
    /// Grants expire (see `GRANT_TTL`): a drop authorizes the immediate open
    /// flow, not a renderer claim at any future time.
    dropped_paths: Mutex<HashMap<String, Vec<DroppedGrant>>>,
    /// Session-scoped directory handles opened via `plugin_file_pick_folder`:
    /// one opaque handle per native dialog consent, owner-gated, granting the
    /// plugin silent list/read/write within the canonical root without ever
    /// exposing the absolute path to the renderer.
    pub(crate) folders: Mutex<HashMap<String, folder::OpenFolder>>,
    /// In-flight chunked folder writes, keyed by plugin + grant + relative path.
    /// Each entry owns a staging descriptor until the upload finishes, so an
    /// export that never completes leaves the previous file untouched.
    pub(crate) folder_chunks: Mutex<HashMap<String, folder::ChunkUpload>>,
    /// Serialises reopening a persisted grant with revoking it. `openFolderRef`
    /// verifies the record and inserts a handle while holding this, and a
    /// revocation deletes the record and sweeps handles while holding it, so a
    /// revocation can never leave a usable handle behind — not even for a reopen
    /// that verified the record a moment before the user revoked it.
    pub(crate) recent_gate: Mutex<()>,
}

impl PluginFileState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the files the native drop pipeline just delivered to a webview.
    /// Expired grants for the same webview are retired on the way in.
    pub fn register_dropped_paths(&self, webview_label: &str, paths: Vec<String>) {
        if paths.is_empty() {
            return;
        }
        let now = Instant::now();
        if let Ok(mut dropped) = self.dropped_paths.lock() {
            let entries = dropped.entry(webview_label.to_string()).or_default();
            entries.retain(|grant| now.duration_since(grant.granted_at) <= GRANT_TTL);
            entries.extend(paths.into_iter().map(|path| DroppedGrant { path, granted_at: now }));
        }
    }

    /// Claims a dropped path for opening: one dropped path authorizes exactly
    /// one open attempt, in the webview that received it, within the grant
    /// TTL. A folder grant expands to several handles but is still one
    /// attempt.
    fn consume_dropped_path(&self, webview_label: &str, path: &str) -> bool {
        let Ok(mut dropped) = self.dropped_paths.lock() else {
            return false;
        };
        let Some(entries) = dropped.get_mut(webview_label) else {
            return false;
        };
        let now = Instant::now();
        if let Some(position) =
            entries.iter().position(|grant| grant.path == path && now.duration_since(grant.granted_at) <= GRANT_TTL)
        {
            entries.remove(position);
            if entries.is_empty() {
                dropped.remove(webview_label);
            }
            true
        } else {
            // Opportunistically retire whatever expired here, so stale grants
            // never outlive the page that earned them.
            entries.retain(|grant| now.duration_since(grant.granted_at) <= GRANT_TTL);
            if entries.is_empty() {
                dropped.remove(webview_label);
            }
            false
        }
    }

    /// Drops every outstanding grant for a webview. Called when the window is
    /// destroyed: a page that no longer exists must not leave authorization
    /// behind for a future renderer to claim.
    pub fn clear_dropped_paths(&self, webview_label: &str) {
        if let Ok(mut dropped) = self.dropped_paths.lock() {
            dropped.remove(webview_label);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginFileHandle {
    /// Opaque handle id, carried as a UUID string on the wire — the same
    /// convention as `downloadId`. It must never be a JSON number: ids are
    /// parsed as doubles in every JS layer, and a u64 loses precision above
    /// `Number.MAX_SAFE_INTEGER`, which silently corrupted ids and failed
    /// every bridge read/write with "unknown plugin file handle".
    handle_id: String,
    name: String,
    size: u64,
    content_type: String,
    write: bool,
    /// Only for files expanded out of a dropped folder: path relative to the
    /// dropped folder root, '/'-separated. Empty otherwise (dialog picks,
    /// top-level dropped files), and omitted from the JSON to keep the
    /// dialog-era payload shape unchanged.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    relative_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginFileReadChunk {
    data_base64: String,
    length: usize,
    eof: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginFileWriteResult {
    written: usize,
    next_offset: u64,
}

/// The wire result of one OS drop: which files were handed over, whether the
/// delivery was cut short by an expansion cap, and an id that groups the
/// entries of this drop together. `truncated` makes partial delivery a
/// protocol-level fact the plugin can surface, not a host-log footnote;
/// `dropId` gives cancellation and progress bookkeeping a grouping key.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFilesResult {
    drop_id: String,
    files: Vec<PluginFileHandle>,
    #[serde(default)]
    truncated: bool,
}

/// Content type is best-effort from the extension; plugins only use it for
/// display and dialog filters, so unknown types stay generic.
fn guess_content_type(path: &Path) -> String {
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or_default().to_ascii_lowercase();
    match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        "tar" => "application/x-tar",
        "mp3" => "audio/mpeg",
        "mp4" | "m4v" => "video/mp4",
        "sql" => "application/sql",
        "pem" | "key" => "application/x-pem-file",
        _ => "application/octet-stream",
    }
    .to_string()
}

mod drop;
mod folder;
mod registry;

use drop::open_dropped_plugin_files;
pub(crate) use folder::{close_all_plugin_folders, forget_recent_folders};
use folder::{
    close_folder, folder_inspect_editor_entry, folder_list, folder_write_bytes, folder_write_bytes_chunk,
    folder_write_editor_entry, folder_write_text, open_folder, FolderHandleMeta, FolderListResult,
};
pub use registry::close_all_plugin_files;
use registry::{
    close_plugin_file, open_plugin_file, open_read_handle_or_lazy, read_plugin_file_chunk, write_plugin_file_chunk,
};

#[tauri::command]
pub async fn plugin_file_open_dropped(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    plugin_id: String,
    paths: Vec<String>,
) -> DroppedFilesResult {
    // Folder expansion reads up to thousands of directory entries — latency
    // that reaches seconds on network volumes — so it must leave the main
    // thread instead of freezing the whole window mid-drop.
    let webview_label = webview.label().to_string();
    let expanded = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        open_dropped_plugin_files(state.inner(), &webview_label, &plugin_id, &paths)
    })
    .await;
    match expanded {
        Ok(result) => result,
        Err(error) => {
            log::error!("plugin_file_open_dropped expansion task failed: {error}");
            DroppedFilesResult { drop_id: Uuid::new_v4().to_string(), files: Vec::new(), truncated: false }
        }
    }
}

/// Opens the native open dialog on the Rust side and returns read handles for
/// exactly the files the user picked. The renderer never sees the paths and
/// cannot pass its own: user consent happens inside this command.
#[tauri::command]
pub async fn plugin_file_pick_files(
    app: tauri::AppHandle,
    state: State<'_, PluginFileState>,
    plugin_id: String,
    multiple: Option<bool>,
) -> Result<Vec<PluginFileHandle>, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    let picked = if multiple == Some(true) {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        app.dialog().file().pick_files(move |paths| {
            let _ = sender.send(paths);
        });
        receiver.await.map_err(|error| error.to_string())?
    } else {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        app.dialog().file().pick_file(move |path| {
            let _ = sender.send(path);
        });
        receiver.await.map_err(|error| error.to_string())?.map(|path| vec![path])
    };
    let mut handles = Vec::new();
    for path in picked.into_iter().flatten() {
        let Ok(path) = path.into_path() else { continue };
        match open_read_handle_or_lazy(&state, &plugin_id, &path) {
            Ok(handle) => handles.push(handle),
            Err(error) => log::warn!("plugin file pick: cannot open {}: {error}", path.display()),
        }
    }
    Ok(handles)
}

/// Opens the native save dialog on the Rust side and returns a write handle
/// for the path the user confirmed. The renderer only controls the suggested
/// file name: the dialog itself is the consent, and the path never round-trips
/// through renderer-controlled arguments.
#[tauri::command]
pub async fn plugin_file_save_as(
    app: tauri::AppHandle,
    state: State<'_, PluginFileState>,
    plugin_id: String,
    default_file_name: Option<String>,
) -> Result<Option<PluginFileHandle>, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    // The name comes from the plugin; keep it a bare file name.
    let file_name = default_file_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.rsplit(['/', '\\']).next().unwrap_or("download.bin").to_string());
    let mut dialog = app.dialog().file();
    if let Some(name) = &file_name {
        dialog = dialog.set_file_name(name);
    }
    let extension = file_name
        .as_deref()
        .and_then(|name| Path::new(name).extension())
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase());
    if let Some(extension) = &extension {
        dialog = dialog.add_filter(extension.to_ascii_uppercase(), &[extension.as_str()]);
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    dialog.save_file(move |path| {
        let _ = sender.send(path);
    });
    let chosen = receiver.await.map_err(|error| error.to_string())?;
    let Some(chosen) = chosen else { return Ok(None) };
    let path = chosen.into_path().map_err(|error| error.to_string())?;
    open_plugin_file(&state, &plugin_id, &path.to_string_lossy(), true).map(Some)
}

// Chunk IO (open+seek+read for lazy entries, 8 MiB reads, fsync on close)
// is disk latency, not bookkeeping — on network volumes a single chunk can
// take hundreds of milliseconds. These commands are async and run their body
// on the blocking pool so a streaming transfer never freezes the UI thread.
#[tauri::command]
pub async fn plugin_file_read(
    app: tauri::AppHandle,
    plugin_id: String,
    handle_id: String,
    offset: u64,
    length: Option<u32>,
) -> Result<PluginFileReadChunk, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        read_plugin_file_chunk(state.inner(), &plugin_id, &handle_id, offset, length)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_write(
    app: tauri::AppHandle,
    plugin_id: String,
    handle_id: String,
    offset: u64,
    data_base64: String,
) -> Result<PluginFileWriteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        write_plugin_file_chunk(state.inner(), &plugin_id, &handle_id, offset, &data_base64)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_close(app: tauri::AppHandle, plugin_id: String, handle_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        close_plugin_file(state.inner(), &plugin_id, &handle_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

// ──────────────────────────────────────────────────────────────────────────────
// Directory handle commands. These mirror the single-file handle model: the
// path enters the registry only through Rust-anchored native dialog consent
// (pick_folder), the renderer only ever sees an opaque folder_handle_id, and
// every subsequent list/read/write is owner-gated with a canonicalize-based
// escape check. Directory handles are scoped to the workbench session that
// opened them — no TTL — so the plugin can silently reload its project tree
// and auto-save edits without another dialog, and closing one workbench never
// revokes a sibling's grants.
// ──────────────────────────────────────────────────────────────────────────────

/// Opens the native folder picker and returns a directory handle for exactly
/// the folder the user selected. The renderer provides nothing beyond its
/// plugin id (and optionally an opaque recent-grant id to start in); the
/// consent is anchored inside this Rust-side dialog.
#[tauri::command]
pub async fn plugin_file_pick_folder(
    app: tauri::AppHandle,
    plugin_id: String,
    session_id: String,
    read_only: Option<bool>,
    default_ref: Option<String>,
) -> Result<Option<FolderHandleMeta>, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    if session_id.trim().is_empty() {
        return Err("workbench session id is required".to_string());
    }
    let data_dir = app.state::<Arc<AppState>>().inner().plugins.plugin_data_dir(&plugin_id);
    // The installation container carries the token that binds persisted grants
    // to this install; it disappears with an uninstall, grants do not.
    let install_dir = app.state::<Arc<AppState>>().inner().plugins.root_dir().join(&plugin_id);
    let mut dialog = app.dialog().file();
    // Start the native picker in the folder behind the supplied recent id;
    // unknown ids or missing directories fall back to the OS default.
    if let Some(reference) = default_ref.as_deref() {
        let state = app.state::<PluginFileState>();
        if let Some(record) = folder::find_recent_folder_for_picker(state.inner(), &data_dir, reference) {
            let directory = PathBuf::from(&record.path);
            if directory.is_dir() {
                dialog = dialog.set_directory(&directory);
            }
        }
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |path| {
        let _ = sender.send(path);
    });
    let Some(chosen) = receiver.await.map_err(|error| error.to_string())? else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|error| error.to_string())?;
    let read_only = read_only == Some(true);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = path.canonicalize().map_err(|error| format!("cannot resolve folder path: {error}"))?;
        let state = app.state::<PluginFileState>();
        let mut meta = open_folder(state.inner(), &plugin_id, &canonical, &session_id, read_only)?;
        // Persist the consent with the identity of the descriptor that was just
        // opened, not with a fresh lookup of the path: the recorded grant can
        // then only describe this directory object.
        let identity = folder::grant_identity(state.inner(), &plugin_id, &meta.folder_handle_id)?;
        let install_token = folder::install_token(&install_dir);
        // Hand back only the opaque id.
        meta.id = Some(folder::remember_recent_folder(
            state.inner(),
            &data_dir,
            &canonical,
            read_only,
            identity,
            install_token.as_deref(),
        ));
        Ok(meta)
    })
    .await
    .map_err(|error| error.to_string())?
    .map(Some)
}

/// Lists the project folders this plugin was previously granted, newest first.
/// Entries carry an opaque id and display name; the absolute path never leaves
/// the host.
#[tauri::command]
pub async fn plugin_file_recent_folders(
    state: State<'_, Arc<AppState>>,
    app: tauri::AppHandle,
    plugin_id: String,
) -> Result<Vec<folder::RecentFolderMeta>, String> {
    let data_dir = state.plugins.plugin_data_dir(&plugin_id);
    let install_dir = state.plugins.root_dir().join(&plugin_id);
    tauri::async_runtime::spawn_blocking(move || {
        let install_token = folder::install_token(&install_dir);
        let file_state = app.state::<PluginFileState>();
        folder::recent_folder_metas(file_state.inner(), &data_dir, install_token.as_deref())
    })
    .await
    .map_err(|error| error.to_string())
}

/// Revokes one persisted folder grant so it can never be reopened without a new
/// dialog, and releases the handles a running workbench opened through it. This
/// is the only way a user can withdraw consent without uninstalling the plugin,
/// so the settings surface lists saved grants with this action next to them.
#[tauri::command]
pub async fn plugin_file_forget_folder_grant(
    app: tauri::AppHandle,
    plugin_id: String,
    reference: String,
) -> Result<bool, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    let data_dir = app.state::<Arc<AppState>>().inner().plugins.plugin_data_dir(&plugin_id);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        folder::revoke_recent_folder(state.inner(), &data_dir, &plugin_id, &reference)
    })
    .await
    .map_err(|error| error.to_string())
}

/// Reopens a previously granted folder by opaque id without a dialog. Only ids
/// recorded for this plugin are accepted, so a renderer cannot use it to reach
/// arbitrary directories, and no path is ever part of the request.
#[tauri::command]
pub async fn plugin_file_open_folder_ref(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
    session_id: String,
    reference: String,
) -> Result<Option<folder::FolderHandleMeta>, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    if session_id.trim().is_empty() {
        return Err("workbench session id is required".to_string());
    }
    let data_dir = state.plugins.plugin_data_dir(&plugin_id);
    let install_dir = state.plugins.root_dir().join(&plugin_id);
    tauri::async_runtime::spawn_blocking(move || {
        let install_token = folder::install_token(&install_dir);
        let state = app.state::<PluginFileState>();
        // Verification and the handle insert share one critical section with
        // revocation, so a grant revoked from the settings surface cannot be
        // reopened by a request that arrived a moment earlier.
        folder::open_recent_folder(
            state.inner(),
            &data_dir,
            &plugin_id,
            &reference,
            &session_id,
            install_token.as_deref(),
        )
        .map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Releases every folder grant owned by one plugin. Called when its workbench
/// Releases every folder grant held by one workbench session. A plugin may run
/// several workbenches (tabs, docks, floating windows) at once; closing one
/// must not revoke the grants its siblings still use.
#[tauri::command]
pub async fn plugin_file_folder_close_session(
    app: tauri::AppHandle,
    plugin_id: String,
    session_id: String,
) -> Result<usize, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    if session_id.trim().is_empty() {
        return Err("workbench session id is required".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        Ok(folder::close_session_folders(state.inner(), &plugin_id, &session_id))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Releases every folder grant owned by one plugin. Reserved for plugin
/// stop/uninstall; individual workbench teardown uses
/// `plugin_file_folder_close_session` so siblings keep their grants.
#[tauri::command]
pub async fn plugin_file_folder_close_all(app: tauri::AppHandle, plugin_id: String) -> Result<usize, String> {
    if plugin_id.trim().is_empty() {
        return Err("plugin id is required".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        Ok(folder::close_all_plugin_folders(state.inner(), &plugin_id))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_list(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    sub_path: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<FolderListResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        folder_list(state.inner(), &plugin_id, &folder_handle_id, sub_path.as_deref(), extensions.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Native confirmation shown before a folder read above
/// `LARGE_READ_CONFIRM_BYTES`. Declining fails the call so the plugin can
/// surface a clear message instead of receiving a truncated payload.
async fn confirm_large_read(app: &tauri::AppHandle, relative_path: &str, size: u64) -> Result<(), String> {
    let message = format!(
        "The plugin wants to read \"{relative_path}\" ({:.1} MB).\n\nAllow this read?",
        size as f64 / (1024.0 * 1024.0)
    );
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(message)
        .title("Large file read")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Allow".to_string(), "Cancel".to_string()))
        .show(move |allowed| {
            let _ = sender.send(allowed);
        });
    if receiver.await.unwrap_or(false) {
        Ok(())
    } else {
        Err("user declined reading a large file".to_string())
    }
}

/// Opens the entry once and sizes it through that same descriptor, then enforces
/// the caller's hard ceiling and asks the user when it exceeds the confirmation
/// threshold.
///
/// Returning the descriptor is the point: the read that follows is applied to
/// the file that was checked, so a swap between sizing and reading cannot
/// substitute a much larger file for an approved read.
async fn open_folder_entry_gated(
    app: &tauri::AppHandle,
    plugin_id: &str,
    folder_handle_id: &str,
    relative_path: &str,
    hard_limit: Option<u64>,
    limit_error: &'static str,
) -> Result<(File, u64, folder::FolderLease), String> {
    let (file, size, lease) = {
        let app = app.clone();
        let plugin_id = plugin_id.to_string();
        let folder_handle_id = folder_handle_id.to_string();
        let relative_path = relative_path.to_string();
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<PluginFileState>();
            folder::open_read_entry(state.inner(), &plugin_id, &folder_handle_id, &relative_path)
                .map(|(file, meta, lease)| (file, meta.len(), lease))
        })
        .await
        .map_err(|error| error.to_string())??
    };
    // Refuse before prompting: a text response crosses the bridge as one string,
    // so files past the text ceiling are rejected instead of asking the user to
    // approve a read that cannot be delivered.
    if let Some(limit) = hard_limit {
        if size > limit {
            return Err(limit_error.to_string());
        }
    }
    if size > LARGE_READ_CONFIRM_BYTES {
        confirm_large_read(app, relative_path, size).await?;
    }
    Ok((file, size, lease))
}

#[tauri::command]
pub async fn plugin_file_folder_read_text(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
) -> Result<String, String> {
    let (file, size, lease) = open_folder_entry_gated(
        &app,
        &plugin_id,
        &folder_handle_id,
        &relative_path,
        Some(MAX_FOLDER_TEXT_BYTES),
        "text file exceeds the folder text read limit",
    )
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        folder::read_entry_text(file, size)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_read_binary(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
) -> Result<String, String> {
    // Keep the raw bytes below the response ceiling. The bridge response is a
    // single base64 string, so allowing an arbitrary confirmed file here would
    // allocate the whole binary plus its larger encoded copy in the host.
    let (file, size, lease) = open_folder_entry_gated(
        &app,
        &plugin_id,
        &folder_handle_id,
        &relative_path,
        Some(MAX_FOLDER_BINARY_READ_BYTES),
        "binary file exceeds the folder binary read limit",
    )
    .await?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        folder::read_entry_binary(file, size)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

/// A granted folder entry read for an editor tab.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntryEditor {
    /// Path of the descriptor that was read, for the tab title and the existing
    /// external-file save path.
    path: String,
    content: String,
    version: super::external_sql::ExternalSqlFileVersion,
    encoding: String,
}

/// Reads one entry of a granted folder for an editor tab.
///
/// The entry is opened relative to the granted directory handle and the text is
/// read from that descriptor, so an entry replaced after the check cannot change
/// what the tab shows. Handing the file to another application is deliberately
/// not offered: that hand-off can only carry a name, and the other process would
/// re-open it, which no descriptor-anchored check can prevent.
#[tauri::command]
pub async fn plugin_file_folder_open_entry(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
    max_size_bytes: Option<u64>,
    encoding: Option<String>,
) -> Result<FolderEntryEditor, String> {
    let limit = Some(max_size_bytes.unwrap_or_else(super::external_sql::max_editor_bytes));
    let (file, size, lease) = open_folder_entry_gated(
        &app,
        &plugin_id,
        &folder_handle_id,
        &relative_path,
        limit,
        "folder entry exceeds the editor read limit",
    )
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lease = lease;
        let path = folder::descriptor_path(&file)?;
        let metadata = file.metadata().map_err(|_| "cannot stat file".to_string())?;
        let bytes = folder::read_entry_binary(file, size)?;
        let (content, version, detected_encoding) =
            super::external_sql::verified_bytes_snapshot(&metadata, &bytes, encoding.as_deref())?;
        Ok(FolderEntryEditor {
            path: path.to_string_lossy().into_owned(),
            content,
            version,
            encoding: detected_encoding,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_write_text(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
    content: String,
    create: Option<bool>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        folder_write_text(
            state.inner(),
            &plugin_id,
            &folder_handle_id,
            &relative_path,
            &content,
            create.unwrap_or(true),
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_write_editor_entry(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
    content: String,
    encoding: Option<String>,
    expected_content_hash: Option<String>,
    expected_missing: bool,
) -> Result<super::external_sql::ExternalSqlFileWriteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        folder_write_editor_entry(
            state.inner(),
            &plugin_id,
            &folder_handle_id,
            &relative_path,
            &content,
            encoding.as_deref().unwrap_or("auto"),
            expected_content_hash.as_deref(),
            expected_missing,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_inspect_entry(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
) -> Result<super::external_sql::ExternalSqlFileStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        folder_inspect_editor_entry(state.inner(), &plugin_id, &folder_handle_id, &relative_path)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_write_binary(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
    relative_path: String,
    data_base64: String,
    create: Option<bool>,
    offset: Option<u64>,
    finish: Option<bool>,
) -> Result<(), String> {
    // One request matches the bridge validator and the documented 8 MiB base64
    // ceiling; larger files arrive as offset chunks.
    folder::check_folder_binary_payload(data_base64.len())?;
    // `finish` only means something together with `offset`: accepting one alone
    // would silently turn a malformed chunked request into a whole-file write.
    if offset.is_some() != finish.is_some() {
        return Err("chunked folder writes need both offset and finish".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|error| format!("invalid base64 payload: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        match offset {
            // Chunked writes are staged and only replace the destination when
            // the caller marks the last chunk, so a failed or abandoned export
            // never truncates the previous file.
            Some(offset) => {
                let finish = finish.ok_or_else(|| "chunked folder writes must set finish".to_string())?;
                folder_write_bytes_chunk(
                    state.inner(),
                    &plugin_id,
                    &folder_handle_id,
                    &relative_path,
                    &bytes,
                    create.unwrap_or(true),
                    offset,
                    finish,
                )
            }
            None => folder_write_bytes(
                state.inner(),
                &plugin_id,
                &folder_handle_id,
                &relative_path,
                &bytes,
                create.unwrap_or(true),
            ),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn plugin_file_folder_close(
    app: tauri::AppHandle,
    plugin_id: String,
    folder_handle_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<PluginFileState>();
        close_folder(state.inner(), &plugin_id, &folder_handle_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD as BASE64;

    const OWNER: &str = "io.dbx.sample";
    const OTHER: &str = "io.dbx.other";

    fn temp_file(name: &str, contents: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("dbx-plugin-file-{}-{name}", std::process::id()));
        std::fs::write(&path, contents).expect("write temp file");
        path
    }

    #[test]
    fn open_read_and_close_roundtrip() {
        let path = temp_file("roundtrip.bin", b"hello plugin bridge");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");
        assert_eq!(handle.size, 19);
        assert_eq!(handle.name, path.file_name().and_then(|value| value.to_str()).unwrap());
        assert!(!handle.write);
        assert_eq!(handle.content_type, "application/octet-stream");

        let chunk = read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 6, Some(6)).expect("read");
        assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"plugin");
        assert!(!chunk.eof);
        let tail = read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 13, Some(64)).expect("read tail");
        assert_eq!(BASE64.decode(tail.data_base64).unwrap(), b"bridge");
        assert!(tail.eof);

        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        assert!(read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, None).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn handles_reject_other_plugins() {
        let path = temp_file("ownership.bin", b"secret");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");

        let foreign_read = read_plugin_file_chunk(&state, OTHER, &handle.handle_id, 0, None).unwrap_err();
        assert_eq!(foreign_read, "unknown plugin file handle");
        let foreign_write =
            write_plugin_file_chunk(&state, OTHER, &handle.handle_id, 0, &BASE64.encode(b"x")).unwrap_err();
        assert_eq!(foreign_write, "unknown plugin file handle");
        let foreign_close = close_plugin_file(&state, OTHER, &handle.handle_id).unwrap_err();
        assert_eq!(foreign_close, "unknown plugin file handle");
        assert!(read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, None).is_ok());

        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn write_handle_truncates_and_persists() {
        let path = temp_file("write.bin", b"stale contents");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), true).expect("open write");
        assert!(handle.write);
        assert_eq!(handle.size, 0);
        assert!(
            read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, None).is_err(),
            "write handles reject reads"
        );

        let written =
            write_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, &BASE64.encode(b"fresh")).expect("write");
        assert_eq!(written.written, 5);
        assert_eq!(written.next_offset, 5);
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");

        assert_eq!(std::fs::read(&path).unwrap(), b"fresh");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn write_handle_can_target_a_file_that_does_not_exist_yet() {
        let path = std::env::temp_dir().join(format!("dbx-plugin-file-{}-new.bin", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), true).expect("open write");
        write_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, &BASE64.encode(b"data")).expect("write");
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        assert_eq!(std::fs::read(&path).unwrap(), b"data");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn rejects_directory_unknown_handles_and_missing_plugin_id() {
        let state = PluginFileState::new();
        let error =
            open_plugin_file(&state, OWNER, std::env::temp_dir().to_string_lossy().as_ref(), false).unwrap_err();
        assert!(error.contains("directory"));
        assert!(open_plugin_file(&state, "  ", std::env::temp_dir().to_string_lossy().as_ref(), false).is_err());
        assert!(read_plugin_file_chunk(&state, OWNER, "00000000-0000-4000-8000-000000000099", 0, None).is_err());
        assert!(close_plugin_file(&state, OWNER, "00000000-0000-4000-8000-000000000099").is_err());
    }

    #[test]
    fn read_rejects_offset_beyond_size() {
        let path = temp_file("bounds.bin", b"abc");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");
        assert!(read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 4, None).is_err());
        let at_end = read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 3, None).expect("read at eof");
        assert!(at_end.eof);
        assert_eq!(at_end.length, 0);
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn dropped_paths_gate_the_open_command() {
        let path = temp_file("dropped.bin", b"dropped");
        let state = PluginFileState::new();
        // A path the renderer merely claims is rejected.
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]).files;
        assert!(handles.is_empty(), "renderer-claimed paths get no handles");
        // A path granted to a DIFFERENT webview is rejected for this one.
        state.register_dropped_paths("other-window", vec![path.to_string_lossy().into_owned()]);
        assert!(open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()])
            .files
            .is_empty());
        // The granting webview can open exactly once.
        state.register_dropped_paths("main", vec![path.to_string_lossy().into_owned()]);
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]).files;
        assert_eq!(handles.len(), 1);
        assert_eq!(handles[0].relative_path, "", "a top-level dropped file carries no folder-relative path");
        let chunk = read_plugin_file_chunk(&state, OWNER, &handles[0].handle_id, 0, None).expect("read");
        assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"dropped");
        close_plugin_file(&state, OWNER, &handles[0].handle_id).expect("close");
        assert!(
            open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]).files.is_empty(),
            "the drop grant is consumed after one open"
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn dropped_folder_expands_to_its_files() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("nested/deeper")).expect("mkdir");
        std::fs::write(root.join("b.txt"), b"second").expect("write");
        std::fs::write(root.join("a.txt"), b"first").expect("write");
        std::fs::write(root.join("nested/c.txt"), b"third").expect("write");
        std::fs::write(root.join("nested/deeper/d.txt"), b"fourth").expect("write");
        // A symlink inside the dropped folder must not widen the grant: the
        // walk skips it, so nothing outside the folder is ever handed over.
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/hosts", root.join("link.txt")).expect("symlink");

        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let result = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]);
        let handles = &result.files;
        assert!(!result.truncated, "a small folder is delivered in full");
        let names: Vec<&str> = handles.iter().map(|handle| handle.name.as_str()).collect();
        assert_eq!(names, vec!["a.txt", "b.txt", "c.txt", "d.txt"], "sorted walk, symlinks skipped");
        // Nested entries carry their structure under the dropped folder's own
        // name, so plugins can rebuild the dragged tree and two identically
        // named files under different dropped roots stay distinguishable.
        let root_name = root.file_name().and_then(|value| value.to_str()).unwrap().to_string();
        let relatives: Vec<String> = handles.iter().map(|handle| handle.relative_path.clone()).collect();
        assert_eq!(
            relatives,
            vec![
                format!("{root_name}/a.txt"),
                format!("{root_name}/b.txt"),
                format!("{root_name}/nested/c.txt"),
                format!("{root_name}/nested/deeper/d.txt")
            ]
        );
        let chunk = read_plugin_file_chunk(&state, OWNER, &handles[0].handle_id, 0, None).expect("read");
        assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"first");
        for handle in handles {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dropped_entries_stream_reads_without_holding_handles() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-lazy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("mkdir");
        // More files than the eager handle registry could ever hold: laziness
        // is what makes a folder of this size deliverable at all.
        let file_count = MAX_OPEN_HANDLES + 20;
        for index in 0..file_count {
            std::fs::write(root.join(format!("part{index:03}.bin")), format!("payload-{index}")).expect("write");
        }
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]).files;
        assert_eq!(handles.len(), file_count, "metadata-only expansion is not bounded by the handle registry");
        assert_eq!(state.handles.lock().unwrap().len(), 0, "no fd is taken until a read happens");

        // Streaming: chunks read across separate calls land exactly where the
        // offsets say, with eof only on the tail.
        let target = handles.iter().find(|handle| handle.name == "part042.bin").expect("entry");
        let payload = "payload-42".to_string();
        let head = read_plugin_file_chunk(&state, OWNER, &target.handle_id, 0, Some(4)).expect("read head");
        assert_eq!(BASE64.decode(head.data_base64).unwrap(), b"payl");
        assert!(!head.eof);
        let tail = read_plugin_file_chunk(&state, OWNER, &target.handle_id, 4, Some(64)).expect("read tail");
        assert_eq!(BASE64.decode(tail.data_base64).unwrap(), &payload.as_bytes()[4..]);
        assert!(tail.eof, "a lazily-opened file reports eof at its true end");
        assert_eq!(state.handles.lock().unwrap().len(), 0, "the fd is released between reads");

        close_plugin_file(&state, OWNER, &target.handle_id).expect("close");
        assert!(
            read_plugin_file_chunk(&state, OWNER, &target.handle_id, 0, None).is_err(),
            "closed entry rejects reads"
        );
        for handle in &handles {
            let _ = close_plugin_file(&state, OWNER, &handle.handle_id);
        }
        assert_eq!(state.dropped_files.lock().unwrap().len(), 0, "close retires every metadata entry");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dropped_entry_reads_and_closes_reject_other_plugins() {
        let path = temp_file("lazy-owned.bin", b"secret");
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![path.to_string_lossy().into_owned()]);
        let handle = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]).files;
        assert_eq!(handle.len(), 1);
        let handle_id = handle[0].handle_id.clone();

        let foreign_read = read_plugin_file_chunk(&state, OTHER, &handle_id, 0, None).unwrap_err();
        assert_eq!(foreign_read, "unknown plugin file handle");
        let foreign_close = close_plugin_file(&state, OTHER, &handle_id).unwrap_err();
        assert_eq!(foreign_close, "unknown plugin file handle");
        assert!(
            read_plugin_file_chunk(&state, OWNER, &handle_id, 0, None).is_ok(),
            "the entry survives foreign probes"
        );

        close_plugin_file(&state, OWNER, &handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn dropped_folder_expansion_is_capped() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-folder-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("mkdir");
        for index in 0..(MAX_DROP_FOLDER_FILES + 8) {
            std::fs::write(root.join(format!("f{index:03}.txt")), b"x").expect("write");
        }
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let result = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]);
        assert_eq!(result.files.len(), MAX_DROP_FOLDER_FILES, "expansion stops at the cap");
        assert!(result.truncated, "partial delivery is visible on the wire, not just the host log");
        for handle in &result.files {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dropped_folder_alias_is_not_expanded_but_a_file_alias_reads() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-alias-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("real")).expect("mkdir");
        std::fs::write(root.join("real/inside.txt"), b"inside").expect("write");
        let outside_dir = std::env::temp_dir().join(format!("dbx-plugin-alias-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside_dir);
        std::fs::create_dir_all(&outside_dir).expect("mkdir");
        std::fs::write(outside_dir.join("secret.txt"), b"secret").expect("write");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_dir, root.join("alias")).expect("symlink");

        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]).files;
        // The folder-internal alias is skipped by the walk; nothing outside
        // the dropped folder is ever granted, even nested one level down.
        let names: Vec<&str> = handles.iter().map(|handle| handle.name.as_str()).collect();
        assert_eq!(names, vec!["inside.txt"], "internal alias never widens the grant");
        for handle in &handles {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }

        // A top-level alias to a folder is not expanded either.
        let mut top_grant = vec![outside_dir.to_string_lossy().into_owned()];
        #[cfg(unix)]
        {
            let alias_path = root.join("alias").to_string_lossy().into_owned();
            state.register_dropped_paths("main", vec![alias_path.clone()]);
            top_grant.push(alias_path);
        }
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &top_grant).files;
        assert!(
            !handles.iter().any(|handle| handle.name == "secret.txt"),
            "a dropped folder alias must not grant its target tree"
        );
        for handle in &handles {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }

        // A top-level alias to a FILE stays one bounded entry (unix only: it
        // is the platform where the alias scenario is testable).
        #[cfg(unix)]
        {
            let file_alias = root.join("file-alias.txt");
            std::os::unix::fs::symlink(root.join("real/inside.txt"), &file_alias).expect("symlink");
            state.register_dropped_paths("main", vec![file_alias.to_string_lossy().into_owned()]);
            let handles =
                open_dropped_plugin_files(&state, "main", OWNER, &[file_alias.to_string_lossy().into_owned()]).files;
            assert_eq!(handles.len(), 1, "a dropped file alias is one entry");
            let chunk =
                read_plugin_file_chunk(&state, OWNER, &handles[0].handle_id, 0, None).expect("read through alias");
            assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"inside");
            close_plugin_file(&state, OWNER, &handles[0].handle_id).expect("close");
        }

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn dropped_folder_depth_truncation_stops_the_walk() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-deep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let mut level = root.clone();
        for index in 0..(MAX_DROP_FOLDER_DEPTH + 3) {
            level = level.join(format!("d{index}"));
            std::fs::create_dir_all(&level).expect("mkdir");
            std::fs::write(level.join("f.txt"), b"x").expect("write");
        }
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let result = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]);
        // The walk enters directories at depths 1..=MAX_DROP_FOLDER_DEPTH, so
        // MAX-1 nested files are collected and everything below is cut off —
        // with the cutoff visible on the wire.
        assert_eq!(result.files.len(), MAX_DROP_FOLDER_DEPTH - 1, "the walk stops at the depth floor");
        assert!(result.truncated, "depth truncation is visible on the wire too");
        for handle in &result.files {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn close_all_sweeps_handles_and_drop_entries_by_owner() {
        let eager = temp_file("sweep-eager.bin", b"eager");
        let dropped = temp_file("sweep-dropped.bin", b"dropped");
        let state = PluginFileState::new();
        let eager_handle =
            open_plugin_file(&state, OWNER, eager.to_string_lossy().as_ref(), false).expect("open eager");
        state.register_dropped_paths("main", vec![dropped.to_string_lossy().into_owned()]);
        let drop_handle =
            open_dropped_plugin_files(&state, "main", OWNER, &[dropped.to_string_lossy().into_owned()]).files;
        assert_eq!(drop_handle.len(), 1);

        // Another plugin's entries must survive the sweep.
        let other_file = temp_file("sweep-other.bin", b"other");
        let other_handle =
            open_plugin_file(&state, OTHER, other_file.to_string_lossy().as_ref(), false).expect("open other");

        let closed = close_all_plugin_files(&state, OWNER);
        assert_eq!(closed, 2, "one eager handle plus one drop entry");
        assert!(read_plugin_file_chunk(&state, OWNER, &eager_handle.handle_id, 0, None).is_err());
        assert!(read_plugin_file_chunk(&state, OWNER, &drop_handle[0].handle_id, 0, None).is_err());
        assert!(
            read_plugin_file_chunk(&state, OTHER, &other_handle.handle_id, 0, None).is_ok(),
            "other plugins are untouched"
        );

        assert_eq!(close_all_plugin_files(&state, OWNER), 0, "a second sweep finds nothing");
        close_plugin_file(&state, OTHER, &other_handle.handle_id).expect("close other");
        for path in [eager, dropped, other_file] {
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn a_mixed_drop_delivers_every_openable_path() {
        let folder = std::env::temp_dir().join(format!("dbx-plugin-mixed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).expect("mkdir");
        std::fs::write(folder.join("in.txt"), b"in").expect("write");
        let file = temp_file("mixed.bin", b"single");
        let stale = std::env::temp_dir().join(format!("dbx-plugin-gone-{}.bin", std::process::id()));

        let state = PluginFileState::new();
        state.register_dropped_paths(
            "main",
            vec![
                file.to_string_lossy().into_owned(),
                folder.to_string_lossy().into_owned(),
                stale.to_string_lossy().into_owned(),
            ],
        );
        let handles = open_dropped_plugin_files(
            &state,
            "main",
            OWNER,
            &[
                file.to_string_lossy().into_owned(),
                folder.to_string_lossy().into_owned(),
                stale.to_string_lossy().into_owned(),
            ],
        )
        .files;
        let names: Vec<&str> = handles.iter().map(|handle| handle.name.as_str()).collect();
        assert!(
            names.len() == 2 && names[0].ends_with("mixed.bin") && names[1] == "in.txt",
            "the stale path is skipped, the rest delivered: {names:?}"
        );
        for handle in &handles {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }
        let _ = std::fs::remove_file(file);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn pick_falls_back_to_lazy_entries_when_the_handle_registry_is_full() {
        let state = PluginFileState::new();
        // Fill the shared eager registry to its cap with another plugin's
        // handles: a big pick in this state must still deliver every file.
        for index in 0..MAX_OPEN_HANDLES {
            let filler = temp_file(&format!("filler{index}.bin"), b"f");
            let handle =
                open_plugin_file(&state, OTHER, filler.to_string_lossy().as_ref(), false).expect("fill registry");
            drop(handle);
            let _ = std::fs::remove_file(filler);
        }
        let picked = temp_file("over-quota.bin", b"picked");
        let handle = open_read_handle_or_lazy(&state, OWNER, &picked).expect("deliver despite full registry");
        assert_eq!(state.handles.lock().unwrap().len(), MAX_OPEN_HANDLES, "no eager slot was taken");
        let chunk = read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, None).expect("read the lazy entry");
        assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"picked");
        assert_eq!(handle.relative_path, "", "dialog picks carry no folder-relative path");
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(picked);
    }

    #[test]
    fn cleared_grants_cannot_be_claimed_afterwards() {
        let path = temp_file("grant-clear.bin", b"x");
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![path.to_string_lossy().into_owned()]);
        // Window destruction retires the webview's outstanding grants: a
        // later renderer must not be able to claim a pre-reload drop.
        state.clear_dropped_paths("main");
        let result = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]);
        assert!(result.files.is_empty(), "retired grants mint no handles");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn expired_grants_cannot_be_claimed() {
        let path = temp_file("grant-ttl.bin", b"x");
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![path.to_string_lossy().into_owned()]);
        // Backdate the grant past the TTL, as if the drag happened a minute ago.
        {
            let mut dropped = state.dropped_paths.lock().unwrap();
            let entries = dropped.get_mut("main").expect("grant entries");
            for grant in entries.iter_mut() {
                grant.granted_at = Instant::now() - (GRANT_TTL + Duration::from_secs(1));
            }
        }
        let result = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]);
        assert!(result.files.is_empty(), "an expired grant mints no handles");
        // The consume attempt also retired the expired entry outright.
        assert!(state.dropped_paths.lock().unwrap().get("main").is_none());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn a_swapped_out_file_is_refused_at_read_time() {
        let path = temp_file("toctou.bin", b"original");
        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![path.to_string_lossy().into_owned()]);
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[path.to_string_lossy().into_owned()]).files;
        assert_eq!(handles.len(), 1);

        // Replace the file at the same path with a NEW file: the grant pinned
        // the ORIGINAL file. The successor is created as a sibling while the
        // original still exists and renamed over it, which pins a different
        // inode — a delete-then-recreate can silently reuse the just-freed
        // inode number and read as the same file. (An in-place rewrite keeps
        // the inode and is correctly still readable.)
        let swapped = path.with_extension("swapped");
        std::fs::write(&swapped, b"swapped").expect("write successor");
        std::fs::rename(&swapped, &path).expect("swap");
        let error = read_plugin_file_chunk(&state, OWNER, &handles[0].handle_id, 0, None).unwrap_err();
        #[cfg(unix)]
        assert_eq!(error, "file changed since the drop was granted", "{error}");
        #[cfg(not(unix))]
        let _ = error;

        close_plugin_file(&state, OWNER, &handles[0].handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn dropped_folder_walk_skips_dotfiles() {
        let root = std::env::temp_dir().join(format!("dbx-plugin-dotfiles-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git/objects/ab")).expect("mkdir");
        std::fs::write(root.join(".git/objects/ab/cd"), b"git").expect("write");
        std::fs::write(root.join(".hidden"), b"dot").expect("write");
        std::fs::write(root.join("visible.txt"), b"seen").expect("write");

        let state = PluginFileState::new();
        state.register_dropped_paths("main", vec![root.to_string_lossy().into_owned()]);
        let handles = open_dropped_plugin_files(&state, "main", OWNER, &[root.to_string_lossy().into_owned()]).files;
        let names: Vec<&str> = handles.iter().map(|handle| handle.name.as_str()).collect();
        assert_eq!(names, vec!["visible.txt"], "dotfiles and dot-directories are not user payload");
        for handle in &handles {
            close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn content_type_is_guessed_from_extension() {
        let mut path = temp_file("ctype.svg", b"<svg/>");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");
        assert_eq!(handle.content_type, "image/svg+xml");
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(&path);

        path.set_extension("weird");
        std::fs::write(&path, b"x").unwrap();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");
        assert_eq!(handle.content_type, "application/octet-stream");
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn handle_id_follows_the_uuid_string_wire_convention() {
        // Handle ids ride the bridge as opaque strings, same as downloadId.
        // The old wire format serialized a u64 JSON number: ids above
        // Number.MAX_SAFE_INTEGER were rounded by every JS layer, so the host
        // looked a fresh handle up under a different key and failed every
        // read/write with "unknown plugin file handle".
        let path = temp_file("wire-uuid.bin", b"payload");
        let state = PluginFileState::new();
        let handle = open_plugin_file(&state, OWNER, path.to_string_lossy().as_ref(), false).expect("open");
        let wire_json = serde_json::to_string(&handle.handle_id).expect("serialize id");
        assert_eq!(wire_json, format!("\"{}\"", handle.handle_id), "the wire id is a JSON string, never a number");
        let parsed = uuid::Uuid::parse_str(&handle.handle_id).expect("id parses as uuid, like downloadId");
        assert_eq!(parsed.to_string(), handle.handle_id);

        // The exact string the host sent back must hit the same registry key.
        let chunk = read_plugin_file_chunk(&state, OWNER, &handle.handle_id, 0, None).expect("read via wire id");
        assert_eq!(BASE64.decode(chunk.data_base64).unwrap(), b"payload");
        close_plugin_file(&state, OWNER, &handle.handle_id).expect("close");
        let _ = std::fs::remove_file(path);
    }
}
