//! Routing for SQL Server instance-level objects (the "Server Objects" folder).

use super::{lock_sqlserver_metadata_client, retry_metadata_connection};
use crate::connection::{AppState, PoolKind};
use crate::db::sqlserver::{
    self, SqlServerClient, SqlServerLinkedServerProperties, SqlServerLinkedServerTest, SqlServerServerObjectSupport,
    SqlServerServerTriggerDefinition, SqlServerServerTriggerList,
};
use std::sync::Arc;
use std::time::Duration;

/// Longer than the login timeout of the usual providers, so that their own error wins.
const LINKED_SERVER_TEST_TIMEOUT: Duration = Duration::from_secs(60);

const NATIVE_DRIVER_REQUIRED: &str = "Server objects require the native SQL Server driver";

/// `Ok(None)` means the connection is open through another driver (the legacy
/// compatibility component), which does not offer server objects.
async fn native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<Arc<tokio::sync::Mutex<SqlServerClient>>>, String> {
    // The idle cleanup closes the pool while the tree stays visible, so it may have to be opened again.
    let pool_key = state.get_or_create_pool(connection_id, None).await?;
    match state.pool_handle(&pool_key).await {
        Some(PoolKind::SqlServer(client)) => Ok(Some(client)),
        Some(_) => Ok(None),
        // Matched by `retry_metadata_connection`.
        None => Err("Pool not found".to_string()),
    }
}

async fn require_native_client(
    state: &AppState,
    connection_id: &str,
) -> Result<Arc<tokio::sync::Mutex<SqlServerClient>>, String> {
    native_client(state, connection_id).await?.ok_or_else(|| NATIVE_DRIVER_REQUIRED.to_string())
}

pub async fn get_sqlserver_server_object_support_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerServerObjectSupport, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let Some(client) = native_client(state, connection_id).await? else {
            return Ok(SqlServerServerObjectSupport::LINKED_SERVERS_ONLY);
        };
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_server_object_support(&mut client).await
    })
    .await
}

pub async fn list_sqlserver_server_triggers_core(
    state: &AppState,
    connection_id: &str,
) -> Result<SqlServerServerTriggerList, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = require_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::list_server_triggers(&mut client).await
    })
    .await
}

pub async fn get_sqlserver_server_trigger_definition_core(
    state: &AppState,
    connection_id: &str,
    name: &str,
) -> Result<SqlServerServerTriggerDefinition, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = require_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_server_trigger_definition(&mut client, name).await
    })
    .await
}

pub async fn get_sqlserver_linked_server_properties_core(
    state: &AppState,
    connection_id: &str,
    name: &str,
) -> Result<Option<SqlServerLinkedServerProperties>, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let client = require_native_client(state, connection_id).await?;
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        sqlserver::get_linked_server_properties(&mut client, name).await
    })
    .await
}

/// Runs on a connection of its own: an unreachable server can take the whole
/// login timeout, and the tree must stay usable meanwhile.
pub async fn test_sqlserver_linked_server_core(
    state: &AppState,
    connection_id: &str,
    name: &str,
) -> Result<SqlServerLinkedServerTest, String> {
    let session = format!("linked-server-test:{}", uuid::Uuid::new_v4());
    let result = test_linked_server_in_session(state, connection_id, name, &session).await;
    if let Err(error) = state.close_client_session_pool(connection_id, None, &session).await {
        log::debug!("Closing the linked server test connection failed: {error}");
    }
    result
}

async fn test_linked_server_in_session(
    state: &AppState,
    connection_id: &str,
    name: &str,
    session: &str,
) -> Result<SqlServerLinkedServerTest, String> {
    let pool_key = state.get_or_create_pool_for_session(connection_id, None, Some(session)).await?;
    let Some(PoolKind::SqlServer(client)) = state.pool_handle(&pool_key).await else {
        return Err(NATIVE_DRIVER_REQUIRED.to_string());
    };
    let mut client = client.lock().await;
    match tokio::time::timeout(LINKED_SERVER_TEST_TIMEOUT, sqlserver::test_linked_server(&mut client, name)).await {
        Ok(result) => result.map(|()| SqlServerLinkedServerTest::Connected),
        Err(_) => Ok(SqlServerLinkedServerTest::TimedOut),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn linked_server_properties_reopen_a_closed_connection() {
        let dir = std::env::temp_dir().join(format!("dbx-server-objects-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "id": "c1",
            "name": "c1",
            "db_type": "sqlserver",
            "host": "127.0.0.1",
            "port": listener.local_addr().unwrap().port(),
            "username": "u",
            "password": "",
        }))
        .unwrap();
        state.configs.write().await.insert("c1".to_string(), config);

        // No pool is open, so reading has to dial the server.
        tokio::select! {
            accepted = tokio::time::timeout(Duration::from_secs(10), listener.accept()) => {
                assert!(accepted.is_ok(), "the server was not dialed");
            }
            result = get_sqlserver_linked_server_properties_core(&state, "c1", "remote") => {
                panic!("returned without dialing the server: {result:?}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
