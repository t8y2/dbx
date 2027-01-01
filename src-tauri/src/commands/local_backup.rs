use std::{path::Path, sync::Arc};

use dbx_core::cloud_sync::{
    apply_sync_snapshot_with_selection, build_sync_snapshot_with_selection, describe_sync_snapshot, read_local_backup,
    write_local_backup, ApplySnapshotOptions, ApplySnapshotSummary, SyncExportOptions, SyncSelection, SyncSnapshot,
    SyncSnapshotCatalog,
};
use dbx_core::connection::AppState;
use dbx_core::storage::DesktopSettings;
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupExportSummary {
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBackupImportResult {
    pub editor_settings: Option<serde_json::Value>,
    pub desktop_settings: DesktopSettings,
    pub apply_summary: ApplySnapshotSummary,
}

#[tauri::command]
pub async fn local_backup_export(
    state: State<'_, Arc<AppState>>,
    path: String,
    editor_settings: Option<serde_json::Value>,
    secrets_passphrase: Option<String>,
    selection: SyncSelection,
) -> Result<LocalBackupExportSummary, String> {
    let include_secrets = selection.include_secrets;
    let snapshot = build_sync_snapshot_with_selection(
        &state.storage,
        env!("CARGO_PKG_VERSION"),
        editor_settings,
        SyncExportOptions {
            include_secrets,
            sync_passphrase: secrets_passphrase.as_deref(),
            include_ai_secrets: include_secrets,
            include_tunnel_secrets: include_secrets,
            include_plugin_secrets: include_secrets,
        },
        Some(&selection),
        Some(&state.plugins),
    )
    .await?;

    let bytes = tauri::async_runtime::spawn_blocking(move || write_local_backup(Path::new(&path), &snapshot))
        .await
        .map_err(|error| error.to_string())??;
    Ok(LocalBackupExportSummary { bytes })
}

#[tauri::command]
pub async fn local_backup_inspect(
    path: String,
    secrets_passphrase: Option<String>,
) -> Result<SyncSnapshotCatalog, String> {
    let snapshot = tauri::async_runtime::spawn_blocking(move || read_local_backup(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())??;
    describe_sync_snapshot(&snapshot, secrets_passphrase.as_deref())
}

#[tauri::command]
pub async fn local_backup_import(
    state: State<'_, Arc<AppState>>,
    path: String,
    secrets_passphrase: Option<String>,
    restore_secrets: bool,
    selection: SyncSelection,
) -> Result<LocalBackupImportResult, String> {
    let snapshot = tauri::async_runtime::spawn_blocking(move || read_local_backup(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())??;
    let apply_summary = apply_sync_snapshot_with_selection(
        &state.storage,
        &snapshot,
        ApplySnapshotOptions { secrets_passphrase: secrets_passphrase.as_deref(), restore_secrets },
        Some(&selection),
        Some(&state.plugins),
    )
    .await?;

    Ok(LocalBackupImportResult {
        editor_settings: state.storage.load_editor_settings().await?,
        desktop_settings: state.storage.load_desktop_settings().await?,
        apply_summary,
    })
}
