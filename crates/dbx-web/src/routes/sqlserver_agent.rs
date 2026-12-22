use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use dbx_core::db::sqlserver::{SqlServerAgentInfo, SqlServerAgentJobDetail, SqlServerAgentJobList};
use serde::Deserialize;

use crate::error::AppError;
use crate::state::WebState;

#[derive(Deserialize)]
pub struct AgentQuery {
    pub connection_id: String,
}

#[derive(Deserialize)]
pub struct AgentJobQuery {
    pub connection_id: String,
    pub job_id: String,
    pub history_limit: Option<usize>,
}

pub async fn get_info(
    State(state): State<Arc<WebState>>,
    Query(q): Query<AgentQuery>,
) -> Result<Json<SqlServerAgentInfo>, AppError> {
    dbx_core::schema::get_sqlserver_agent_info_core(&state.app, &q.connection_id)
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn list_jobs(
    State(state): State<Arc<WebState>>,
    Query(q): Query<AgentQuery>,
) -> Result<Json<SqlServerAgentJobList>, AppError> {
    dbx_core::schema::list_sqlserver_agent_jobs_core(&state.app, &q.connection_id)
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn get_job(
    State(state): State<Arc<WebState>>,
    Query(q): Query<AgentJobQuery>,
) -> Result<Json<SqlServerAgentJobDetail>, AppError> {
    dbx_core::schema::get_sqlserver_agent_job_core(&state.app, &q.connection_id, &q.job_id, q.history_limit)
        .await
        .map(Json)
        .map_err(AppError::from)
}
