use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime};

use axum::body::{Body, Bytes};
use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::Response;
use axum::Json;
use dbx_core::scheduled_backup::{
    backup_file_fingerprint, ensure_backup_file_settled, BackupFileFingerprint, LOCAL_BACKUP_STABILITY_WINDOW,
};
use dbx_core::sql::{SqlFileEncoding, SqlFileProgress, SqlFileRequest, SqlFileStatus};
use dbx_core::sql_file_import::{
    execute_sql_file_paths, execute_sql_file_zip_package_paths, export_sql_file_failure_log as derive_failure_log_file,
    prune_sql_file_failure_logs, sql_file_error_progress, sql_file_failure_log_text as derive_failure_log_text,
    sql_file_progress as build_sql_file_progress, start_sql_file_failure_log, SqlFileFailureLogDeriveError,
    SqlFileFailureLogFileInfo, SqlFileFailureLogFormat, SqlFileFailureLogKey, SqlFileFailureLogMeta,
    SqlFileFailureLogRunCounters, SqlFileProgressEmitter, SQL_FILE_FAILURE_LOG_CLIPBOARD_MAX_BYTES,
    SQL_FILE_FAILURE_LOG_DIR,
};
use futures::stream::{Stream, StreamExt};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::AppError;
use crate::state::WebState;

const PENDING_SQL_FILE_PROGRESS_CHANNEL_TTL: Duration = Duration::from_secs(30);
const SQL_FILE_UPLOAD_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
pub const SQL_FILE_UPLOAD_MAX_BYTES: usize =
    (dbx_core::sql_file_import::DEFAULT_SQL_FILE_UPLOAD_MAX_MB as usize) * 1024 * 1024;
const SQL_FILE_UPLOAD_MIN_BYTES: usize = 1024 * 1024;
const SQL_FILE_UPLOAD_MAX_BYTES_LIMIT: usize =
    (dbx_core::sql_file_import::MAX_SQL_FILE_UPLOAD_MAX_MB as usize) * 1024 * 1024;
/// Derived exports are streamed to the client and then swept by age: the log
/// itself stays in `sql-file-logs`, so these are disposable.
const SQL_FILE_FAILURE_LOG_EXPORT_DIR: &str = "tmp/sql-file-failure-logs";
const SQL_FILE_FAILURE_LOG_EXPORT_MAX_AGE: Duration = Duration::from_secs(60 * 60);

struct ManagedPreviewLease {
    /// Held only for extracted `.zip` backup packages; `None` for direct zero-copy backups.
    _temp_dir: Option<tempfile::TempDir>,
}

enum ManagedPreviewSource {
    /// Streams directly from an authorized backup file on disk without duplicating it.
    DirectBackup { handle_path: PathBuf, source_path: PathBuf, expected_fingerprint: BackupFileFingerprint },
    /// Extracted `.zip` backup package parts live under a managed temporary directory so
    /// the server backup directory itself stays read-only.
    ExtractedZipPackage { allowed_paths: HashSet<PathBuf> },
}

struct ManagedPreview {
    created: Instant,
    lease: Weak<ManagedPreviewLease>,
    pending: Option<Arc<ManagedPreviewLease>>,
    source: ManagedPreviewSource,
}

struct ResolvedExecutionFile {
    path: PathBuf,
    is_managed_backup: bool,
    expected_direct_backup: Option<BackupFileFingerprint>,
}

#[derive(Default)]
pub struct ManagedSqlPreviews(Mutex<HashMap<String, ManagedPreview>>);

impl ManagedSqlPreviews {
    fn insert_direct(
        &self,
        token: String,
        handle_path: PathBuf,
        source_path: PathBuf,
        expected_fingerprint: BackupFileFingerprint,
    ) -> String {
        let lease = Arc::new(ManagedPreviewLease { _temp_dir: None });
        self.0.lock().unwrap().insert(
            token.clone(),
            ManagedPreview {
                created: Instant::now(),
                lease: Arc::downgrade(&lease),
                pending: Some(lease),
                source: ManagedPreviewSource::DirectBackup { handle_path, source_path, expected_fingerprint },
            },
        );
        token
    }

    fn insert_extracted_zip(&self, directory: tempfile::TempDir, allowed_paths: HashSet<PathBuf>) -> String {
        let token = directory.path().file_name().unwrap().to_string_lossy().into_owned();
        let lease = Arc::new(ManagedPreviewLease { _temp_dir: Some(directory) });
        self.0.lock().unwrap().insert(
            token.clone(),
            ManagedPreview {
                created: Instant::now(),
                lease: Arc::downgrade(&lease),
                pending: Some(lease),
                source: ManagedPreviewSource::ExtractedZipPackage { allowed_paths },
            },
        );
        token
    }

    fn release(&self, token: &str) {
        let mut entries = self.0.lock().unwrap();
        if entries.get(token).is_some_and(|entry| entry.pending.is_some()) {
            entries.remove(token);
        }
    }

    fn resolve_pending(&self, raw_path: &Path) -> Option<Result<PathBuf, AppError>> {
        let token = restore_token_from_path(raw_path)?;
        let entries = self.0.lock().unwrap();
        Some(resolve_managed_entry_path(entries.get(&token), raw_path).map(|(path, _)| path))
    }

    fn resolve_and_claim(
        &self,
        data_dir: &Path,
        requested_paths: &[String],
    ) -> Result<(Vec<ResolvedExecutionFile>, Vec<Arc<ManagedPreviewLease>>), AppError> {
        let mut entries = self.0.lock().unwrap();
        let mut resolved_files = Vec::with_capacity(requested_paths.len());
        let mut tokens = HashSet::new();
        for raw_path in requested_paths {
            let candidate = Path::new(raw_path);
            if let Some(token) = restore_token_from_path(candidate) {
                let (real_path, expected_direct_backup) = resolve_managed_entry_path(entries.get(&token), candidate)?;
                tokens.insert(token);
                resolved_files.push(ResolvedExecutionFile {
                    path: real_path,
                    is_managed_backup: true,
                    expected_direct_backup,
                });
            } else {
                let path = validated_uploaded_sql_path(data_dir, raw_path)?;
                resolved_files.push(ResolvedExecutionFile {
                    path,
                    is_managed_backup: false,
                    expected_direct_backup: None,
                });
            }
        }
        let leases = tokens.into_iter().map(|token| entries.get_mut(&token).unwrap().pending.take().unwrap()).collect();
        Ok((resolved_files, leases))
    }

    fn cleanup(&self, tmp_dir: &Path, max_age: Duration, managed_only: bool) {
        let mut entries = self.0.lock().unwrap();
        for entry in entries.values_mut() {
            if entry.created.elapsed() >= max_age {
                entry.pending = None;
            }
        }
        entries.retain(|_, entry| entry.lease.strong_count() > 0);
        cleanup_sql_file_uploads_except(tmp_dir, max_age, &entries.keys().cloned().collect(), managed_only);
    }

    #[cfg(test)]
    fn is_tracked(&self, token: &str) -> bool {
        let mut entries = self.0.lock().unwrap();
        entries.retain(|_, entry| entry.lease.strong_count() > 0);
        entries.contains_key(token)
    }
}

fn restore_token_from_path(path: &Path) -> Option<String> {
    if !path.is_absolute() {
        return None;
    }
    let parent = path.parent()?;
    if let Some(name) = parent.file_name().and_then(|name| name.to_str()) {
        if name.starts_with("restore-") {
            return Some(name.to_owned());
        }
    }
    let grandparent = parent.parent()?;
    if let Some(name) = grandparent.file_name().and_then(|name| name.to_str()) {
        if name.starts_with("restore-") {
            return Some(name.to_owned());
        }
    }
    None
}

fn verify_direct_backup_source(
    source_path: &Path,
    expected_fingerprint: BackupFileFingerprint,
) -> Result<PathBuf, AppError> {
    let metadata = std::fs::symlink_metadata(source_path).map_err(|e| AppError::from(e.to_string()))?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(AppError::from("Backup file is not a regular file".to_string()));
    }
    let canonical = source_path.canonicalize().map_err(|e| AppError::from(e.to_string()))?;
    if canonical != source_path {
        return Err(AppError::from("Backup file path changed unexpectedly".to_string()));
    }
    let actual_fingerprint = backup_file_fingerprint(&metadata).map_err(AppError::from)?;
    if actual_fingerprint != expected_fingerprint {
        return Err(AppError::from(
            "Backup file changed after preview; reopen restore to review the updated file".to_string(),
        ));
    }
    Ok(canonical)
}

fn resolve_managed_entry_path(
    entry: Option<&ManagedPreview>,
    raw_path: &Path,
) -> Result<(PathBuf, Option<BackupFileFingerprint>), AppError> {
    let Some(entry) = entry.filter(|entry| entry.pending.is_some()) else {
        return Err(AppError::from("Backup preview expired or already consumed".to_string()));
    };
    match &entry.source {
        ManagedPreviewSource::DirectBackup { handle_path, source_path, expected_fingerprint } => {
            if raw_path != handle_path {
                return Err(AppError::from("Backup preview expired or already consumed".to_string()));
            }
            let canonical = verify_direct_backup_source(source_path, *expected_fingerprint)?;
            Ok((canonical, Some(*expected_fingerprint)))
        }
        ManagedPreviewSource::ExtractedZipPackage { allowed_paths } => {
            let canonical = raw_path.canonicalize().map_err(|e| AppError::from(e.to_string()))?;
            if !allowed_paths.contains(&canonical) {
                return Err(AppError::from("Backup preview expired or already consumed".to_string()));
            }
            Ok((canonical, None))
        }
    }
}

