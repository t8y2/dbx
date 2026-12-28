use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use dbx_core::saved_sql::{SavedSqlFile, SavedSqlFolder, SavedSqlLibrary, SavedSqlTargetUpdate};

use crate::error::AppError;
use crate::state::WebState;

pub async fn load_saved_sql_library(State(state): State<Arc<WebState>>) -> Result<Json<SavedSqlLibrary>, AppError> {
    let library = state.app.storage.load_saved_sql_library_summary().await.map_err(AppError::from)?;
    Ok(Json(library))
}

pub async fn load_saved_sql_file(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<Option<SavedSqlFile>>, AppError> {
    let file = state.app.storage.load_saved_sql_file(&id).await.map_err(AppError::from)?;
    Ok(Json(file))
}

pub async fn save_saved_sql_folder(
    State(state): State<Arc<WebState>>,
    Json(folder): Json<SavedSqlFolder>,
) -> Result<Json<SavedSqlFolder>, AppError> {
    state.app.storage.save_saved_sql_folder(&folder).await.map_err(AppError::from)?;
    Ok(Json(folder))
}

pub async fn delete_saved_sql_folder(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
) -> Result<Json<()>, AppError> {
    state.app.storage.delete_saved_sql_folder(&id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

#[derive(serde::Deserialize)]
pub struct SaveFileOptions {
    #[serde(default)]
    restore: bool,
}

pub async fn save_saved_sql_file(
    State(state): State<Arc<WebState>>,
    Query(options): Query<SaveFileOptions>,
    Json(file): Json<SavedSqlFile>,
) -> Result<Json<SavedSqlFile>, AppError> {
    if options.restore {
        state.app.storage.restore_saved_sql_file(&file).await.map_err(AppError::from)?;
    } else {
        state.app.storage.save_saved_sql_file(&file).await.map_err(AppError::from)?;
    }
    Ok(Json(file))
}

pub async fn update_saved_sql_targets(
    State(state): State<Arc<WebState>>,
    Json(updates): Json<Vec<SavedSqlTargetUpdate>>,
) -> Result<Json<Vec<Option<String>>>, AppError> {
    let errors = state.app.storage.update_saved_sql_targets(updates).await.map_err(AppError::from)?;
    Ok(Json(errors))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteFileOptions {
    #[serde(default)]
    undo_snapshot: bool,
}

pub async fn delete_saved_sql_file(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
    Query(options): Query<DeleteFileOptions>,
) -> Result<Json<Option<SavedSqlFile>>, AppError> {
    if options.undo_snapshot {
        return state.app.storage.take_saved_sql_file(&id).await.map(Json).map_err(AppError::from);
    }
    state.app.storage.delete_saved_sql_file(&id).await.map_err(AppError::from)?;
    Ok(Json(None))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreFileLocation {
    from_folder_id: Option<String>,
    to_folder_id: Option<String>,
    order_index: i64,
}

pub async fn restore_saved_sql_file_location(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
    Json(location): Json<RestoreFileLocation>,
) -> Result<Json<()>, AppError> {
    state
        .app
        .storage
        .restore_saved_sql_file_location(id, location.from_folder_id, location.to_folder_id, location.order_index)
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultQueryContent {
    sql: String,
    updated_at: String,
}

pub async fn save_default_query_content(
    State(state): State<Arc<WebState>>,
    Path(id): Path<String>,
    Json(content): Json<DefaultQueryContent>,
) -> Result<Json<()>, AppError> {
    state
        .app
        .storage
        .save_default_query_content(&id, &content.sql, &content.updated_at)
        .await
        .map_err(AppError::from)?;
    Ok(Json(()))
}
