use std::sync::Arc;

use dbx_core::cloud_sync::{
    apply_file_sync_snapshot, apply_sync_snapshot_with_selection, build_file_sync_snapshot,
    build_sync_snapshot_with_selection, describe_file_sync_snapshot, describe_local_sync_state, describe_sync_snapshot,
    finalize_snippet_migration, forget_s3_secret, forget_snippet_passphrase, forget_snippet_token,
    forget_webdav_password, forget_webdav_sync_secrets_passphrase as core_forget_webdav_sync_secrets_passphrase,
    resolve_s3_secret, resolve_snippet_passphrase, resolve_snippet_token, resolve_webdav_password,
    resolve_webdav_sync_secrets_passphrase, retry_pending_snippet_cleanup, s3_saved_secret_status, save_s3_secret,
    save_snippet_passphrase, save_snippet_sync_id_for_instance as core_save_snippet_sync_id, save_snippet_token,
    save_webdav_password, save_webdav_sync_secrets_preference as core_save_webdav_sync_secrets_preference,
    snippet_saved_passphrase_status, snippet_saved_token_status,
    snippet_sync_settings_for_instance as core_snippet_sync_settings, webdav_saved_password_status,
    webdav_sync_secrets_status as core_webdav_sync_secrets_status, ApplySnapshotOptions, ApplySnapshotSummary,
    S3Client, S3Config, S3SecretStatus, S3SyncSummary, SnippetPassphraseStatus, SnippetProvider, SnippetSyncClient,
    SnippetSyncConfig, SnippetSyncSettings, SnippetSyncSummary, SnippetTokenStatus, SyncExportOptions, SyncSelection,
    SyncSnapshotCatalog, WebDavClient, WebDavConfig, WebDavPasswordStatus, WebDavSqlRevision, WebDavSyncSecretsStatus,
    WebDavSyncSummary,
};
use dbx_core::storage::DesktopSettings;
use dbx_core::storage::{CredentialResetFailure, CredentialResetPreparation, CredentialResetReport};
use dbx_core::storage::{MigrationPreflight, MigrationReport};
use serde::{Deserialize, Serialize};
use tauri::State;

