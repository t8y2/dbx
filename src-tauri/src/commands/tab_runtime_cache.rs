use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use dbx_core::connection::AppState;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheWriteMetadata {
    key: String,
    row_count: i64,
    column_count: i64,
    owner_id: Option<String>,
}

fn cache_write_metadata(header: &[u8]) -> Result<CacheWriteMetadata, String> {
    let bytes = BASE64.decode(header).map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

// Only the small metadata header is text. The already encoded MessagePack
// payload stays binary across the desktop IPC boundary in both directions.
#[tauri::command]
pub async fn save_tab_runtime_cache_bytes(
    state: State<'_, Arc<AppState>>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let header = request.headers().get("x-dbx-cache").ok_or("Missing cache metadata")?;
    let metadata = cache_write_metadata(header.as_bytes())?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary result cache payload".into());
    };
    state
        .storage
        .save_tab_runtime_cache(
            &metadata.key,
            bytes.clone(),
            metadata.row_count,
            metadata.column_count,
            metadata.owner_id,
        )
        .await
}

#[tauri::command]
pub async fn load_tab_runtime_cache_bytes(
    state: State<'_, Arc<AppState>>,
    key: String,
) -> Result<tauri::ipc::Response, String> {
    let entry = state.storage.load_tab_runtime_cache(&key).await?;
    // An encoded snapshot is never empty. Reserve zero bytes for cache misses.
    Ok(tauri::ipc::Response::new(entry.map(|entry| entry.payload).unwrap_or_default()))
}

fn persist_recovery(directory: &std::path::Path, stem: &str, sql: &[u8]) -> Result<String, String> {
    use std::io::Write;
    if stem.is_empty()
        || stem.len() > 120
        || !stem.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Invalid SQL recovery file name".into());
    }
    std::fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let path = directory.join(format!("{stem}.sql"));
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    file.write_all(sql).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(&path).map_err(|e| e.error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_open_tab_recovery(app: tauri::AppHandle, stem: String, sql: String) -> Result<String, String> {
    let directory = app.state::<crate::data_dir::DataDirResolution>().data_dir.join("open-tab-recovery");
    tauri::async_runtime::spawn_blocking(move || persist_recovery(&directory, &stem, sql.as_bytes()))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tab_runtime_cache_tests {
    use super::*;

    #[test]
    fn binary_metadata_keeps_unicode_and_rejects_incomplete_requests() {
        let encoded = BASE64.encode(r#"{"key":"tab:一","rowCount":13,"columnCount":2,"ownerId":"db:一"}"#);
        let data = cache_write_metadata(encoded.as_bytes()).unwrap();
        assert_eq!(
            (data.key.as_str(), data.row_count, data.column_count, data.owner_id.as_deref()),
            ("tab:一", 13, 2, Some("db:一"))
        );
        assert!(cache_write_metadata(b"e30=").is_err());
        assert!(cache_write_metadata(b"??").is_err());
    }

    #[test]
    fn recovery_replaces_in_place_and_rejects_paths() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("recovery");
        let path = persist_recovery(&directory, "a-b.1", b"select 1").unwrap();
        assert_eq!(persist_recovery(&directory, "a-b.1", "select '二'".as_bytes()).unwrap(), path);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "select '二'");
        for name in ["", "../other", "dir\\file", "/absolute"] {
            assert!(persist_recovery(&directory, name, b"invalid").is_err());
        }
        assert_eq!(std::fs::read_dir(directory).unwrap().count(), 1);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTabRuntimeCacheResponse {
    pub key: String,
    pub payload_base64: String,
    pub row_count: i64,
    pub column_count: i64,
    pub byte_size: i64,
    pub updated_at: String,
    pub created_at: i64,
    pub last_accessed_at: i64,
    pub owner_id: Option<String>,
}

#[tauri::command]
pub async fn save_tab_runtime_cache(
    state: State<'_, Arc<AppState>>,
    key: String,
    payload_base64: String,
    row_count: i64,
    column_count: i64,
    owner_id: Option<String>,
) -> Result<(), String> {
    let payload = BASE64.decode(payload_base64).map_err(|e| e.to_string())?;
    state.storage.save_tab_runtime_cache(&key, payload, row_count, column_count, owner_id).await
}

#[tauri::command]
pub async fn load_tab_runtime_cache(
    state: State<'_, Arc<AppState>>,
    key: String,
) -> Result<Option<LoadTabRuntimeCacheResponse>, String> {
    let entry = state.storage.load_tab_runtime_cache(&key).await?;
    Ok(entry.map(|entry| LoadTabRuntimeCacheResponse {
        key: entry.key,
        payload_base64: BASE64.encode(entry.payload),
        row_count: entry.row_count,
        column_count: entry.column_count,
        byte_size: entry.byte_size,
        updated_at: entry.updated_at,
        created_at: entry.created_at,
        last_accessed_at: entry.last_accessed_at,
        owner_id: entry.owner_id,
    }))
}

#[tauri::command]
pub async fn list_tab_runtime_cache_metadata(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<dbx_core::storage::TabRuntimeCacheMetadata>, String> {
    state.storage.list_tab_runtime_cache_metadata().await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneTabRuntimeCacheRequest {
    pub live_keys: Vec<String>,
    pub max_bytes: i64,
    pub orphan_grace_ms: i64,
    pub max_age_ms: Option<i64>,
}

#[tauri::command]
pub async fn prune_tab_runtime_cache(
    state: State<'_, Arc<AppState>>,
    request: PruneTabRuntimeCacheRequest,
) -> Result<dbx_core::storage::TabRuntimeCachePruneResult, String> {
    state
        .storage
        .prune_tab_runtime_cache(request.live_keys, request.max_bytes, request.orphan_grace_ms, request.max_age_ms)
        .await
}

#[tauri::command]
pub async fn delete_tab_runtime_cache_owner(
    state: State<'_, Arc<AppState>>,
    owner_id: String,
) -> Result<usize, String> {
    state.storage.delete_tab_runtime_cache_owner(&owner_id).await
}

#[tauri::command]
pub async fn delete_tab_runtime_cache(state: State<'_, Arc<AppState>>, key: String) -> Result<(), String> {
    state.storage.delete_tab_runtime_cache(&key).await
}
