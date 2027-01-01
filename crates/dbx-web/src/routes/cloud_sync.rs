use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use dbx_core::cloud_sync::{
    apply_file_sync_snapshot, apply_sync_snapshot_with_selection, build_file_sync_snapshot,
    build_sync_snapshot_with_selection, describe_file_sync_snapshot, describe_local_sync_state, describe_sync_snapshot,
    finalize_snippet_migration, forget_s3_secret, forget_snippet_token, forget_webdav_password,
    forget_webdav_sync_secrets_passphrase as core_forget_webdav_sync_secrets_passphrase, resolve_s3_secret,
    resolve_snippet_token, resolve_webdav_password, resolve_webdav_sync_secrets_passphrase,
    retry_pending_snippet_cleanup, s3_saved_secret_status, save_s3_secret, save_snippet_passphrase,
    save_snippet_sync_id_for_instance as core_save_snippet_sync_id, save_snippet_token, save_webdav_password,
    save_webdav_sync_secrets_preference as core_save_webdav_sync_secrets_preference, snippet_saved_passphrase_status,
    snippet_saved_token_status, snippet_sync_settings_for_instance as core_snippet_sync_settings,
    webdav_saved_password_status, webdav_sync_secrets_status as core_webdav_sync_secrets_status, ApplySnapshotOptions,
    ApplySnapshotSummary, S3Client, S3Config, S3SecretStatus, S3SyncSummary, SnippetPassphraseStatus, SnippetProvider,
    SnippetSyncClient, SnippetSyncConfig, SnippetSyncSettings, SnippetSyncSummary, SnippetTokenStatus, SyncSelection,
    SyncSnapshotCatalog, WebDavClient, WebDavConfig, WebDavPasswordStatus, WebDavSqlRevision, WebDavSyncSecretsStatus,
    WebDavSyncSummary,
};
use dbx_core::storage::DesktopSettings;
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::state::WebState;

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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfigRequest {
    pub config: WebDavConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebDavPasswordRequest {
    pub config: WebDavConfig,
    pub password: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavUploadRequest {
    pub sql_library_revision: Option<WebDavSqlRevision>,
    pub config: WebDavConfig,
    pub editor_settings: Option<serde_json::Value>,
    pub secrets_passphrase: Option<String>,
    /// Explicit opt-in for exporting credentials.
    #[serde(default)]
    pub include_secrets: bool,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavDownloadRequest {
    pub sql_library_revision: Option<WebDavSqlRevision>,
    pub config: WebDavConfig,
    pub secrets_passphrase: Option<String>,
    /// Explicitly controls whether encrypted or legacy plaintext secrets may
    /// be restored. Older clients omitted this field and retain the historical
    /// restore behavior.
    #[serde(default = "default_restore_secrets")]
    pub restore_secrets: bool,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavInspectRequest {
    #[serde(default)]
    pub sql_library: bool,
    pub config: WebDavConfig,
    pub secrets_passphrase: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ConfigRequest {
    pub config: S3Config,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveS3SecretRequest {
    pub config: S3Config,
    pub secret_access_key: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3UploadRequest {
    pub config: S3Config,
    pub editor_settings: Option<serde_json::Value>,
    pub secrets_passphrase: Option<String>,
    /// Explicit opt-in for exporting credentials.
    #[serde(default)]
    pub include_secrets: bool,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3DownloadRequest {
    pub config: S3Config,
    pub secrets_passphrase: Option<String>,
    pub restore_secrets: bool,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3InspectRequest {
    pub config: S3Config,
    pub secrets_passphrase: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCatalogRequest {
    pub editor_settings: Option<serde_json::Value>,
}

fn default_restore_secrets() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncSecretsPreferenceRequest {
    pub enabled: bool,
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetConfigRequest {
    pub config: SnippetSyncConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSnippetTokenRequest {
    pub config: SnippetSyncConfig,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSnippetPassphraseRequest {
    pub config: SnippetSyncConfig,
    pub passphrase: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetUploadRequest {
    pub config: SnippetSyncConfig,
    pub editor_settings: Option<serde_json::Value>,
    pub snippet_passphrase: Option<String>,
    #[serde(default)]
    pub include_secrets: bool,
    pub secrets_passphrase: Option<String>,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
    pub expected_remote_content_hash: Option<String>,
    #[serde(default)]
    pub automatic: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetDownloadRequest {
    pub config: SnippetSyncConfig,
    pub snippet_passphrase: Option<String>,
    #[serde(default)]
    pub restore_secrets: bool,
    pub secrets_passphrase: Option<String>,
    #[serde(default)]
    pub selection: Option<SyncSelection>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetInspectRequest {
    pub config: SnippetSyncConfig,
    pub snippet_passphrase: Option<String>,
    pub secrets_passphrase: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetSyncSettingsRequest {
    pub provider: SnippetProvider,
    pub instance_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSnippetSyncIdRequest {
    pub provider: SnippetProvider,
    pub instance_url: Option<String>,
    pub snippet_id: Option<String>,
}

pub async fn webdav_sync_test(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<WebDavConfigRequest>,
) -> Result<Json<()>, AppError> {
    resolve_webdav_password(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    WebDavClient::new(req.config).test().await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn webdav_password_status(
    State(state): State<Arc<WebState>>,
    Json(req): Json<WebDavConfigRequest>,
) -> Result<Json<WebDavPasswordStatus>, AppError> {
    webdav_saved_password_status(&state.app.storage, &req.config).await.map(Json).map_err(AppError::from)
}

pub async fn save_webdav_saved_password(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveWebDavPasswordRequest>,
) -> Result<Json<()>, AppError> {
    save_webdav_password(&state.app.storage, &req.config, &req.password).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn forget_webdav_saved_password(
    State(state): State<Arc<WebState>>,
    Json(req): Json<WebDavConfigRequest>,
) -> Result<Json<()>, AppError> {
    forget_webdav_password(&state.app.storage, &req.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn webdav_sync_secrets_status(
    State(state): State<Arc<WebState>>,
) -> Result<Json<WebDavSyncSecretsStatus>, AppError> {
    core_webdav_sync_secrets_status(&state.app.storage).await.map(Json).map_err(AppError::from)
}

pub async fn save_webdav_sync_secrets_preference(
    State(state): State<Arc<WebState>>,
    Json(req): Json<WebDavSyncSecretsPreferenceRequest>,
) -> Result<Json<()>, AppError> {
    core_save_webdav_sync_secrets_preference(&state.app.storage, req.enabled, req.passphrase.as_deref())
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn forget_webdav_sync_secrets_passphrase(State(state): State<Arc<WebState>>) -> Result<Json<()>, AppError> {
    core_forget_webdav_sync_secrets_passphrase(&state.app.storage).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn webdav_sync_upload(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<WebDavUploadRequest>,
) -> Result<Json<WebDavSyncSummary>, AppError> {
    state.ensure_secret_export_allowed(req.include_secrets)?;
    resolve_webdav_password(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let snapshot = build_file_sync_snapshot(
        &state.app.storage,
        env!("CARGO_PKG_VERSION"),
        req.editor_settings,
        req.secrets_passphrase.as_deref(),
        req.include_secrets,
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    WebDavClient::upload_snapshot(req.config, &snapshot, req.sql_library_revision.as_ref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn cloud_sync_local_catalog(
    State(state): State<Arc<WebState>>,
    Json(req): Json<LocalCatalogRequest>,
) -> Result<Json<SyncSnapshotCatalog>, AppError> {
    describe_local_sync_state(&state.app.storage, req.editor_settings, Some(&state.app.plugins))
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn webdav_sync_inspect(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<WebDavInspectRequest>,
) -> Result<Json<SyncSnapshotCatalog>, AppError> {
    resolve_webdav_password(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    if req.sql_library {
        return WebDavClient::inspect_sql_library(req.config).await.map(Json).map_err(AppError::from);
    }
    let (snapshot, _) = WebDavClient::new(req.config).get_snapshot().await.map_err(AppError::from)?;
    describe_file_sync_snapshot(&state.app.storage, &snapshot, req.secrets_passphrase.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn webdav_sync_download(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<WebDavDownloadRequest>,
) -> Result<Json<WebDavDownloadResult>, AppError> {
    resolve_webdav_password(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let (snapshot, summary) =
        WebDavClient::download_snapshot(req.config, req.sql_library_revision.as_ref(), req.selection.as_ref())
            .await
            .map_err(AppError::from)?;
    let apply_summary = apply_file_sync_snapshot(
        &state.app.storage,
        &snapshot,
        req.secrets_passphrase.as_deref(),
        req.restore_secrets,
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    Ok(Json(WebDavDownloadResult {
        summary,
        editor_settings: state.app.storage.load_editor_settings().await.map_err(AppError::from)?,
        desktop_settings: state.app.storage.load_desktop_settings().await.map_err(AppError::from)?,
        apply_summary,
    }))
}

pub async fn s3_sync_test(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<S3ConfigRequest>,
) -> Result<Json<()>, AppError> {
    resolve_s3_secret(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    S3Client::new(req.config).map_err(AppError::from)?.test().await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn s3_secret_status(
    State(state): State<Arc<WebState>>,
    Json(req): Json<S3ConfigRequest>,
) -> Result<Json<S3SecretStatus>, AppError> {
    s3_saved_secret_status(&state.app.storage, &req.config).await.map(Json).map_err(AppError::from)
}

pub async fn save_s3_saved_secret(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveS3SecretRequest>,
) -> Result<Json<()>, AppError> {
    save_s3_secret(&state.app.storage, &req.config, &req.secret_access_key).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn forget_s3_saved_secret(
    State(state): State<Arc<WebState>>,
    Json(req): Json<S3ConfigRequest>,
) -> Result<Json<()>, AppError> {
    forget_s3_secret(&state.app.storage, &req.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn s3_sync_upload(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<S3UploadRequest>,
) -> Result<Json<S3SyncSummary>, AppError> {
    state.ensure_secret_export_allowed(req.include_secrets)?;
    resolve_s3_secret(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let client = S3Client::new(req.config).map_err(AppError::from)?;
    let snapshot = build_file_sync_snapshot(
        &state.app.storage,
        env!("CARGO_PKG_VERSION"),
        req.editor_settings,
        req.secrets_passphrase.as_deref(),
        req.include_secrets,
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    client.put_snapshot(&snapshot).await.map(Json).map_err(AppError::from)
}

pub async fn s3_sync_inspect(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<S3InspectRequest>,
) -> Result<Json<SyncSnapshotCatalog>, AppError> {
    resolve_s3_secret(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let (snapshot, _) =
        S3Client::new(req.config).map_err(AppError::from)?.get_snapshot().await.map_err(AppError::from)?;
    describe_file_sync_snapshot(&state.app.storage, &snapshot, req.secrets_passphrase.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn s3_sync_download(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<S3DownloadRequest>,
) -> Result<Json<S3DownloadResult>, AppError> {
    resolve_s3_secret(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let (snapshot, summary) =
        S3Client::new(req.config).map_err(AppError::from)?.get_snapshot().await.map_err(AppError::from)?;
    let apply_summary = apply_file_sync_snapshot(
        &state.app.storage,
        &snapshot,
        req.secrets_passphrase.as_deref(),
        req.restore_secrets,
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    Ok(Json(S3DownloadResult {
        summary,
        editor_settings: state.app.storage.load_editor_settings().await.map_err(AppError::from)?,
        desktop_settings: state.app.storage.load_desktop_settings().await.map_err(AppError::from)?,
        apply_summary,
    }))
}

pub async fn snippet_sync_test(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<SnippetConfigRequest>,
) -> Result<Json<()>, AppError> {
    resolve_snippet_token(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    SnippetSyncClient::new(req.config).map_err(AppError::from)?.test().await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn snippet_token_status(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SnippetConfigRequest>,
) -> Result<Json<SnippetTokenStatus>, AppError> {
    snippet_saved_token_status(&state.app.storage, &req.config).await.map(Json).map_err(AppError::from)
}

pub async fn save_snippet_saved_token(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveSnippetTokenRequest>,
) -> Result<Json<()>, AppError> {
    save_snippet_token(&state.app.storage, &req.config, &req.token).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn forget_snippet_saved_token(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SnippetConfigRequest>,
) -> Result<Json<()>, AppError> {
    forget_snippet_token(&state.app.storage, &req.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn snippet_passphrase_status(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SnippetConfigRequest>,
) -> Result<Json<SnippetPassphraseStatus>, AppError> {
    snippet_saved_passphrase_status(&state.app.storage, &req.config).await.map(Json).map_err(AppError::from)
}

pub async fn save_snippet_saved_passphrase(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveSnippetPassphraseRequest>,
) -> Result<Json<()>, AppError> {
    save_snippet_passphrase(&state.app.storage, &req.config, &req.passphrase).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn forget_snippet_saved_passphrase(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SnippetConfigRequest>,
) -> Result<Json<()>, AppError> {
    dbx_core::cloud_sync::forget_snippet_passphrase(&state.app.storage, &req.config).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn snippet_sync_settings(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SnippetSyncSettingsRequest>,
) -> Result<Json<SnippetSyncSettings>, AppError> {
    core_snippet_sync_settings(&state.app.storage, req.provider, req.instance_url.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn save_snippet_sync_id(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveSnippetSyncIdRequest>,
) -> Result<Json<()>, AppError> {
    core_save_snippet_sync_id(&state.app.storage, req.provider, req.instance_url.as_deref(), req.snippet_id.as_deref())
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn initialize_snippet_sync_id(
    State(state): State<Arc<WebState>>,
    Json(req): Json<SaveSnippetSyncIdRequest>,
) -> Result<Json<bool>, AppError> {
    let id = req.snippet_id.as_deref().ok_or_else(|| AppError::from("Missing snippet ID"))?;
    dbx_core::cloud_sync::initialize_snippet_sync_id_for_instance(
        &state.app.storage,
        req.provider,
        req.instance_url.as_deref(),
        id,
    )
    .await
    .map(Json)
    .map_err(AppError::from)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrySnippetCleanupRequest {
    pub config: SnippetSyncConfig,
    pub expected_legacy_id: Option<String>,
}

pub async fn retry_snippet_legacy_cleanup(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<RetrySnippetCleanupRequest>,
) -> Result<Json<SnippetSyncSettings>, AppError> {
    resolve_snippet_token(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let provider = req.config.provider;
    let client = SnippetSyncClient::new(req.config).map_err(AppError::from)?;
    retry_pending_snippet_cleanup(&state.app.storage, provider, &client, req.expected_legacy_id.as_deref())
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn snippet_sync_upload(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<SnippetUploadRequest>,
) -> Result<Json<SnippetSyncSummary>, AppError> {
    state.ensure_secret_export_allowed(req.include_secrets)?;
    let migration_source = req.config.migration_source(&state.app.storage).await.map_err(AppError::from)?;
    resolve_snippet_token(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let snippet_passphrase = dbx_core::cloud_sync::resolve_snippet_passphrase(
        &state.app.storage,
        &req.config,
        req.snippet_passphrase.as_deref(),
    )
    .await
    .map_err(AppError::from)?;
    let secrets_passphrase = req
        .config
        .upload_secrets_passphrase(req.secrets_passphrase.as_deref(), req.include_secrets, req.automatic)
        .map_err(AppError::from)?;
    let include_secrets = req.include_secrets;
    let snapshot = build_sync_snapshot_with_selection(
        &state.app.storage,
        env!("CARGO_PKG_VERSION"),
        req.editor_settings,
        dbx_core::cloud_sync::SyncExportOptions {
            include_secrets,
            sync_passphrase: secrets_passphrase.filter(|_| include_secrets),
            include_ai_secrets: include_secrets,
            include_tunnel_secrets: include_secrets,
            include_plugin_secrets: include_secrets,
        },
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    let client = SnippetSyncClient::new(req.config).map_err(AppError::from)?;
    let mut summary = client
        .put_snapshot_guarded(
            &snapshot,
            snippet_passphrase.as_deref(),
            secrets_passphrase,
            req.expected_remote_content_hash.as_deref(),
            req.automatic,
        )
        .await
        .map_err(AppError::from)?;
    finalize_snippet_migration(&state.app.storage, &client, &mut summary, migration_source.as_deref())
        .await
        .map_err(AppError::from)?;
    Ok(Json(summary))
}

pub async fn snippet_sync_download(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<SnippetDownloadRequest>,
) -> Result<Json<SnippetDownloadResult>, AppError> {
    resolve_snippet_token(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let snippet_passphrase = dbx_core::cloud_sync::resolve_snippet_passphrase(
        &state.app.storage,
        &req.config,
        req.snippet_passphrase.as_deref(),
    )
    .await
    .map_err(AppError::from)?;
    let (snapshot, summary) = SnippetSyncClient::new(req.config)
        .map_err(AppError::from)?
        .get_snapshot(snippet_passphrase.as_deref())
        .await
        .map_err(AppError::from)?;
    let apply_summary = apply_sync_snapshot_with_selection(
        &state.app.storage,
        &snapshot,
        ApplySnapshotOptions {
            secrets_passphrase: req.secrets_passphrase.as_deref(),
            restore_secrets: req.restore_secrets,
        },
        req.selection.as_ref(),
        Some(&state.app.plugins),
    )
    .await
    .map_err(AppError::from)?;
    Ok(Json(SnippetDownloadResult {
        summary,
        editor_settings: state.app.storage.load_editor_settings().await.map_err(AppError::from)?,
        desktop_settings: state.app.storage.load_desktop_settings().await.map_err(AppError::from)?,
        apply_summary,
    }))
}

pub async fn snippet_sync_inspect(
    State(state): State<Arc<WebState>>,
    Json(mut req): Json<SnippetInspectRequest>,
) -> Result<Json<SyncSnapshotCatalog>, AppError> {
    resolve_snippet_token(&state.app.storage, &mut req.config).await.map_err(AppError::from)?;
    let snippet_passphrase = dbx_core::cloud_sync::resolve_snippet_passphrase(
        &state.app.storage,
        &req.config,
        req.snippet_passphrase.as_deref(),
    )
    .await
    .map_err(AppError::from)?;
    let (snapshot, _) = SnippetSyncClient::new(req.config)
        .map_err(AppError::from)?
        .get_snapshot(snippet_passphrase.as_deref())
        .await
        .map_err(AppError::from)?;
    let explicit = req.secrets_passphrase.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let saved = if explicit.is_none() {
        resolve_webdav_sync_secrets_passphrase(&state.app.storage).await.map_err(AppError::from)?
    } else {
        None
    };
    describe_sync_snapshot(&snapshot, explicit.or(saved.as_deref())).map(Json).map_err(AppError::from)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::extract::State;
    use axum::Json;
    use dbx_core::cloud_sync::SnippetProvider;
    use dbx_core::connection::AppState;

    use crate::state::WebState;

    #[tokio::test]
    async fn snippet_settings_surfaces_pending_cleanup_after_restart() {
        let dir = std::env::temp_dir().join(format!("dbx-web-snippet-cleanup-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("storage.db");
        let storage = dbx_core::persistence::test_storage::open(&db).await.unwrap();
        storage
            .save_snippet_migration_state("github", "replacement-id", "legacy-id", "content-hash", None)
            .await
            .unwrap();
        drop(storage);

        let storage = dbx_core::persistence::test_storage::open(&db).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.clone()));
        let Json(settings) = super::snippet_sync_settings(
            State(state),
            Json(super::SnippetSyncSettingsRequest { provider: SnippetProvider::GitHub, instance_url: None }),
        )
        .await
        .unwrap();

        assert_eq!(settings.snippet_id.as_deref(), Some("replacement-id"));
        assert_eq!(settings.legacy_cleanup_required_id.as_deref(), Some("legacy-id"));
        std::fs::remove_dir_all(dir).ok();
    }
}