use dbx_core::connection::AppState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavDownloadResult {
    pub summary: WebDavSyncSummary,
    pub editor_settings: Option<serde_json::Value>,
    pub desktop_settings: DesktopSettings,
    pub apply_summary: ApplySnapshotSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3DownloadResult {
    pub summary: S3SyncSummary,
    pub editor_settings: Option<serde_json::Value>,
    pub desktop_settings: DesktopSettings,
    pub apply_summary: ApplySnapshotSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetDownloadResult {
    pub summary: SnippetSyncSummary,
    pub editor_settings: Option<serde_json::Value>,
    pub desktop_settings: DesktopSettings,
    pub apply_summary: ApplySnapshotSummary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMigrationStatus {
    #[serde(flatten)]
    status: MigrationPreflight,
    temporary_workspace: bool,
}

#[tauri::command]
pub async fn migration_status(
    state: State<'_, Arc<AppState>>,
    gate: State<'_, Arc<crate::migration_gate::MigrationGate>>,
    retry: Option<bool>,
) -> Result<DesktopMigrationStatus, String> {
    let result = if retry.unwrap_or(false) {
        state.storage.retry_data_migration_inspection().await
    } else {
        state.storage.inspect_data_migration().await
    };
    // Restoring the original key must release the native gate too, not just
    // hide the frontend recovery screen.
    gate.set_ready(result.as_ref().is_ok_and(|status| status.is_ready()));
    result.map(|status| DesktopMigrationStatus { status, temporary_workspace: crate::temporary_workspace::active() })
}

#[tauri::command]
pub async fn migration_start(
    state: State<'_, Arc<AppState>>,
    gate: State<'_, Arc<crate::migration_gate::MigrationGate>>,
) -> Result<MigrationReport, String> {
    gate.set_ready(false);
    let result = state.storage.start_data_migration().await;
    let ready = state.storage.inspect_data_migration().await.map(|status| status.is_ready()).unwrap_or(false);
    gate.set_ready(ready);
    result
}

#[tauri::command]
pub async fn migration_retry(
    state: State<'_, Arc<AppState>>,
    gate: State<'_, Arc<crate::migration_gate::MigrationGate>>,
) -> Result<MigrationReport, String> {
    migration_start(state, gate).await
}

#[tauri::command]
pub async fn migration_cleanup_backups(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.storage.cleanup_migration_backups().await
}

#[tauri::command]
pub async fn migration_prepare_credential_reset(
    state: State<'_, Arc<AppState>>,
) -> Result<CredentialResetPreparation, CredentialResetFailure> {
    state.storage.prepare_credential_reset().await
}

#[tauri::command]
pub async fn migration_reset_credentials(
    state: State<'_, Arc<AppState>>,
    gate: State<'_, Arc<crate::migration_gate::MigrationGate>>,
    confirmation_token: String,
    confirmed: bool,
) -> Result<CredentialResetReport, CredentialResetFailure> {
    gate.set_ready(false);
    let result = state.storage.reset_credentials(confirmation_token, confirmed).await;
    // A successful reset still needs the regular startup initialization. The
    // frontend's subsequent status check drives the existing startup flow.
    result
}

#[tauri::command]
pub async fn webdav_sync_test(state: State<'_, Arc<AppState>>, mut config: WebDavConfig) -> Result<(), String> {
    resolve_webdav_password(&state.storage, &mut config).await?;
    WebDavClient::new(config).test().await
}

#[tauri::command]
pub async fn webdav_password_status(
    state: State<'_, Arc<AppState>>,
    config: WebDavConfig,
) -> Result<WebDavPasswordStatus, String> {
    webdav_saved_password_status(&state.storage, &config).await
}

#[tauri::command]
pub async fn save_webdav_saved_password(
    state: State<'_, Arc<AppState>>,
    config: WebDavConfig,
    password: String,
) -> Result<(), String> {
    save_webdav_password(&state.storage, &config, &password).await
}

#[tauri::command]
pub async fn forget_webdav_saved_password(state: State<'_, Arc<AppState>>, config: WebDavConfig) -> Result<(), String> {
    forget_webdav_password(&state.storage, &config).await
}

#[tauri::command]
pub async fn webdav_sync_secrets_status(state: State<'_, Arc<AppState>>) -> Result<WebDavSyncSecretsStatus, String> {
    core_webdav_sync_secrets_status(&state.storage).await
}

#[tauri::command]
pub async fn save_webdav_sync_secrets_preference(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
    passphrase: Option<String>,
) -> Result<(), String> {
    core_save_webdav_sync_secrets_preference(&state.storage, enabled, passphrase.as_deref()).await
}

#[tauri::command]
pub async fn forget_webdav_sync_secrets_passphrase(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    core_forget_webdav_sync_secrets_passphrase(&state.storage).await
}

#[tauri::command]
pub async fn webdav_sync_upload(
    state: State<'_, Arc<AppState>>,
    mut config: WebDavConfig,
    sql_library_revision: Option<WebDavSqlRevision>,
    editor_settings: Option<serde_json::Value>,
    secrets_passphrase: Option<String>,
    include_secrets: bool,
    selection: Option<SyncSelection>,
) -> Result<WebDavSyncSummary, String> {
    resolve_webdav_password(&state.storage, &mut config).await?;
    let snapshot = build_file_sync_snapshot(
        &state.storage,
        env!("CARGO_PKG_VERSION"),
        editor_settings,
        secrets_passphrase.as_deref(),
        include_secrets,
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    WebDavClient::upload_snapshot(config, &snapshot, sql_library_revision.as_ref()).await
}

#[tauri::command]
pub async fn webdav_sync_download(
    state: State<'_, Arc<AppState>>,
    mut config: WebDavConfig,
    sql_library_revision: Option<WebDavSqlRevision>,
    secrets_passphrase: Option<String>,
    restore_secrets: bool,
    selection: Option<SyncSelection>,
) -> Result<WebDavDownloadResult, String> {
    resolve_webdav_password(&state.storage, &mut config).await?;
    let (snapshot, summary) =
        WebDavClient::download_snapshot(config, sql_library_revision.as_ref(), selection.as_ref()).await?;
    let apply_summary = apply_file_sync_snapshot(
        &state.storage,
        &snapshot,
        secrets_passphrase.as_deref(),
        restore_secrets,
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    Ok(WebDavDownloadResult {
        summary,
        editor_settings: state.storage.load_editor_settings().await?,
        desktop_settings: state.storage.load_desktop_settings().await?,
        apply_summary,
    })
}

#[tauri::command]
pub async fn cloud_sync_local_catalog(
    state: State<'_, Arc<AppState>>,
    editor_settings: Option<serde_json::Value>,
) -> Result<SyncSnapshotCatalog, String> {
    describe_local_sync_state(&state.storage, editor_settings, Some(&state.plugins)).await
}

#[tauri::command]
pub async fn webdav_sync_inspect(
    state: State<'_, Arc<AppState>>,
    mut config: WebDavConfig,
    sql_library: Option<bool>,
    secrets_passphrase: Option<String>,
) -> Result<SyncSnapshotCatalog, String> {
    resolve_webdav_password(&state.storage, &mut config).await?;
    if sql_library == Some(true) {
        return WebDavClient::inspect_sql_library(config).await;
    }
    let (snapshot, _) = WebDavClient::new(config).get_snapshot().await?;
    describe_file_sync_snapshot(&state.storage, &snapshot, secrets_passphrase.as_deref()).await
}

#[tauri::command]
pub async fn s3_sync_test(state: State<'_, Arc<AppState>>, mut config: S3Config) -> Result<(), String> {
    resolve_s3_secret(&state.storage, &mut config).await?;
    S3Client::new(config)?.test().await
}

#[tauri::command]
pub async fn s3_secret_status(state: State<'_, Arc<AppState>>, config: S3Config) -> Result<S3SecretStatus, String> {
    s3_saved_secret_status(&state.storage, &config).await
}

#[tauri::command]
pub async fn save_s3_saved_secret(
    state: State<'_, Arc<AppState>>,
    config: S3Config,
    secret_access_key: String,
) -> Result<(), String> {
    save_s3_secret(&state.storage, &config, &secret_access_key).await
}

#[tauri::command]
pub async fn forget_s3_saved_secret(state: State<'_, Arc<AppState>>, config: S3Config) -> Result<(), String> {
    forget_s3_secret(&state.storage, &config).await
}

#[tauri::command]
pub async fn s3_sync_upload(
    state: State<'_, Arc<AppState>>,
    mut config: S3Config,
    editor_settings: Option<serde_json::Value>,
    secrets_passphrase: Option<String>,
    include_secrets: bool,
    selection: Option<SyncSelection>,
) -> Result<S3SyncSummary, String> {
    resolve_s3_secret(&state.storage, &mut config).await?;
    let client = S3Client::new(config)?;
    let snapshot = build_file_sync_snapshot(
        &state.storage,
        env!("CARGO_PKG_VERSION"),
        editor_settings,
        secrets_passphrase.as_deref(),
        include_secrets,
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    client.put_snapshot(&snapshot).await
}

#[tauri::command]
pub async fn s3_sync_download(
    state: State<'_, Arc<AppState>>,
    mut config: S3Config,
    secrets_passphrase: Option<String>,
    restore_secrets: bool,
    selection: Option<SyncSelection>,
) -> Result<S3DownloadResult, String> {
    resolve_s3_secret(&state.storage, &mut config).await?;
    let (snapshot, summary) = S3Client::new(config)?.get_snapshot().await?;
    let apply_summary = apply_file_sync_snapshot(
        &state.storage,
        &snapshot,
        secrets_passphrase.as_deref(),
        restore_secrets,
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    Ok(S3DownloadResult {
        summary,
        editor_settings: state.storage.load_editor_settings().await?,
        desktop_settings: state.storage.load_desktop_settings().await?,
        apply_summary,
    })
}

#[tauri::command]
pub async fn s3_sync_inspect(
    state: State<'_, Arc<AppState>>,
    mut config: S3Config,
    secrets_passphrase: Option<String>,
) -> Result<SyncSnapshotCatalog, String> {
    resolve_s3_secret(&state.storage, &mut config).await?;
    let (snapshot, _) = S3Client::new(config)?.get_snapshot().await?;
    describe_file_sync_snapshot(&state.storage, &snapshot, secrets_passphrase.as_deref()).await
}

#[tauri::command]
pub async fn snippet_sync_test(state: State<'_, Arc<AppState>>, mut config: SnippetSyncConfig) -> Result<(), String> {
    resolve_snippet_token(&state.storage, &mut config).await?;
    SnippetSyncClient::new(config)?.test().await
}

#[tauri::command]
pub async fn snippet_token_status(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
) -> Result<SnippetTokenStatus, String> {
    snippet_saved_token_status(&state.storage, &config).await
}

#[tauri::command]
pub async fn save_snippet_saved_token(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
    token: String,
) -> Result<(), String> {
    save_snippet_token(&state.storage, &config, &token).await
}

#[tauri::command]
pub async fn forget_snippet_saved_token(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
) -> Result<(), String> {
    forget_snippet_token(&state.storage, &config).await
}

#[tauri::command]
pub async fn snippet_passphrase_status(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
) -> Result<SnippetPassphraseStatus, String> {
    snippet_saved_passphrase_status(&state.storage, &config).await
}

#[tauri::command]
pub async fn save_snippet_saved_passphrase(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
    passphrase: String,
) -> Result<(), String> {
    save_snippet_passphrase(&state.storage, &config, &passphrase).await
}

#[tauri::command]
pub async fn forget_snippet_saved_passphrase(
    state: State<'_, Arc<AppState>>,
    config: SnippetSyncConfig,
) -> Result<(), String> {
    forget_snippet_passphrase(&state.storage, &config).await
}

#[tauri::command]
pub async fn snippet_sync_settings(
    state: State<'_, Arc<AppState>>,
    provider: SnippetProvider,
    instance_url: Option<String>,
) -> Result<SnippetSyncSettings, String> {
    core_snippet_sync_settings(&state.storage, provider, instance_url.as_deref()).await
}

#[tauri::command]
pub async fn save_snippet_sync_id(
    state: State<'_, Arc<AppState>>,
    provider: SnippetProvider,
    instance_url: Option<String>,
    snippet_id: Option<String>,
) -> Result<(), String> {
    core_save_snippet_sync_id(&state.storage, provider, instance_url.as_deref(), snippet_id.as_deref()).await
}

#[tauri::command]
pub async fn initialize_snippet_sync_id(
    state: State<'_, Arc<AppState>>,
    provider: SnippetProvider,
    instance_url: Option<String>,
    snippet_id: String,
) -> Result<bool, String> {
    dbx_core::cloud_sync::initialize_snippet_sync_id_for_instance(
        &state.storage,
        provider,
        instance_url.as_deref(),
        &snippet_id,
    )
    .await
}

#[tauri::command]
pub async fn retry_snippet_legacy_cleanup(
    state: State<'_, Arc<AppState>>,
    mut config: SnippetSyncConfig,
    expected_legacy_id: Option<String>,
) -> Result<SnippetSyncSettings, String> {
    resolve_snippet_token(&state.storage, &mut config).await?;
    let provider = config.provider;
    let client = SnippetSyncClient::new(config)?;
    retry_pending_snippet_cleanup(&state.storage, provider, &client, expected_legacy_id.as_deref()).await
}

#[tauri::command]
pub async fn snippet_sync_upload(
    state: State<'_, Arc<AppState>>,
    mut config: SnippetSyncConfig,
    editor_settings: Option<serde_json::Value>,
    snippet_passphrase: Option<String>,
    include_secrets: bool,
    secrets_passphrase: Option<String>,
    selection: Option<SyncSelection>,
    expected_remote_content_hash: Option<String>,
    automatic: Option<bool>,
) -> Result<SnippetSyncSummary, String> {
    let migration_source = config.migration_source(&state.storage).await?;
    resolve_snippet_token(&state.storage, &mut config).await?;
    let snippet_passphrase = resolve_snippet_passphrase(&state.storage, &config, snippet_passphrase.as_deref()).await?;
    let secrets_passphrase =
        config.upload_secrets_passphrase(secrets_passphrase.as_deref(), include_secrets, automatic.unwrap_or(false))?;
    let snapshot = build_sync_snapshot_with_selection(
        &state.storage,
        env!("CARGO_PKG_VERSION"),
        editor_settings,
        SyncExportOptions {
            include_secrets,
            sync_passphrase: secrets_passphrase.filter(|_| include_secrets),
            include_ai_secrets: include_secrets,
            include_tunnel_secrets: include_secrets,
            include_plugin_secrets: include_secrets,
        },
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    let client = SnippetSyncClient::new(config)?;
    let mut summary = client
        .put_snapshot_guarded(
            &snapshot,
            snippet_passphrase.as_deref(),
            secrets_passphrase,
            expected_remote_content_hash.as_deref(),
            automatic.unwrap_or(false),
        )
        .await?;
    finalize_snippet_migration(&state.storage, &client, &mut summary, migration_source.as_deref()).await?;
    Ok(summary)
}

#[tauri::command]
pub async fn snippet_sync_download(
    state: State<'_, Arc<AppState>>,
    mut config: SnippetSyncConfig,
    snippet_passphrase: Option<String>,
    restore_secrets: bool,
    secrets_passphrase: Option<String>,
    selection: Option<SyncSelection>,
) -> Result<SnippetDownloadResult, String> {
    resolve_snippet_token(&state.storage, &mut config).await?;
    let snippet_passphrase = resolve_snippet_passphrase(&state.storage, &config, snippet_passphrase.as_deref()).await?;
    let (snapshot, summary) = SnippetSyncClient::new(config)?.get_snapshot(snippet_passphrase.as_deref()).await?;
    let apply_summary = apply_sync_snapshot_with_selection(
        &state.storage,
        &snapshot,
        ApplySnapshotOptions { secrets_passphrase: secrets_passphrase.as_deref(), restore_secrets },
        selection.as_ref(),
        Some(&state.plugins),
    )
    .await?;
    Ok(SnippetDownloadResult {
        summary,
        editor_settings: state.storage.load_editor_settings().await?,
        desktop_settings: state.storage.load_desktop_settings().await?,
        apply_summary,
    })
}

#[tauri::command]
pub async fn snippet_sync_inspect(
    state: State<'_, Arc<AppState>>,
    mut config: SnippetSyncConfig,
    snippet_passphrase: Option<String>,
    secrets_passphrase: Option<String>,
) -> Result<SyncSnapshotCatalog, String> {
    resolve_snippet_token(&state.storage, &mut config).await?;
    let snippet_passphrase = resolve_snippet_passphrase(&state.storage, &config, snippet_passphrase.as_deref()).await?;
    let (snapshot, _) = SnippetSyncClient::new(config)?.get_snapshot(snippet_passphrase.as_deref()).await?;
    let explicit = secrets_passphrase.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let saved = if explicit.is_none() { resolve_webdav_sync_secrets_passphrase(&state.storage).await? } else { None };
    describe_sync_snapshot(&snapshot, explicit.or(saved.as_deref()))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use dbx_core::cloud_sync::SnippetProvider;
    use tauri::Manager;

    use super::AppState;

    #[tokio::test]
    async fn snippet_settings_surfaces_pending_cleanup_after_restart() {
        let dir = std::env::temp_dir().join(format!("dbx-tauri-snippet-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("storage.db");
        let storage = dbx_core::persistence::test_storage::open(&db).await.unwrap();
        storage
            .save_snippet_migration_state("github", "replacement-id", "legacy-id", "content-hash", None)
            .await
            .unwrap();
        drop(storage);

        let storage = dbx_core::persistence::test_storage::open(&db).await.unwrap();
        let app_state = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let app = tauri::test::mock_app();
        app.manage(app_state);
        let state: tauri::State<'_, Arc<AppState>> = app.state();
        let settings = super::snippet_sync_settings(state, SnippetProvider::GitHub, None).await.unwrap();

        assert_eq!(settings.snippet_id.as_deref(), Some("replacement-id"));
        assert_eq!(settings.legacy_cleanup_required_id.as_deref(), Some("legacy-id"));
        drop(app);
        std::fs::remove_dir_all(dir).ok();
    }
}
