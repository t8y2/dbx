use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use dbx_core::db::sqlserver::{
    SqlServerAgentHistoryPage, SqlServerAgentHistoryQuery, SqlServerAgentInfo, SqlServerAgentJobDetail,
    SqlServerAgentJobList, SqlServerAgentRunQuery, SqlServerAgentRunStatus, SqlServerAgentRunSteps,
};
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

// The fields are listed here because `serde(flatten)` cannot read numbers from a query string.
#[derive(Deserialize)]
pub struct AgentHistoryQuery {
    pub connection_id: String,
    pub job_id: Option<String>,
    pub status: Option<SqlServerAgentRunStatus>,
    pub from_date: Option<String>,
    pub to_date: Option<String>,
    pub before: Option<i32>,
    pub page_size: Option<usize>,
}

#[derive(Deserialize)]
pub struct AgentRunQuery {
    pub connection_id: String,
    pub job_id: String,
    pub instance_id: i32,
    pub started_at: Option<String>,
    pub duration_seconds: Option<i64>,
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

pub async fn list_history(
    State(state): State<Arc<WebState>>,
    Query(q): Query<AgentHistoryQuery>,
) -> Result<Json<SqlServerAgentHistoryPage>, AppError> {
    let query = SqlServerAgentHistoryQuery {
        job_id: q.job_id,
        status: q.status,
        from_date: q.from_date,
        to_date: q.to_date,
        before: q.before,
        page_size: q.page_size,
    };
    dbx_core::schema::list_sqlserver_agent_history_core(&state.app, &q.connection_id, &query)
        .await
        .map(Json)
        .map_err(AppError::from)
}

pub async fn get_run_steps(
    State(state): State<Arc<WebState>>,
    Query(q): Query<AgentRunQuery>,
) -> Result<Json<SqlServerAgentRunSteps>, AppError> {
    let query = SqlServerAgentRunQuery {
        job_id: q.job_id,
        instance_id: q.instance_id,
        started_at: q.started_at,
        duration_seconds: q.duration_seconds,
    };
    dbx_core::schema::get_sqlserver_agent_run_steps_core(&state.app, &q.connection_id, &query)
        .await
        .map(Json)
        .map_err(AppError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_history_filters_from_the_query_string() {
        let uri = "/x?connection_id=c&status=failed&from_date=2026-12-01&before=900&page_size=100".parse().unwrap();
        let Query(q) = Query::<AgentHistoryQuery>::try_from_uri(&uri).unwrap();
        assert_eq!((q.status, q.before, q.page_size), (Some(SqlServerAgentRunStatus::Failed), Some(900), Some(100)));
        assert_eq!((q.job_id, q.from_date.as_deref()), (None, Some("2026-12-01")));

        let uri = "/x?connection_id=c&job_id=A&instance_id=6&started_at=2026-12-20+03%3A00%3A00".parse().unwrap();
        let Query(q) = Query::<AgentRunQuery>::try_from_uri(&uri).unwrap();
        assert_eq!((q.instance_id, q.started_at.as_deref()), (6, Some("2026-12-20 03:00:00")));
    }
}
