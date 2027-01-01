//! Session-scoped bridge for the private loopback server launched by the
//! Linux compatibility client. Regular browser servers do not mount it.
use std::sync::Arc;

use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};
use dbx_core::{backend_error::BackendError, db, query};
use serde::Deserialize;

use crate::{auth, error::AppError, state::WebState};

pub fn router() -> Router<Arc<WebState>> {
    Router::new()
        .route("/query/manual/begin", post(begin))
        .route("/query/manual/execute", post(execute))
        .route("/query/manual/commit", post(commit))
        .route("/query/manual/rollback", post(rollback))
        .route("/query/manual/close-result", post(close_result))
}

fn failure(error: String) -> AppError {
    if let Some(error) = query::sqlserver_manual_transaction::backend_error(&error) {
        return AppError::from(error);
    }
    if query::is_manual_transaction_session_expired_error(&error) {
        return expired();
    }
    AppError::from(error)
}

fn expired() -> AppError {
    AppError::from(BackendError::from_manual_transaction_session_expired())
}

fn owner(headers: &HeaderMap) -> Result<String, AppError> {
    if super::mcp_policy::is_mcp_request(headers) {
        return Err(AppError::forbidden("Desktop session required"));
    }
    auth::session_token_from_headers(headers).ok_or_else(|| AppError::forbidden("Missing desktop session"))
}

async fn check(state: &WebState, headers: &HeaderMap, id: &str) -> Result<(), AppError> {
    let token = owner(headers)?;
    if !state.sessions.read().await.contains_key(&token) || state.manual_transactions.read().await.get(id) != Some(&token) {
        return Err(expired());
    }
    Ok(())
}

// Revoke access immediately and release pinned connections outside the
// session lock, including when a password change invalidates other logins.
pub async fn revoke_logged_out(state: &WebState) {
    let removed = {
        let sessions = state.sessions.read().await;
        let mut owners = state.manual_transactions.write().await;
        let mut removed = Vec::new();
        owners.retain(|id, token| {
            if sessions.contains_key(token) {
                return true;
            }
            removed.push(id.clone());
            false
        });
        removed
    };
    for id in removed {
        let _ = query::rollback_manual_transaction(&state.app, &id).await;
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Begin {
    connection_id: String,
    database: String,
    schema: Option<String>,
    catalog: Option<String>,
}

async fn begin(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(req): Json<Begin>,
) -> Result<Json<String>, AppError> {
    let token = owner(&headers)?;
    let id = query::begin_manual_transaction(
        &state.app,
        &req.connection_id,
        &req.database,
        req.schema.as_deref(),
        req.catalog.as_deref(),
    )
    .await
    .map_err(failure)?;
    let sessions = state.sessions.read().await;
    if !sessions.contains_key(&token) {
        drop(sessions);
        let _ = query::rollback_manual_transaction(&state.app, &id).await;
        return Err(expired());
    }
    // Core removes idle sessions and sessions closed during disconnect.
    let live = state.app.transaction_sessions.read().await;
    let mut owners = state.manual_transactions.write().await;
    owners.retain(|id, _| live.contains_key(id));
    owners.insert(id.clone(), token);
    Ok(Json(id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Execute {
    txn_session_id: String,
    sql: String,
    database: String,
    schema: Option<String>,
    max_rows: Option<usize>,
    table_data_preview: Option<bool>,
    page_size: Option<usize>,
    result_session_id: Option<String>,
    classification_sql: Option<String>,
    execution_id: Option<String>,
    timeout_secs: Option<u64>,
    bound_statements: Option<Vec<db::BlobBoundStatement>>,
    defer_lobs: Option<bool>,
    report_compilation_errors: Option<bool>,
    /// Opt in to returning collected results plus a synthesized error result
    /// when a statement failure rolls the manual transaction back (#16290).
    /// Defaults off so callers relying on the rejection contract keep it.
    preserve_partial_results: Option<bool>,
}

async fn execute(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(req): Json<Execute>,
) -> Result<Json<Vec<query::ExecuteMultiResult>>, AppError> {
    check(&state, &headers, &req.txn_session_id).await?;
    let options = query::ManualTransactionExecutionOptions {
        exact_text: false,
        max_rows: req.max_rows,
        table_data_preview: req.table_data_preview.unwrap_or(false),
        page_size: req.page_size,
        agent_export_page_bytes: None,
        result_session_id: req.result_session_id,
        classification_sql: req.classification_sql,
        execution_id: req.execution_id,
        timeout_secs: req.timeout_secs,
        bound_statements: req.bound_statements,
        defer_lobs: req.defer_lobs.unwrap_or(false),
        report_compilation_errors: req.report_compilation_errors.unwrap_or(false),
        preserve_partial_results: req.preserve_partial_results.unwrap_or(false),
    };
    query::execute_in_manual_transaction_with_options(
        &state.app,
        &req.txn_session_id,
        &req.sql,
        &req.database,
        req.schema.as_deref(),
        options,
    )
    .await
    .map(Json)
    .map_err(failure)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct End {
    txn_session_id: String,
}

async fn finish(
    state: Arc<WebState>,
    headers: HeaderMap,
    req: End,
    commit: bool,
) -> Result<Json<db::QueryResult>, AppError> {
    let id = &req.txn_session_id;
    check(&state, &headers, id).await?;
    let result = if commit {
        query::commit_manual_transaction(&state.app, id).await
    } else {
        query::rollback_manual_transaction(&state.app, id).await
    };
    if !state.app.transaction_sessions.read().await.contains_key(id) {
        state.manual_transactions.write().await.remove(id);
    }
    result.map(Json).map_err(failure)
}

async fn commit(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(req): Json<End>,
) -> Result<Json<db::QueryResult>, AppError> {
    finish(state, headers, req, true).await
}

async fn rollback(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(req): Json<End>,
) -> Result<Json<db::QueryResult>, AppError> {
    finish(state, headers, req, false).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Close {
    connection_id: String,
    txn_session_id: String,
    session_id: String,
}

async fn close_result(
    State(state): State<Arc<WebState>>,
    headers: HeaderMap,
    Json(req): Json<Close>,
) -> Result<Json<bool>, AppError> {
    check(&state, &headers, &req.txn_session_id).await?;
    query::close_manual_transaction_query_session(&state.app, &req.connection_id, &req.txn_session_id, &req.session_id)
        .await
        .map(Json)
        .map_err(failure)
}