pub fn start_sql_file_cleanup(state: &Arc<WebState>) {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        loop {
            let Some(state) = state.upgrade() else { break };
            state.managed_sql_previews.cleanup(&state.data_dir.join("tmp/sql_file"), SQL_FILE_UPLOAD_MAX_AGE, true);
            sweep_failure_log_exports(&state.data_dir.join(SQL_FILE_FAILURE_LOG_EXPORT_DIR));
            drop(state);
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSqlFilePreviewRequest {
    pub cleanup_token: String,
}

pub async fn release_sql_file_preview(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ReleaseSqlFilePreviewRequest>,
) -> Json<()> {
    state.managed_sql_previews.release(&body.cleanup_token);
    Json(())
}

pub(super) async fn prepare_backup_preview(state: &WebState, source: PathBuf) -> Result<serde_json::Value, AppError> {
    prepare_backup_preview_at(state, source, SystemTime::now()).await
}

async fn prepare_backup_preview_at(
    state: &WebState,
    source: PathBuf,
    now: SystemTime,
) -> Result<serde_json::Value, AppError> {
    let tmp_dir = state.data_dir.join("tmp/sql_file");
    std::fs::create_dir_all(&tmp_dir).map_err(|error| AppError::from(error.to_string()))?;
    state.managed_sql_previews.cleanup(&tmp_dir, SQL_FILE_UPLOAD_MAX_AGE, true);
    let (canonical_source, file_name, expected_fingerprint) = tokio::task::spawn_blocking(move || {
        let metadata = std::fs::symlink_metadata(&source).map_err(|e| e.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("Backup file is not a regular file".to_string());
        }
        ensure_backup_file_settled(&metadata, now, LOCAL_BACKUP_STABILITY_WINDOW)?;
        let fingerprint = backup_file_fingerprint(&metadata)?;
        let canonical = source.canonicalize().map_err(|e| e.to_string())?;
        let file_name = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .ok_or_else(|| "Invalid backup name".to_string())?
            .to_owned();
        Ok::<_, String>((canonical, file_name, fingerprint))
    })
    .await
    .map_err(|error| AppError::from(error.to_string()))?
    .map_err(AppError::from)?;
    let size = expected_fingerprint.size_bytes;

    if file_name.to_ascii_lowercase().ends_with(".zip") {
        let extraction_tmp = tmp_dir.clone();
        let zip_source = canonical_source.clone();
        let (directory, extracted_paths, part_count) = tokio::task::spawn_blocking(move || {
            let directory = tempfile::Builder::new()
                .prefix(&format!("restore-{}-", Uuid::new_v4()))
                .tempdir_in(&extraction_tmp)
                .map_err(|e| e.to_string())?;
            let extraction_dir = directory.path().join(format!(
                "{}{}",
                dbx_core::sql_file_zip_package::SQL_FILE_ZIP_EXTRACTION_DIR_PREFIX_WEB,
                Uuid::new_v4()
            ));
            let package = dbx_core::sql_file_zip_package::extract_sql_file_zip_package(&zip_source, &extraction_dir)?;
            let paths = dbx_core::sql_file_zip_package::extracted_sql_zip_paths(&extraction_dir, &package)
                .into_iter()
                .map(|path| path.canonicalize().map_err(|e| e.to_string()))
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, String>((directory, paths, package.part_names.len()))
        })
        .await
        .map_err(|error| AppError::from(error.to_string()))?
        .map_err(AppError::from)?;

        let content = dbx_core::sql_file_import::read_sql_file_preview_with_encoding(
            &extracted_paths[0],
            1_000_000,
            SqlFileEncoding::Auto,
        )
        .await
        .map_err(AppError::from)?;
        let preview_text: String = content.chars().take(20_000).collect();
        let bootstrap_analysis = dbx_core::sql_file_import::mysql_like_sql_file_bootstrap_analysis(&content);
        let handle_path = directory.path().join(&file_name);
        let path_strings = extracted_paths.iter().map(|path| path.to_string_lossy().to_string()).collect::<Vec<_>>();
        let allowed_paths = extracted_paths.into_iter().collect::<HashSet<_>>();
        let token = state.managed_sql_previews.insert_extracted_zip(directory, allowed_paths);
        return Ok(serde_json::json!({
            "fileName": file_name,
            "filePath": handle_path.to_string_lossy(),
            "sizeBytes": size,
            "preview": preview_text,
            "canExecuteWithoutSelectedDatabase": bootstrap_analysis.can_execute_without_selected_database,
            "establishesDatabaseContext": bootstrap_analysis.establishes_database_context,
            "packageFilePaths": path_strings,
            "packagePartCount": part_count,
            "cleanupToken": token,
        }));
    }

    // Stream preview directly from the authorized backup file without duplicating it into tmp/.
    let content = dbx_core::sql_file_import::read_sql_file_preview_with_encoding(
        &canonical_source,
        1_000_000,
        SqlFileEncoding::Auto,
    )
    .await
    .map_err(AppError::from)?;
    let preview_text: String = content.chars().take(20_000).collect();
    let bootstrap_analysis = dbx_core::sql_file_import::mysql_like_sql_file_bootstrap_analysis(&content);
    let token = format!("restore-{}", Uuid::new_v4());
    let handle_path = tmp_dir.join(&token).join(&file_name);
    let cleanup_token =
        state.managed_sql_previews.insert_direct(token, handle_path.clone(), canonical_source, expected_fingerprint);
    Ok(serde_json::json!({
        "fileName": file_name,
        "filePath": handle_path.to_string_lossy(),
        "sizeBytes": size,
        "preview": preview_text,
        "canExecuteWithoutSelectedDatabase": bootstrap_analysis.can_execute_without_selected_database,
        "establishesDatabaseContext": bootstrap_analysis.establishes_database_context,
        "cleanupToken": cleanup_token,
    }))
}

pub fn sql_file_upload_max_bytes_from_value(value: Option<&str>) -> usize {
    let mb = value
        .and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|mb| *mb > 0)
        .map(|mb| mb.saturating_mul(1024 * 1024))
        .unwrap_or(SQL_FILE_UPLOAD_MAX_BYTES);
    mb.clamp(SQL_FILE_UPLOAD_MIN_BYTES, SQL_FILE_UPLOAD_MAX_BYTES_LIMIT)
}

fn sql_file_upload_max_bytes_from_env_override(value: Option<&str>) -> Option<u64> {
    let parsed = value?.trim().parse::<u32>().ok().filter(|mb| *mb > 0)?;
    let clamped = dbx_core::sql_file_import::clamp_sql_file_upload_max_mb(parsed);
    Some(u64::from(clamped).saturating_mul(1024 * 1024))
}

/// Failure-log owner for the Web runtime (dbx#11619): the authenticated
/// session token when one exists. Deployments that disable password protection
/// (`DBX_DISABLE_PASSWORD`) never log in, so the browser carries no
/// `dbx_session` cookie even though the auth middleware lets every API call
/// through; without this fallback those deployments could not execute SQL
/// files at all ("Not authenticated"), while every other feature worked.
/// Anonymous deployments share one owner, exactly how the desktop runtime
/// shares "desktop": with no sessions there is nothing to isolate.
const ANONYMOUS_FAILURE_LOG_OWNER: &str = "web-shared";

fn web_failure_log_owner(headers: &HeaderMap) -> String {
    crate::auth::session_token_from_headers(headers).unwrap_or_else(|| ANONYMOUS_FAILURE_LOG_OWNER.to_string())
}

pub fn sql_file_upload_hard_cap_bytes() -> usize {
    SQL_FILE_UPLOAD_MAX_BYTES_LIMIT.saturating_add(1024 * 1024)
}

pub async fn sql_file_upload_limit_bytes(state: &WebState) -> u64 {
    if let Some(env_limit) =
        sql_file_upload_max_bytes_from_env_override(std::env::var("DBX_SQL_FILE_UPLOAD_MAX_MB").ok().as_deref())
    {
        return env_limit;
    }
    let max_mb = state
        .app
        .storage
        .load_sql_file_upload_max_mb()
        .await
        .unwrap_or(dbx_core::sql_file_import::DEFAULT_SQL_FILE_UPLOAD_MAX_MB);
    sql_file_upload_max_bytes_from_value(Some(&max_mb.to_string())) as u64
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileExecuteWrapper {
    pub request: SqlFileRequest,
    #[serde(default)]
    pub file_paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelSqlFileRequest {
    pub execution_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectSqlFileTablesRequest {
    pub file_path: String,
    #[serde(default)]
    pub encoding: SqlFileEncoding,
}

fn resolve_readable_sql_file_path(state: &WebState, file_path: &str) -> Result<PathBuf, AppError> {
    if let Some(result) = state.managed_sql_previews.resolve_pending(Path::new(file_path)) {
        return result;
    }
    validated_uploaded_sql_path(&state.data_dir, file_path)
}

pub async fn inspect_sql_file_tables(
    State(state): State<Arc<WebState>>,
    Json(body): Json<InspectSqlFileTablesRequest>,
) -> Result<Json<Vec<dbx_core::sql_file_import::SqlFileTable>>, AppError> {
    let path = resolve_readable_sql_file_path(&state, &body.file_path)?;
    Ok(Json(
        dbx_core::sql_file_import::inspect_sql_file_tables_with_encoding(&path, body.encoding)
            .await
            .map_err(AppError::from)?,
    ))
}

#[derive(Deserialize, Default)]
pub struct SqlFilePreviewOptions {
    #[serde(default)]
    pub encoding: SqlFileEncoding,
}

pub async fn refresh_sql_file_preview(
    State(state): State<Arc<WebState>>,
    Json(body): Json<InspectSqlFileTablesRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let path = resolve_readable_sql_file_path(&state, &body.file_path)?;
    let content = dbx_core::sql_file_import::read_sql_file_preview_with_encoding(&path, 1_000_000, body.encoding)
        .await
        .map_err(AppError::from)?;
    let analysis = dbx_core::sql_file_import::mysql_like_sql_file_bootstrap_analysis(&content);
    Ok(Json(serde_json::json!({
        "preview": content.chars().take(20_000).collect::<String>(),
        "canExecuteWithoutSelectedDatabase": analysis.can_execute_without_selected_database,
        "establishesDatabaseContext": analysis.establishes_database_context,
    })))
}

async fn write_sql_upload_stream<S, E>(mut chunks: S, file_path: &Path, max_upload_bytes: u64) -> Result<u64, AppError>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    let mut upload = tokio::fs::File::create(file_path).await.map_err(|e| AppError::from(e.to_string()))?;
    let mut uploaded_bytes = 0_u64;

    // Stream uploads directly to disk so large `.sql` / `.sql.gz` files never buffer in RAM.
    let result = async {
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(|e| AppError::from(e.to_string()))?;
            uploaded_bytes = uploaded_bytes.saturating_add(chunk.len() as u64);
            if uploaded_bytes > max_upload_bytes {
                let mut error =
                    AppError::from(format!("File too large: {uploaded_bytes} bytes (max {max_upload_bytes} bytes)"));
                error.status = StatusCode::PAYLOAD_TOO_LARGE;
                return Err(error);
            }
            upload.write_all(&chunk).await.map_err(|e| AppError::from(e.to_string()))?;
        }
        upload.flush().await.map_err(|e| AppError::from(e.to_string()))?;
        Ok(uploaded_bytes)
    }
    .await;
    drop(upload);

    if result.is_err() {
        let _ = tokio::fs::remove_file(file_path).await;
    }
    result
}

pub async fn preview_sql_file(
    State(state): State<Arc<WebState>>,
    Query(options): Query<SqlFilePreviewOptions>,
    mut multipart: Multipart,
) -> Result<Json<serde_json::Value>, AppError> {
    let tmp_dir = state.data_dir.join("tmp").join("sql_file");
    tokio::fs::create_dir_all(&tmp_dir).await.map_err(|e| AppError::from(e.to_string()))?;
    state.managed_sql_previews.cleanup(&tmp_dir, SQL_FILE_UPLOAD_MAX_AGE, false);

    if let Some(field) = multipart.next_field().await.map_err(|e| AppError::from(e.to_string()))? {
        let file_name = field.file_name().unwrap_or("upload.sql").to_string();
        let upload_limit = sql_file_upload_limit_bytes(&state).await;
        let file_path = safe_uploaded_sql_path(&tmp_dir, &file_name)?;
        let size = write_sql_upload_stream(field, &file_path, upload_limit).await?;

        return match preview_uploaded_sql_file_with_encoding(&file_path, &file_name, size, options.encoding).await {
            Ok(preview) => Ok(Json(preview)),
            Err(error) => {
                let _ = tokio::fs::remove_file(&file_path).await;
                Err(error)
            }
        };
    }

    Err(AppError::from("No file uploaded".to_string()))
}

async fn preview_uploaded_sql_file_with_encoding(
    file_path: &Path,
    file_name: &str,
    size_bytes: u64,
    encoding: SqlFileEncoding,
) -> Result<serde_json::Value, AppError> {
    let tmp_dir = file_path.parent().ok_or_else(|| AppError::from("Invalid SQL file path".to_string()))?;

    if file_name.to_ascii_lowercase().ends_with(".zip") {
        let extraction_dir = tmp_dir.join(format!(
            "{}{}",
            dbx_core::sql_file_zip_package::SQL_FILE_ZIP_EXTRACTION_DIR_PREFIX_WEB,
            Uuid::new_v4()
        ));
        let package = dbx_core::sql_file_zip_package::extract_sql_file_zip_package(file_path, &extraction_dir)
            .map_err(AppError::from)?;
        let paths = dbx_core::sql_file_zip_package::extracted_sql_zip_paths(&extraction_dir, &package)
            .into_iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect::<Vec<_>>();
        let content =
            dbx_core::sql_file_import::read_sql_file_preview_with_encoding(Path::new(&paths[0]), 1_000_000, encoding)
                .await
                .map_err(AppError::from)?;
        let preview: String = content.chars().take(20_000).collect();
        let bootstrap_analysis = dbx_core::sql_file_import::mysql_like_sql_file_bootstrap_analysis(&content);
        return Ok(serde_json::json!({
            "fileName": file_name,
            "filePath": file_path.to_string_lossy(),
            "sizeBytes": size_bytes,
            "preview": preview,
            "canExecuteWithoutSelectedDatabase": bootstrap_analysis.can_execute_without_selected_database,
            "establishesDatabaseContext": bootstrap_analysis.establishes_database_context,
            "packageFilePaths": paths,
            "packagePartCount": package.part_names.len(),
        }));
    }

    let content = dbx_core::sql_file_import::read_sql_file_preview_with_encoding(file_path, 1_000_000, encoding)
        .await
        .map_err(AppError::from)?;
    let preview: String = content.chars().take(20_000).collect();
    let bootstrap_analysis = dbx_core::sql_file_import::mysql_like_sql_file_bootstrap_analysis(&content);

    Ok(serde_json::json!({
        "fileName": file_name,
        "filePath": file_path.to_string_lossy(),
        "sizeBytes": size_bytes,
        "preview": preview,
        "canExecuteWithoutSelectedDatabase": bootstrap_analysis.can_execute_without_selected_database,
        "establishesDatabaseContext": bootstrap_analysis.establishes_database_context,
    }))
}

pub async fn execute_sql_file(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SqlFileExecuteWrapper>,
) -> Result<Json<serde_json::Value>, AppError> {
    let req = body.request;
    if req.resolve_includes {
        return Err(AppError::from("Local SQL includes are only available in the desktop application".to_string()));
    }
    // The failure log of this run belongs to the session that started it: the
    // export/copy routes look it up by this owner, never by path (dbx#11619).
    let log_owner = web_failure_log_owner(&headers);

    let requested_paths = if body.file_paths.is_empty() { vec![req.file_path.clone()] } else { body.file_paths };
    if requested_paths.is_empty() {
        return Err(AppError::from("No SQL files selected".to_string()));
    }
    let (resolved_files, managed_previews) =
        state.managed_sql_previews.resolve_and_claim(&state.data_dir, &requested_paths)?;
    let file_paths: Vec<PathBuf> = resolved_files.iter().map(|file| file.path.clone()).collect();
    let is_zip_package = execution_targets_zip_package(&file_paths);

    // Fast-fail: reject early if the connection is read-only (individual statements are also checked in do_execute)
    if let Some(name) = dbx_core::query::connection_readonly_name(&state.app, &req.connection_id).await {
        return Err(AppError::from(format!(
            "Read-only mode: connection '{}' has read-only protection enabled. SQL file execution blocked.",
            name
        )));
    }

    let execution_id = req.execution_id.clone();
    let token = CancellationToken::new();

    {
        let mut executions = state.sql_file_executions.write().await;
        if executions.contains_key(&execution_id) {
            return Err(AppError::from(format!("SQL file execution '{execution_id}' already exists")));
        }
        executions.insert(execution_id.clone(), token.clone());
    }
    let tx = {
        let mut channels = state.sse_channels.write().await;
        channels.entry(execution_id.clone()).or_insert_with(|| tokio::sync::broadcast::channel::<String>(256).0).clone()
    };

    let app = state.app.clone();
    let state_clone = state.clone();

    tokio::spawn(async move {
        let _managed_previews = managed_previews;
        let started_at = std::time::Instant::now();
        let mut failure_log = start_web_failure_log(&state_clone, &req, &file_paths).await;
        state_clone.sql_file_failure_logs.register(
            &log_owner,
            &req.execution_id,
            failure_log.path().map(Path::to_path_buf),
            failure_log.status_probe(),
        );
        let mut counters = SqlFileFailureLogRunCounters::default();
        let mut progress_emitter = SqlFileProgressEmitter::new(|progress| {
            // The sink only queues; the writer task owns the disk, so a failing
            // log can never break the import.
            counters.observe(&progress);
            failure_log.record(&progress);
            send_sql_file_progress(&tx, progress);
        });
        progress_emitter.emit(build_sql_file_progress(
            &req.execution_id,
            SqlFileStatus::Started,
            0,
            0,
            0,
            0,
            started_at,
            "",
            None,
        ));
        let upload_limit = sql_file_upload_limit_bytes(&state_clone).await;
        for file in &resolved_files {
            if let Some(expected_fingerprint) = file.expected_direct_backup {
                if let Err(error) = verify_direct_backup_source(&file.path, expected_fingerprint) {
                    progress_emitter.emit(sql_file_error_progress(&req.execution_id, started_at, error.message));
                    cleanup_sql_file_execution(&state_clone, &req.execution_id).await;
                    return;
                }
                continue;
            }
            match std::fs::metadata(&file.path) {
                Ok(meta) if !file.is_managed_backup && meta.len() > upload_limit => {
                    progress_emitter.emit(sql_file_error_progress(
                        &req.execution_id,
                        started_at,
                        format!("File too large: {} bytes (max {} bytes)", meta.len(), upload_limit),
                    ));
                    cleanup_sql_file_execution(&state_clone, &req.execution_id).await;
                    return;
                }
                Err(e) => {
                    progress_emitter.emit(sql_file_error_progress(&req.execution_id, started_at, e.to_string()));
                    cleanup_sql_file_execution(&state_clone, &req.execution_id).await;
                    return;
                }
                _ => {}
            }
        }

        let file_path_refs: Vec<&Path> = file_paths.iter().map(PathBuf::as_path).collect();
        // The core executor emits exactly one terminal Error with the latest
        // cumulative counters before returning Err.
        let _ = if is_zip_package {
            execute_sql_file_zip_package_paths(&app, &req, &file_path_refs, token, started_at, |progress| {
                progress_emitter.emit(progress);
            })
            .await
        } else {
            execute_sql_file_paths(&app, &req, &file_path_refs, token, started_at, |progress| {
                progress_emitter.emit(progress);
            })
            .await
        };

        failure_log.finish(counters.summary(started_at.elapsed().as_millis() as u64)).await;
        // Keep the log exportable, but let retention reclaim it once nothing writes.
        state_clone.sql_file_failure_logs.mark_finished(&log_owner, &req.execution_id);
        let uploaded_paths: Vec<PathBuf> =
            resolved_files.iter().filter(|file| !file.is_managed_backup).map(|file| file.path.clone()).collect();
        cleanup_sql_file_package_paths(&uploaded_paths);
        cleanup_sql_file_execution(&state_clone, &req.execution_id).await;
    });

    Ok(Json(serde_json::json!({ "executionId": execution_id })))
}

fn send_sql_file_progress(tx: &broadcast::Sender<String>, progress: SqlFileProgress) {
    if let Ok(json) = serde_json::to_string(&progress) {
        let _ = tx.send(json);
    }
}

fn cleanup_sql_file_package_paths(file_paths: &[PathBuf]) {
    let mut directories = std::collections::HashSet::new();
    for path in file_paths {
        if dbx_core::sql_file_zip_package::is_extracted_sql_zip_package_path(
            path,
            dbx_core::sql_file_zip_package::SQL_FILE_ZIP_EXTRACTION_DIR_PREFIX_WEB,
        ) {
            directories.insert(path.parent().expect("checked by is_extracted_sql_zip_package_path").to_path_buf());
        }
    }
    for directory in directories {
        let _ = std::fs::remove_dir_all(directory);
    }
}

async fn cleanup_sql_file_execution(state: &WebState, execution_id: &str) {
    state.remove_sse_channel(execution_id).await;
    state.sql_file_executions.write().await.remove(execution_id);
}

/// Owner-scoped lookup used by both failure-log routes. Kept as its own function
/// (rather than inlined) so the cross-session rejection is directly testable.
fn failure_log_path_for(
    registry: &dbx_core::sql_file_import::SqlFileFailureLogRegistry,
    owner: &str,
    execution_id: &str,
) -> Result<PathBuf, AppError> {
    if let Some(path) = registry.path(owner, execution_id) {
        return Ok(path);
    }
    // Say why: a log can be missing because it never existed, or because
    // retention (or the user) removed the file after the run finished.
    let reason = registry.info(owner, execution_id).and_then(|info| info.reason);
    Err(AppError::from(match reason {
        Some(reason) => format!("No failure log to export for this execution: {reason}"),
        None => "No failure log to export for this execution".to_string(),
    }))
}

/// Creates the failure log of one Web execution. Retention runs first, with every
/// registered log protected so a parallel import cannot delete an in-progress one.
async fn start_web_failure_log(
    state: &WebState,
    request: &SqlFileRequest,
    file_paths: &[PathBuf],
) -> dbx_core::sql_file_import::SqlFileFailureLogHandle {
    if !request.failure_log_enabled {
        return dbx_core::sql_file_import::SqlFileFailureLogHandle::unavailable(
            "Failure log disabled for this execution".to_string(),
        );
    }
    let log_dir = state.data_dir.join(SQL_FILE_FAILURE_LOG_DIR);
    let protected = state.sql_file_failure_logs.active_paths();
    if let Err(error) = prune_sql_file_failure_logs(&log_dir, &protected) {
        log::warn!("Failed to prune SQL file failure logs: {error}");
    }
    let connection_name = state.app.configs.read().await.get(&request.connection_id).map(|config| config.name.clone());
    let mut files = Vec::with_capacity(file_paths.len());
    for (index, file_path) in file_paths.iter().enumerate() {
        let size_bytes = tokio::fs::metadata(file_path).await.ok().map(|metadata| metadata.len());
        let name = file_path.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
        files.push(SqlFileFailureLogFileInfo {
            index,
            name,
            path: file_path.to_string_lossy().to_string(),
            size_bytes,
        });
    }
    let meta = SqlFileFailureLogMeta {
        execution_id: request.execution_id.clone(),
        connection_id: request.connection_id.clone(),
        connection_name,
        database: request.database.clone(),
        schema: request.schema.clone(),
        files,
        limits: Default::default(),
    };
    start_sql_file_failure_log(&log_dir, meta).await
}

/// Derived TXT/CSV files are served once and re-creatable, so they are swept by
/// age instead of tracked.
fn sweep_failure_log_exports(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let expired = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age >= SQL_FILE_FAILURE_LOG_EXPORT_MAX_AGE);
        if expired {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Status of one execution's failure log, so the Web UI can show the same
/// `degraded`/`unavailable` states as the desktop. The server-side path is
/// deliberately omitted here: a browser has no use for it and it would leak the
/// server's filesystem layout.
pub async fn sql_file_failure_log_info(
    State(state): State<Arc<WebState>>,
    AxumPath(execution_id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Json<Option<serde_json::Value>>, AppError> {
    let owner = web_failure_log_owner(&headers);
    let info = state.sql_file_failure_logs.info(&owner, &execution_id);
    Ok(Json(info.map(|info| {
        serde_json::json!({
            "status": info.status.as_str(),
            "reason": info.reason,
        })
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileFailureLogDownloadQuery {
    #[serde(default)]
    pub format: Option<String>,
}

/// Streams the full failure log as an attachment. Owner-scoped: the execution id
/// alone never grants access, and no path is accepted from the client.
pub async fn sql_file_failure_log_download(
    State(state): State<Arc<WebState>>,
    AxumPath(execution_id): AxumPath<String>,
    Query(query): Query<SqlFileFailureLogDownloadQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let owner = web_failure_log_owner(&headers);
    let format = match query.format.as_deref() {
        Some(value) => SqlFileFailureLogFormat::parse(value)
            .ok_or_else(|| AppError::from(format!("Unsupported log format: {value}")))?,
        None => SqlFileFailureLogFormat::Txt,
    };
    let log_path = failure_log_path_for(&state.sql_file_failure_logs, &owner, &execution_id)?;

    let export_dir = state.data_dir.join(SQL_FILE_FAILURE_LOG_EXPORT_DIR);
    tokio::fs::create_dir_all(&export_dir).await.map_err(|error| AppError::from(error.to_string()))?;
    let export_path = export_dir.join(format!("{}.{}", Uuid::new_v4(), format.extension()));
    let destination = export_path.clone();
    tokio::task::spawn_blocking(move || derive_failure_log_file(&log_path, &destination, format, None))
        .await
        .map_err(|error| AppError::from(error.to_string()))?
        .map_err(|error| AppError::from(error.to_string()))?;

    let file = tokio::fs::File::open(&export_path).await.map_err(|error| AppError::from(error.to_string()))?;
    let content_type = match format {
        SqlFileFailureLogFormat::Txt => "text/plain; charset=utf-8",
        SqlFileFailureLogFormat::Csv => "text/csv; charset=utf-8",
    };
    let file_name = format!("sql-file-failures.{}", format.extension());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_DISPOSITION, super::export_download::attachment_content_disposition(&file_name))
        .body(Body::from_stream(tokio_util::io::ReaderStream::new(file)))
        .map_err(|error| AppError::from(error.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileFailureLogTextRequest {
    pub execution_id: String,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub keys: Option<Vec<SqlFileFailureLogKey>>,
}

/// Derived text for the clipboard, capped like the desktop command. Being over
/// the cap is a normal outcome (the UI suggests the file export), not an error.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlFileFailureLogTextResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub too_large: bool,
    pub limit_bytes: u64,
}

pub async fn sql_file_failure_log_text(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(body): Json<SqlFileFailureLogTextRequest>,
) -> Result<Json<SqlFileFailureLogTextResponse>, AppError> {
    let owner = web_failure_log_owner(&headers);
    let format = match body.format.as_deref() {
        Some(value) => SqlFileFailureLogFormat::parse(value)
            .ok_or_else(|| AppError::from(format!("Unsupported log format: {value}")))?,
        None => SqlFileFailureLogFormat::Txt,
    };
    let log_path = failure_log_path_for(&state.sql_file_failure_logs, &owner, &body.execution_id)?;
    let selection = body.keys.filter(|keys| !keys.is_empty()).map(|keys| keys.into_iter().collect());
    let limit = SQL_FILE_FAILURE_LOG_CLIPBOARD_MAX_BYTES;
    let derived =
        tokio::task::spawn_blocking(move || derive_failure_log_text(&log_path, format, selection.as_ref(), limit))
            .await
            .map_err(|error| AppError::from(error.to_string()))?;
    match derived {
        Ok(text) => Ok(Json(SqlFileFailureLogTextResponse { text: Some(text), too_large: false, limit_bytes: limit })),
        Err(SqlFileFailureLogDeriveError::TooLarge { limit }) => {
            Ok(Json(SqlFileFailureLogTextResponse { text: None, too_large: true, limit_bytes: limit }))
        }
        Err(error) => Err(AppError::from(error.to_string())),
    }
}

fn safe_uploaded_sql_path(tmp_dir: &Path, file_name: &str) -> Result<PathBuf, AppError> {
    let base_name = file_name.rsplit(['/', '\\']).find(|part| !part.is_empty()).unwrap_or("upload.sql").trim();
    if base_name.is_empty() || base_name == "." || base_name == ".." {
        return Err(AppError::from("Invalid SQL file name".to_string()));
    }
    let file_name = Path::new(base_name);
    let stem = file_name.file_stem().and_then(|stem| stem.to_str()).filter(|stem| !stem.is_empty()).unwrap_or("upload");
    let extension =
        file_name.extension().and_then(|extension| extension.to_str()).filter(|extension| !extension.is_empty());
    let unique_name = match extension {
        Some(extension) if extension.eq_ignore_ascii_case("gz") && stem.to_ascii_lowercase().ends_with(".sql") => {
            format!("{}-{}.sql.gz", &stem[..stem.len() - 4], Uuid::new_v4())
        }
        Some(extension) => format!("{stem}-{}.{}", Uuid::new_v4(), extension),
        None => format!("{stem}-{}", Uuid::new_v4()),
    };
    Ok(tmp_dir.join(unique_name))
}

#[cfg(test)]
fn cleanup_sql_file_uploads_older_than(tmp_dir: &Path, max_age: Duration) {
    cleanup_sql_file_uploads_except(tmp_dir, max_age, &HashSet::new(), false);
}

fn cleanup_sql_file_uploads_except(tmp_dir: &Path, max_age: Duration, active: &HashSet<String>, managed_only: bool) {
    let Ok(entries) = std::fs::read_dir(tmp_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if managed_only && !entry.file_name().to_string_lossy().starts_with("restore-") {
            continue;
        }
        if active.contains(&entry.file_name().to_string_lossy().into_owned()) {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        // Extracted `package-*` directories count too: a preview that never reaches execution
        // leaves them behind, and they must expire with the uploaded files.
        let expired =
            metadata.modified().ok().and_then(|modified| modified.elapsed().ok()).is_some_and(|age| age >= max_age);
        if !expired {
            continue;
        }
        if metadata.is_dir() {
            let _ = std::fs::remove_dir_all(path);
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// The frontend always sends the extracted `.sql` part paths as the execution
/// paths for a ZIP upload, never the original `.zip` path (that stays only in
/// `SqlFileRequest::file_path`), so routing to the ZIP-package incremental
/// -flush importer must be derived from those actual execution paths, not
/// from `req.file_path`'s extension. Web only ever extracts under the
/// `package-` prefix, and every path reaching here has already passed
/// `validated_uploaded_sql_path`, which confines it to the managed upload
/// tmp dir.
fn execution_targets_zip_package(file_paths: &[PathBuf]) -> bool {
    file_paths.iter().any(|path| {
        dbx_core::sql_file_zip_package::is_extracted_sql_zip_package_path(
            path,
            dbx_core::sql_file_zip_package::SQL_FILE_ZIP_EXTRACTION_DIR_PREFIX_WEB,
        )
    })
}

fn validated_uploaded_sql_path(data_dir: &Path, file_path: &str) -> Result<PathBuf, AppError> {
    let path = PathBuf::from(file_path);
    if !path.is_absolute() {
        return Err(AppError::from("File path must be absolute".to_string()));
    }

    let tmp_dir = data_dir.join("tmp").canonicalize().map_err(|e| AppError::from(e.to_string()))?;
    let canonical_path = path.canonicalize().map_err(|e| AppError::from(e.to_string()))?;
    if !canonical_path.starts_with(&tmp_dir) {
        return Err(AppError::from("File path must be inside the uploaded SQL directory".to_string()));
    }
    if restore_token_from_path(&canonical_path).is_some() {
        return Err(AppError::from("Backup preview expired or already consumed".to_string()));
    }
    Ok(canonical_path)
}

pub async fn sql_file_progress(
    State(state): State<Arc<WebState>>,
    AxumPath(execution_id): AxumPath<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, AppError> {
    // The client subscribes before it sends the execution request. Creating the
    // channel on demand prevents that SSE connection from racing the POST and
    // guarantees it is subscribed before the background task emits `Started`.
    let (tx, created) = {
        let mut channels = state.sse_channels.write().await;
        let created = !channels.contains_key(&execution_id);
        let tx = channels
            .entry(execution_id.clone())
            .or_insert_with(|| tokio::sync::broadcast::channel::<String>(256).0)
            .clone();
        (tx, created)
    };
    if created {
        let state = state.clone();
        tokio::spawn(async move {
            tokio::time::sleep(PENDING_SQL_FILE_PROGRESS_CHANNEL_TTL).await;
            if !state.sql_file_executions.read().await.contains_key(&execution_id) {
                state.remove_sse_channel(&execution_id).await;
            }
        });
    }
    let rx = tx.subscribe();
    Ok(crate::sse::sse_from_lossy_channel(rx))
}

pub async fn cancel_sql_file(
    State(state): State<Arc<WebState>>,
    Json(req): Json<CancelSqlFileRequest>,
) -> Json<serde_json::Value> {
    let executions = state.sql_file_executions.read().await;
    if let Some(token) = executions.get(&req.execution_id) {
        token.cancel();
        Json(serde_json::json!({ "cancelled": true }))
    } else {
        Json(serde_json::json!({ "cancelled": false }))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    /// The execution route now takes the session that owns the failure log, so
    /// these tests authenticate the same way the Web client does: a session that
    /// exists in `WebState::sessions` plus its `dbx_session` cookie.
    async fn authenticated_state(state: &WebState, token: &str) -> HeaderMap {
        state.sessions.write().await.insert(token.to_string());
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, format!("dbx_session={token}").parse().unwrap());
        headers
    }

    async fn restore_state(directory: &Path) -> WebState {
        let storage = dbx_core::persistence::test_storage::open(&directory.join("dbx.db")).await.unwrap();
        WebState::for_tests(Arc::new(dbx_core::connection::AppState::new(storage)), directory.to_path_buf())
    }

    fn settle_file(path: &Path) {
        let settled_time = SystemTime::now() - LOCAL_BACKUP_STABILITY_WINDOW - Duration::from_secs(5);
        std::fs::File::options().write(true).open(path).unwrap().set_modified(settled_time).unwrap();
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = 0xffff_ffff_u32;
        for &byte in bytes {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
            }
        }
        !crc
    }

    /// Writes a minimal valid stored-entry ZIP archive so `.zip` restore tests need no extra crate dependency.
    fn write_stored_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let mut buf = Vec::new();
        let mut central = Vec::new();
        for &(name, data) in entries {
            let offset = buf.len() as u32;
            let checksum = crc32(data);
            let name_bytes = name.as_bytes();
            let size = data.len() as u32;
            buf.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
            buf.extend_from_slice(&20u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&checksum.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&size.to_le_bytes());
            buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(name_bytes);
            buf.extend_from_slice(data);

            central.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&checksum.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }
        let central_offset = buf.len() as u32;
        let central_size = central.len() as u32;
        buf.extend_from_slice(&central);
        let count = entries.len() as u16;
        buf.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&count.to_le_bytes());
        buf.extend_from_slice(&central_size.to_le_bytes());
        buf.extend_from_slice(&central_offset.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        std::fs::write(path, buf).unwrap();
    }

    #[tokio::test]
    async fn web_execution_rejects_local_includes_before_reading_any_path() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let request = serde_json::from_value(serde_json::json!({
            "executionId": "includes", "connectionId": "missing", "database": "app",
            "filePath": "/not-an-upload/main.sql", "continueOnError": false, "resolveIncludes": true
        }))
        .unwrap();
        let error = execute_sql_file(
            State(state.clone()),
            HeaderMap::new(),
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] }),
        )
        .await
        .err()
        .unwrap();
        assert!(error.to_string().contains("only available in the desktop"));
        assert!(state.sql_file_executions.read().await.is_empty());
    }

    #[tokio::test]
    async fn restored_preview_streams_directly_via_opaque_handle_and_release_cannot_remove_the_backup() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let source = directory.path().join("backup.sql");
        std::fs::write(&source, "CREATE TABLE users (id INT);\nINSERT INTO users VALUES (1);\n").unwrap();
        settle_file(&source);
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        assert_eq!(preview["fileName"], "backup.sql");
        assert!(preview["preview"].as_str().unwrap().contains("INSERT INTO users"));
        let handle = preview["filePath"].as_str().unwrap().to_string();
        let handle_path = PathBuf::from(&handle);
        assert!(handle_path.starts_with(directory.path().join("tmp/sql_file")));
        assert_ne!(handle_path, source);
        // Zero-copy: no duplicate file is written under tmp/sql_file.
        assert!(!handle_path.exists());
        assert_eq!(std::fs::read_dir(directory.path().join("tmp/sql_file")).unwrap().count(), 0);
        // Refresh and table inspection resolve the opaque handle directly.
        let refreshed = refresh_sql_file_preview(
            State(state.clone()),
            Json(InspectSqlFileTablesRequest { file_path: handle.clone(), encoding: SqlFileEncoding::Auto }),
        )
        .await
        .unwrap();
        assert!(refreshed.0["preview"].as_str().unwrap().contains("INSERT INTO users"));
        let tables = inspect_sql_file_tables(
            State(state.clone()),
            Json(InspectSqlFileTablesRequest { file_path: handle.clone(), encoding: SqlFileEncoding::Auto }),
        )
        .await
        .unwrap();
        assert_eq!(tables.0.len(), 1);
        assert_eq!(tables.0[0].name, "users");
        // Releasing with an arbitrary path cannot invalidate the handle or touch the source.
        state.managed_sql_previews.release(source.to_str().unwrap());
        assert!(source.exists());
        assert!(resolve_readable_sql_file_path(&state, &handle).is_ok());
        // Releasing by cleanup token invalidates the handle without touching the source backup.
        let token = preview["cleanupToken"].as_str().unwrap();
        state.managed_sql_previews.release(token);
        state.managed_sql_previews.release(token);
        assert!(resolve_readable_sql_file_path(&state, &handle).is_err());
        assert!(std::fs::read_to_string(source).unwrap().contains("INSERT INTO users"));
    }

    #[tokio::test]
    async fn failed_backup_preview_and_symlinks_leave_no_managed_files() {
        let directory = tempfile::tempdir().unwrap();
        let state = restore_state(directory.path()).await;
        assert!(prepare_backup_preview(&state, directory.path().join("missing.sql")).await.is_err());
        let source = directory.path().join("invalid.sql.gz");
        std::fs::write(&source, "not gzip").unwrap();
        settle_file(&source);
        assert!(prepare_backup_preview(&state, source.clone()).await.is_err());
        #[cfg(unix)]
        {
            let target = directory.path().join("real.sql");
            std::fs::write(&target, "SELECT 1;").unwrap();
            settle_file(&target);
            let link = directory.path().join("link.sql");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(prepare_backup_preview(&state, link).await.is_err());
        }
        assert_eq!(std::fs::read_dir(directory.path().join("tmp/sql_file")).unwrap().count(), 0);
        assert!(source.exists());
    }

    #[tokio::test]
    async fn backup_preview_rejects_fresh_files_until_settled() {
        let directory = tempfile::tempdir().unwrap();
        let state = restore_state(directory.path()).await;
        let source = directory.path().join("copying.sql");
        std::fs::write(&source, "SELECT 1;\n").unwrap();
        let now = std::fs::metadata(&source).unwrap().modified().unwrap();

        let fresh_err = prepare_backup_preview_at(&state, source.clone(), now).await.unwrap_err();
        assert!(fresh_err.message.contains("modified too recently"), "got: {}", fresh_err.message);
        let just_before_window = now + LOCAL_BACKUP_STABILITY_WINDOW - Duration::from_millis(100);
        assert!(prepare_backup_preview_at(&state, source.clone(), just_before_window).await.is_err());

        let settled = now + LOCAL_BACKUP_STABILITY_WINDOW + Duration::from_secs(1);
        let preview = prepare_backup_preview_at(&state, source, settled).await.unwrap();
        assert_eq!(preview["fileName"], "copying.sql");
    }

    #[tokio::test]
    async fn direct_backup_restore_rejects_modified_or_replaced_file_after_preview() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let source = directory.path().join("prod.sql");
        std::fs::write(&source, "SELECT 1;\n").unwrap();
        settle_file(&source);

        // Case 1: content/size appended after preview -> rejected on both refresh and execution.
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle = preview["filePath"].as_str().unwrap().to_string();
        std::fs::write(&source, "SELECT 1;\nDROP TABLE users;\n").unwrap();
        let refresh_err = refresh_sql_file_preview(
            State(state.clone()),
            Json(InspectSqlFileTablesRequest { file_path: handle.clone(), encoding: SqlFileEncoding::Auto }),
        )
        .await
        .unwrap_err();
        assert!(refresh_err.message.contains("Backup file changed after preview"), "got: {}", refresh_err.message);
        let request = serde_json::from_value(serde_json::json!({
            "executionId": "toctou-size", "connectionId": "missing", "database": "app",
            "filePath": handle, "continueOnError": false
        }))
        .unwrap();
        let headers = authenticated_state(&state, "session-toctou").await;
        let exec_err = execute_sql_file(
            State(state.clone()),
            headers.clone(),
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] }),
        )
        .await
        .unwrap_err();
        assert!(exec_err.message.contains("Backup file changed after preview"), "got: {}", exec_err.message);

        // Case 2: same-length replacement with updated mtime -> rejected via mtime_ns check.
        std::fs::write(&source, "SELECT 1;\n").unwrap();
        settle_file(&source);
        let preview_same_len = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle_same_len = preview_same_len["filePath"].as_str().unwrap().to_string();
        let original_mtime = std::fs::metadata(&source).unwrap().modified().unwrap();
        let replacement = directory.path().join("replacement.tmp");
        std::fs::write(&replacement, "SELECT 2;\n").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(original_mtime + Duration::from_secs(1))
            .unwrap();
        std::fs::rename(&replacement, &source).unwrap();
        let claim_err =
            state.managed_sql_previews.resolve_and_claim(directory.path(), &[handle_same_len]).err().unwrap();
        assert!(claim_err.message.contains("Backup file changed after preview"), "got: {}", claim_err.message);
    }

    #[tokio::test]
    async fn zip_backup_preview_extracts_parts_claims_and_cleans_up_without_touching_source() {
        let directory = tempfile::tempdir().unwrap();
        let state = restore_state(directory.path()).await;
        let zip_source = directory.path().join("split-backup.zip");
        let manifest = serde_json::json!({
            "format": "dbx-sql-export-parts-v1",
            "sourceFileName": "split.sql",
            "parts": ["part1.sql", "part2.sql"]
        });
        write_stored_zip(
            &zip_source,
            &[
                ("part1.sql", b"CREATE TABLE items (id INT);\n"),
                ("part2.sql", b"INSERT INTO items VALUES (1);\n"),
                ("manifest.json", manifest.to_string().as_bytes()),
            ],
        );

        // Fresh .zip must be rejected by stability gate before extraction.
        let now = std::fs::metadata(&zip_source).unwrap().modified().unwrap();
        let fresh_err = prepare_backup_preview_at(&state, zip_source.clone(), now).await.unwrap_err();
        assert!(fresh_err.message.contains("modified too recently"), "got: {}", fresh_err.message);

        settle_file(&zip_source);
        let preview = prepare_backup_preview(&state, zip_source.clone()).await.unwrap();
        assert_eq!(preview["fileName"], "split-backup.zip");
        assert_eq!(preview["packagePartCount"], 2);
        assert!(preview["preview"].as_str().unwrap().contains("CREATE TABLE items"));
        let part_paths: Vec<String> = preview["packageFilePaths"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_string())
            .collect();
        assert_eq!(part_paths.len(), 2);
        assert!(execution_targets_zip_package(&part_paths.iter().map(PathBuf::from).collect::<Vec<_>>()));

        let token = preview["cleanupToken"].as_str().unwrap().to_string();
        let (resolved, leases) = state.managed_sql_previews.resolve_and_claim(directory.path(), &part_paths).unwrap();
        assert_eq!(resolved.len(), 2);
        assert!(resolved.iter().all(|file| file.is_managed_backup && file.expected_direct_backup.is_none()));
        let extracted_dir = PathBuf::from(&part_paths[0]).parent().unwrap().to_path_buf();
        assert!(extracted_dir.exists());

        drop(leases);
        assert!(!state.managed_sql_previews.is_tracked(&token));
        assert!(!extracted_dir.exists());
        assert!(zip_source.exists());
    }

    #[tokio::test]
    async fn server_backup_restore_exceeding_upload_limit_streams_without_copy_or_limit_error() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        // Configure the smallest possible HTTP upload limit (1 MiB).
        state.app.storage.save_sql_file_upload_max_mb(1).await.unwrap();
        let large_backup = directory.path().join("prod-large.sql");
        let mut content = String::from("CREATE TABLE orders (id INT);\n");
        while content.len() <= 2 * 1024 * 1024 {
            content.push_str("INSERT INTO orders VALUES (1);\n");
        }
        std::fs::write(&large_backup, &content).unwrap();
        settle_file(&large_backup);
        assert!(std::fs::metadata(&large_backup).unwrap().len() > 1024 * 1024);

        // Preview, refresh, table scan, and execution must all succeed above the HTTP upload cap.
        let preview = prepare_backup_preview(&state, large_backup.clone()).await.unwrap();
        assert_eq!(preview["fileName"], "prod-large.sql");
        assert_eq!(preview["sizeBytes"].as_u64().unwrap(), content.len() as u64);
        assert_eq!(std::fs::read_dir(directory.path().join("tmp/sql_file")).unwrap().count(), 0);

        let handle = preview["filePath"].as_str().unwrap().to_string();
        let refreshed = refresh_sql_file_preview(
            State(state.clone()),
            Json(InspectSqlFileTablesRequest { file_path: handle.clone(), encoding: SqlFileEncoding::Auto }),
        )
        .await
        .unwrap();
        assert!(refreshed.0["preview"].as_str().unwrap().contains("CREATE TABLE orders"));

        let request = serde_json::from_value(serde_json::json!({
            "executionId": "large-backup-run", "connectionId": "missing", "database": "app",
            "filePath": handle, "continueOnError": false
        }))
        .unwrap();
        let mut rx = {
            let mut channels = state.sse_channels.write().await;
            channels
                .entry("large-backup-run".to_string())
                .or_insert_with(|| tokio::sync::broadcast::channel::<String>(256).0)
                .subscribe()
        };
        let headers = authenticated_state(&state, "session-large").await;
        let response = execute_sql_file(
            State(state.clone()),
            headers,
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] }),
        )
        .await
        .unwrap();
        assert_eq!(response.0["executionId"], "large-backup-run");
        let mut events = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Ok(msg) = rx.recv().await {
                let done = msg.contains("\"error\"") || msg.contains("\"done\"");
                events.push(msg);
                if done {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert!(
            events.iter().all(|event| !event.contains("File too large")),
            "managed backup restore must not hit HTTP upload limit: {events:?}"
        );
        assert!(large_backup.exists());
    }

    #[tokio::test]
    async fn streaming_upload_writes_chunks_and_cleans_up_when_limit_exceeded() {
        let directory = tempfile::tempdir().unwrap();
        let ok_path = directory.path().join("ok.sql");
        let ok_stream = futures::stream::iter([
            Ok::<Bytes, &str>(Bytes::from_static(b"SELECT 1;\n")),
            Ok::<Bytes, &str>(Bytes::from_static(b"SELECT 2;\n")),
        ]);
        let written = write_sql_upload_stream(ok_stream, &ok_path, 32).await.unwrap();
        assert_eq!(written, 20);
        assert_eq!(std::fs::read_to_string(&ok_path).unwrap(), "SELECT 1;\nSELECT 2;\n");

        let too_large_path = directory.path().join("too-large.sql");
        let overflow_stream = futures::stream::iter([
            Ok::<Bytes, &str>(Bytes::from_static(b"12345678")),
            Ok::<Bytes, &str>(Bytes::from_static(b"90123456")),
        ]);
        let error = write_sql_upload_stream(overflow_stream, &too_large_path, 10).await.unwrap_err();
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(error.message.contains("File too large: 16 bytes (max 10 bytes)"));
        assert!(!too_large_path.exists());
    }

    #[tokio::test]
    async fn forged_restore_handles_are_rejected_without_reading_disk() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let tmp = directory.path().join("tmp/sql_file/restore-forged");
        std::fs::create_dir_all(&tmp).unwrap();
        let forged = tmp.join("secret.sql");
        std::fs::write(&forged, "SELECT 1;").unwrap();
        assert!(resolve_readable_sql_file_path(&state, forged.to_str().unwrap()).is_err());
        assert!(validated_uploaded_sql_path(directory.path(), forged.to_str().unwrap()).is_err());
    }

    #[tokio::test]
    async fn consumed_preview_survives_release_and_expiry_until_execution_finishes() {
        let directory = tempfile::tempdir().unwrap();
        let state = restore_state(directory.path()).await;
        let source = directory.path().join("backup.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();
        settle_file(&source);
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle = preview["filePath"].as_str().unwrap().to_string();
        let token = preview["cleanupToken"].as_str().unwrap();
        let paths = vec![handle];
        let (resolved, execution) = state.managed_sql_previews.resolve_and_claim(directory.path(), &paths).unwrap();
        assert_eq!(resolved.len(), 1);
        assert!(resolved[0].is_managed_backup);
        assert_eq!(resolved[0].path, source.canonicalize().unwrap());
        assert!(state.managed_sql_previews.resolve_and_claim(directory.path(), &paths).is_err());
        state.managed_sql_previews.release(token);
        state.managed_sql_previews.cleanup(&directory.path().join("tmp/sql_file"), Duration::ZERO, true);
        assert!(state.managed_sql_previews.is_tracked(token));
        drop(execution);
        assert!(!state.managed_sql_previews.is_tracked(token));
        assert!(source.exists());
    }

    #[tokio::test]
    async fn expired_and_abandoned_previews_are_removed_without_touching_ordinary_uploads() {
        let directory = tempfile::tempdir().unwrap();
        let state = restore_state(directory.path()).await;
        let source = directory.path().join("backup.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();
        settle_file(&source);
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle = preview["filePath"].as_str().unwrap();
        let token = preview["cleanupToken"].as_str().unwrap();
        let tmp = directory.path().join("tmp/sql_file");
        let abandoned = tmp.join("restore-abandoned");
        std::fs::create_dir(&abandoned).unwrap();
        std::fs::write(abandoned.join("backup.sql"), "SELECT 2;").unwrap();
        let upload = tmp.join("upload.sql");
        std::fs::write(&upload, "SELECT 3;").unwrap();
        state.managed_sql_previews.cleanup(&tmp, Duration::ZERO, true);
        assert!(!state.managed_sql_previews.is_tracked(token));
        assert!(resolve_readable_sql_file_path(&state, handle).is_err());
        assert!(!abandoned.exists());
        assert!(upload.exists());
        assert!(source.exists());
    }

    #[tokio::test]
    async fn execution_failure_releases_the_managed_handle() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let source = directory.path().join("backup.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();
        settle_file(&source);
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle = preview["filePath"].as_str().unwrap().to_string();
        let token = preview["cleanupToken"].as_str().unwrap().to_string();
        let request = serde_json::from_value(serde_json::json!({
            "executionId": "restore-error", "connectionId": "missing", "database": "app",
            "filePath": handle, "continueOnError": false
        }))
        .unwrap();
        let headers = authenticated_state(&state, "session-restore").await;
        let response = execute_sql_file(
            State(state.clone()),
            headers,
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] }),
        )
        .await
        .unwrap();
        assert_eq!(response.0["executionId"], "restore-error");
        tokio::time::timeout(Duration::from_secs(5), async {
            while state.managed_sql_previews.is_tracked(&token) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(source.exists());
        assert!(!state.sql_file_executions.read().await.contains_key("restore-error"));
    }

    #[tokio::test]
    async fn duplicate_execution_releases_the_new_preview_without_cancelling_the_existing_job() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let source = directory.path().join("backup.sql");
        std::fs::write(&source, "SELECT 1;").unwrap();
        settle_file(&source);
        let preview = prepare_backup_preview(&state, source.clone()).await.unwrap();
        let handle = preview["filePath"].as_str().unwrap().to_string();
        let preview_token = preview["cleanupToken"].as_str().unwrap().to_string();
        let token = CancellationToken::new();
        state.sql_file_executions.write().await.insert("existing-job".into(), token.clone());
        let request = serde_json::from_value(serde_json::json!({
            "executionId": "existing-job", "connectionId": "missing", "database": "app",
            "filePath": handle, "continueOnError": false
        }))
        .unwrap();
        let headers = authenticated_state(&state, "session-existing").await;
        assert!(execute_sql_file(
            State(state.clone()),
            headers,
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] })
        )
        .await
        .is_err());
        assert!(!state.managed_sql_previews.is_tracked(&preview_token));
        assert!(source.exists());
        assert!(!token.is_cancelled());
        assert!(state.sql_file_executions.read().await.contains_key("existing-job"));
    }

    #[test]
    fn failure_log_owner_falls_back_to_a_shared_owner_without_a_session_cookie() {
        // Deployments with password protection disabled never log in, so the
        // browser sends no `dbx_session`; everything must still work.
        assert_eq!(web_failure_log_owner(&HeaderMap::new()), ANONYMOUS_FAILURE_LOG_OWNER);

        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "dbx_session=session-token-1".parse().unwrap());
        assert_eq!(web_failure_log_owner(&headers), "session-token-1");
    }

    #[tokio::test]
    async fn anonymous_deployment_executes_sql_files_without_a_session_cookie() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let upload_dir = directory.path().join("tmp").join("sql_file");
        std::fs::create_dir_all(&upload_dir).unwrap();
        let file = upload_dir.join("upload-anon.sql");
        std::fs::write(&file, "SELECT 1;").unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "executionId": "anon-run", "connectionId": "missing", "database": "app",
            "filePath": file, "continueOnError": false
        }))
        .unwrap();
        let response = execute_sql_file(
            State(state.clone()),
            HeaderMap::new(),
            Json(SqlFileExecuteWrapper { request, file_paths: vec![] }),
        )
        .await
        .unwrap();
        assert_eq!(response.0["executionId"], "anon-run");
        // Drain the spawned run; the connection id does not exist, so it fails
        // immediately and registers its (empty) failure log under the shared owner.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if !state.sql_file_executions.read().await.contains_key("anon-run") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(state.sql_file_failure_logs.info(ANONYMOUS_FAILURE_LOG_OWNER, "anon-run").is_some());
    }

    #[tokio::test]
    async fn failure_log_info_without_a_session_reads_the_shared_owner_log() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(restore_state(directory.path()).await);
        let log_dir = directory.path().join("sql-file-logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        let path = log_dir.join("exec-anon.jsonl");
        std::fs::write(&path, "{}\n").unwrap();
        let handle = dbx_core::sql_file_import::SqlFileFailureLogHandle::unavailable("test".to_string());
        state.sql_file_failure_logs.register(
            ANONYMOUS_FAILURE_LOG_OWNER,
            "exec-anon",
            Some(path),
            handle.status_probe(),
        );
        let response =
            sql_file_failure_log_info(State(state.clone()), AxumPath("exec-anon".to_string()), HeaderMap::new())
                .await
                .unwrap();
        assert!(response.0.is_some());

        // A real session token still scopes lookups to that session.
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "dbx_session=session-token-2".parse().unwrap());
        let response =
            sql_file_failure_log_info(State(state), AxumPath("exec-anon".to_string()), headers).await.unwrap();
        assert!(response.0.is_none());
    }

    #[test]
    fn zip_package_routing_is_selected_from_extracted_part_paths_not_the_original_zip_name() {
        // Regression for PR #10632 review: the frontend sends the extracted
        // `.sql` part paths as execution paths, never the original `.zip`
        // upload path, so routing must key off the actual paths, not
        // `req.file_path`'s extension.
        let zip_upload_part_paths = vec![
            PathBuf::from("/data/tmp/sql_file/package-11111111-1111-1111-1111-111111111111/00001-dump.sql"),
            PathBuf::from("/data/tmp/sql_file/package-11111111-1111-1111-1111-111111111111/00002-dump.sql"),
        ];
        assert!(execution_targets_zip_package(&zip_upload_part_paths));

        let ordinary_upload_paths = vec![PathBuf::from("/data/tmp/sql_file/upload-22222222.sql")];
        assert!(!execution_targets_zip_package(&ordinary_upload_paths));

        // A single-file (non-multi-file) request always executes exactly the
        // `req.file_path` value as its only path, so this also exercises the
        // no-`file_paths`-supplied call shape from `execute_sql_file`.
        let single_zip_part_as_sole_path = vec![PathBuf::from("/data/tmp/sql_file/package-33333333/00001-dump.sql")];
        assert!(execution_targets_zip_package(&single_zip_part_as_sole_path));

        // Desktop extraction dirs (`dbx-sql-package-`, under the OS temp dir)
        // are not this site's to match: web only ever extracts `package-*`
        // dirs, and the generic name must not pull user directories into the
        // ZIP importer or its cleanup.
        let desktop_style_paths = vec![PathBuf::from("/tmp/dbx-sql-package-44444444/00001-dump.sql")];
        assert!(!execution_targets_zip_package(&desktop_style_paths));
    }

    #[test]
    fn sql_file_upload_limit_defaults_and_clamps() {
        assert_eq!(SQL_FILE_UPLOAD_MAX_BYTES, 1024 * 1024 * 1024);
        assert_eq!(sql_file_upload_max_bytes_from_value(None), SQL_FILE_UPLOAD_MAX_BYTES);
        assert_eq!(sql_file_upload_max_bytes_from_value(Some("")), SQL_FILE_UPLOAD_MAX_BYTES);
        assert_eq!(sql_file_upload_max_bytes_from_value(Some("0")), SQL_FILE_UPLOAD_MAX_BYTES);
        assert_eq!(sql_file_upload_max_bytes_from_value(Some("512")), 512 * 1024 * 1024);
        assert_eq!(sql_file_upload_max_bytes_from_value(Some("1")), 1024 * 1024);
        assert_eq!(sql_file_upload_max_bytes_from_value(Some("99999")), 4096 * 1024 * 1024);
        assert_eq!(sql_file_upload_max_bytes_from_env_override(None), None);
        assert_eq!(sql_file_upload_max_bytes_from_env_override(Some("0")), None);
        assert_eq!(sql_file_upload_max_bytes_from_env_override(Some("bad")), None);
        assert_eq!(sql_file_upload_max_bytes_from_env_override(Some("2048")), Some(2048_u64 * 1024 * 1024));
        assert_eq!(sql_file_upload_max_bytes_from_env_override(Some("99999")), Some(4096_u64 * 1024 * 1024));
    }

    #[test]
    fn uploaded_sql_paths_are_unique_and_keep_the_extension() {
        let data_dir = std::env::temp_dir().join(format!("dbx-web-sql-file-test-{}", uuid::Uuid::new_v4()));
        let tmp_dir = data_dir.join("tmp");

        let first = match safe_uploaded_sql_path(&tmp_dir, "../outside.sql") {
            Ok(path) => path,
            Err(error) => panic!("{}", error.message),
        };
        let second = match safe_uploaded_sql_path(&tmp_dir, "nested/outside.sql") {
            Ok(path) => path,
            Err(error) => panic!("{}", error.message),
        };

        assert!(first.starts_with(&tmp_dir));
        assert!(second.starts_with(&tmp_dir));
        assert_ne!(first, second);
        assert_eq!(first.extension().and_then(|extension| extension.to_str()), Some("sql"));
        let compressed = safe_uploaded_sql_path(&tmp_dir, "backup.sql.gz").unwrap();
        assert!(compressed.file_name().unwrap().to_string_lossy().ends_with(".sql.gz"));
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn execution_path_must_stay_inside_uploaded_tmp_dir() {
        let data_dir = std::env::temp_dir().join(format!("dbx-web-sql-file-test-{}", uuid::Uuid::new_v4()));
        let tmp_dir = data_dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let outside = data_dir.join("outside.sql");
        std::fs::write(&outside, "select 1;").unwrap();

        let result = validated_uploaded_sql_path(&data_dir, &outside.to_string_lossy());

        assert!(result.is_err());
        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn expired_sql_file_uploads_are_removed() {
        let tmp_dir = std::env::temp_dir().join(format!("dbx-web-sql-file-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let upload = tmp_dir.join("upload.sql");
        std::fs::write(&upload, "select 1;").unwrap();

        cleanup_sql_file_uploads_older_than(&tmp_dir, Duration::ZERO);

        assert!(!upload.exists());
        let _ = std::fs::remove_dir_all(tmp_dir);
    }
}

#[cfg(test)]
mod failure_log_route_tests {
    use super::*;
    use dbx_core::sql_file_import::{SqlFileFailureLogHandle, SqlFileFailureLogRegistry};
    use std::path::PathBuf;

    /// The registry reports a log whose file is gone as unavailable, so these
    /// fixtures must point at a file that really exists.
    fn registry_with_log(dir: &Path, owner: &str, execution_id: &str) -> (SqlFileFailureLogRegistry, PathBuf) {
        let path = dir.join(format!("{execution_id}.jsonl"));
        std::fs::write(
            &path, b"{}
",
        )
        .unwrap();
        let registry = SqlFileFailureLogRegistry::new();
        let handle = SqlFileFailureLogHandle::unavailable("test".to_string());
        registry.register(owner, execution_id, Some(path.clone()), handle.status_probe());
        (registry, path)
    }

    #[test]
    fn failure_log_lookup_serves_the_owning_session_only() {
        let dir = tempfile::tempdir().unwrap();
        let (registry, path) = registry_with_log(dir.path(), "session-a", "exec-1");

        assert_eq!(failure_log_path_for(&registry, "session-a", "exec-1").unwrap(), path);
        // A session that guesses another session's execution id gets nothing.
        assert!(failure_log_path_for(&registry, "session-b", "exec-1").is_err());
        // So does an unknown execution id for the owning session.
        assert!(failure_log_path_for(&registry, "session-a", "exec-2").is_err());
    }

    #[test]
    fn failure_log_lookup_explains_a_log_whose_file_disappeared() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("exec.jsonl");
        std::fs::write(
            &path, b"{}
",
        )
        .unwrap();
        let registry = SqlFileFailureLogRegistry::new();
        let handle = SqlFileFailureLogHandle::unavailable("test".to_string());
        registry.register("session-a", "exec-1", Some(path.clone()), handle.status_probe());
        assert!(failure_log_path_for(&registry, "session-a", "exec-1").is_ok());

        // Retention prunes a finished log: the route must say so instead of
        // streaming a path that no longer resolves.
        std::fs::remove_file(&path).unwrap();
        let error = failure_log_path_for(&registry, "session-a", "exec-1").unwrap_err();
        assert!(error.message.contains("no longer exists"), "got: {}", error.message);
    }

    #[test]
    fn failure_log_lookup_rejects_a_log_without_a_file() {
        let registry = SqlFileFailureLogRegistry::new();
        let handle = SqlFileFailureLogHandle::unavailable("no file".to_string());
        registry.register("session-a", "exec-1", None, handle.status_probe());

        // An unavailable log has no path to export; the route must fail rather
        // than stream something that does not exist.
        assert!(failure_log_path_for(&registry, "session-a", "exec-1").is_err());
    }
}
