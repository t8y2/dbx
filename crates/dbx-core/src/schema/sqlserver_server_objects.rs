//! Routing for SQL Server instance-level objects (the "Server Objects" folder).

use super::lock_sqlserver_metadata_client;
use crate::connection::{AppState, PoolKind};
use crate::db::sqlserver::{
    self, SqlServerClient, SqlServerLinkedServerProperties, SqlServerServerObjectSupport,
    SqlServerServerTriggerDefinition, SqlServerServerTriggerList,
};
use crate::models::connection::DatabaseType;
use std::sync::Arc;

/// `Ok(None)` means the connection is open through another driver (the legacy
/// compatibility component), which does not offer server objects.
async fn native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<Arc<tokio::sync::Mutex<SqlServerClient>>>, String> {
    let pool_handle = state.pool_handle(connection_id).await;
    match pool_handle.as_ref() {
        Some(PoolKind::SqlServer(client)) => Ok(Some(client.clone())),
        Some(_) => Ok(None),
        None => Err("SQL Server connection is not open".to_string()),
    }
}

async fn require_native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Arc<tokio::sync::Mutex<SqlServerClient>>, String> {
    native_client(state, connection_id)
        .await?
        .ok_or_else(|| "Server objects require the native SQL Server driver".to_string())
}

pub async fn get_sqlserver_server_object_support_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerServerObjectSupport, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let Some(client) = native_client(state, connection_id).await? else {
        return Ok(SqlServerServerObjectSupport::LINKED_SERVERS_ONLY);
    };
    let mut client = lock_sqlserver_metadata_client(&client).await?;
    sqlserver::get_server_object_support(&mut client).await
}

pub async fn list_sqlserver_server_triggers_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerServerTriggerList, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let client = require_native_client(state, connection_id).await?;
    let mut client = lock_sqlserver_metadata_client(&client).await?;
    sqlserver::list_server_triggers(&mut client).await
}

pub async fn get_sqlserver_server_trigger_definition_core(
    state: &AppState,
    connection_id: &str,
    name: &str,
) -> Result<SqlServerServerTriggerDefinition, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let client = require_native_client(state, connection_id).await?;
    let mut client = lock_sqlserver_metadata_client(&client).await?;
    sqlserver::get_server_trigger_definition(&mut client, name).await
}

pub async fn get_sqlserver_linked_server_properties_core(
    state: &AppState,
    connection_id: &str,
    name: &str,
) -> Result<Option<SqlServerLinkedServerProperties>, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let client = require_native_client(state, connection_id).await?;
    let mut client = lock_sqlserver_metadata_client(&client).await?;
    sqlserver::get_linked_server_properties(&mut client, name).await
}
