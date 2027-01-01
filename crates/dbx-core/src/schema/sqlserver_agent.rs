//! Read-only SQL Server Agent metadata. Connections that do not use the native driver (the legacy
//! compatibility component) report the feature as unsupported.

use super::{lock_sqlserver_metadata_client, retry_metadata_connection};
use crate::connection::{AppState, PoolKind};
use crate::db::sqlserver::{
    self, SqlServerAgentHistoryPage, SqlServerAgentHistoryQuery, SqlServerAgentInfo, SqlServerAgentJobDetail,
    SqlServerAgentJobList, SqlServerAgentRunQuery, SqlServerAgentRunSteps, SqlServerClient,
};
use std::sync::Arc;

async fn native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<Arc<tokio::sync::Mutex<SqlServerClient>>>, String> {
    let pool_key = state.get_or_create_pool(connection_id, None).await?;
    Ok(match state.pool_handle(&pool_key).await {
        Some(PoolKind::SqlServer(client)) => Some(client),
        _ => None,
    })
}

async fn required_native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Arc<tokio::sync::Mutex<SqlServerClient>>, String> {
    native_client(state, connection_id)
        .await?
        .ok_or_else(|| "SQL Server Agent requires a native SQL Server connection".to_string())
}

pub async fn get_sqlserver_agent_info_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerAgentInfo, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let Some(client) = native_client(state, connection_id).await? else {
            return Ok(SqlServerAgentInfo::unsupported(None));
        };
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_sqlserver_agent_info(&mut client).await
    })
    .await
}

pub async fn list_sqlserver_agent_jobs_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerAgentJobList, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let Some(client) = native_client(state, connection_id).await? else {
            return Ok(SqlServerAgentJobList { info: SqlServerAgentInfo::unsupported(None), jobs: Vec::new() });
        };
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::list_sqlserver_agent_jobs(&mut client).await
    })
    .await
}

pub async fn get_sqlserver_agent_job_core(
    state: &AppState,
    connection_id: &str,
    job_id: &str,
    history_limit: Option<usize>,
) -> Result<SqlServerAgentJobDetail, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = required_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_sqlserver_agent_job(&mut client, job_id, history_limit).await
    })
    .await
}

pub async fn list_sqlserver_agent_history_core(
    state: &AppState,
    connection_id: &str,
    query: &SqlServerAgentHistoryQuery,
) -> Result<SqlServerAgentHistoryPage, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = required_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::list_sqlserver_agent_history(&mut client, query).await
    })
    .await
}

pub async fn get_sqlserver_agent_run_steps_core(
    state: &AppState,
    connection_id: &str,
    query: &SqlServerAgentRunQuery,
) -> Result<SqlServerAgentRunSteps, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = required_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_sqlserver_agent_run_steps(&mut client, query).await
    })
    .await
}
