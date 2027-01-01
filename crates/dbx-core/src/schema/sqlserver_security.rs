use crate::connection::{AppState, PoolKind};
use crate::db::sqlserver::{
    self, SqlServerLoginMappingScan, SqlServerLoginMappings, SqlServerSecurables, SqlServerSecurityDetail,
    SqlServerSecurityKind, SqlServerSecurityListing, SqlServerSecurityUnavailable,
};

use super::{lock_sqlserver_metadata_client, retry_metadata_connection};

/// Server-level kinds always use the connection's own pool, so a database name
/// sent along by mistake cannot open a second one.
fn scoped_database(kind: SqlServerSecurityKind, database: Option<&str>) -> Result<Option<&str>, String> {
    if kind.is_server_level() {
        return Ok(None);
    }
    match database.filter(|database| !database.trim().is_empty()) {
        Some(database) => Ok(Some(database)),
        None => Err("A database is required to read SQL Server users, roles or schemas".to_string()),
    }
}

pub async fn list_sqlserver_security_items_core(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    kind: SqlServerSecurityKind,
) -> Result<SqlServerSecurityListing, String> {
    let database = scoped_database(kind, database)?;
    retry_metadata_connection(state, connection_id, database, || async move {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, database, None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        let Some(PoolKind::SqlServer(client)) = pool_handle.as_ref() else {
            // The legacy compatibility driver has no security metadata.
            return Ok(SqlServerSecurityListing::unavailable(SqlServerSecurityUnavailable::Unsupported));
        };
        let mut client = lock_sqlserver_metadata_client(client).await?;
        sqlserver::list_security_items(&mut client, kind).await
    })
    .await
}

pub async fn get_sqlserver_security_detail_core(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    kind: SqlServerSecurityKind,
    name: &str,
) -> Result<SqlServerSecurityDetail, String> {
    let database = scoped_database(kind, database)?;
    retry_metadata_connection(state, connection_id, database, || async move {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, database, None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        let Some(PoolKind::SqlServer(client)) = pool_handle.as_ref() else {
            return Err("SQL Server security details require the native SQL Server driver".to_string());
        };
        let mut client = lock_sqlserver_metadata_client(client).await?;
        sqlserver::get_security_detail(&mut client, kind, name).await
    })
    .await
}

pub async fn list_sqlserver_security_permissions_core(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    kind: SqlServerSecurityKind,
    name: &str,
    search: Option<&str>,
) -> Result<SqlServerSecurables, String> {
    let database = scoped_database(kind, database)?;
    retry_metadata_connection(state, connection_id, database, || async move {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, database, None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        let Some(PoolKind::SqlServer(client)) = pool_handle.as_ref() else {
            return Err("SQL Server permissions require the native SQL Server driver".to_string());
        };
        let mut client = lock_sqlserver_metadata_client(client).await?;
        sqlserver::list_security_permissions(&mut client, kind, name, search).await
    })
    .await
}

/// Reads the databases in short slices, each with its own turn on the shared
/// metadata connection, so the tree stays usable on servers with many databases.
pub async fn list_sqlserver_login_mappings_core(
    state: &AppState,
    connection_id: &str,
    login: &str,
) -> Result<SqlServerLoginMappings, String> {
    let scan = tokio::sync::Mutex::new(None::<SqlServerLoginMappingScan>);
    let scan = &scan;
    loop {
        let done = retry_metadata_connection(state, connection_id, None, || async move {
            let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
            let pool_handle = state.pool_handle(&pool_key).await;
            let Some(PoolKind::SqlServer(client)) = pool_handle.as_ref() else {
                return Err("SQL Server user mappings require the native SQL Server driver".to_string());
            };
            let mut client = lock_sqlserver_metadata_client(client).await?;
            let mut scan = scan.lock().await;
            let scan = match scan.as_mut() {
                Some(scan) => scan,
                None => scan.insert(SqlServerLoginMappingScan::start(&mut client, login).await?),
            };
            let done = scan.advance(&mut client).await?;
            drop(client);
            if scan.take_stalled() {
                // An unanswered query is still on the wire, so the next reader needs a new connection.
                state.remove_pool_by_key(&pool_key).await;
            }
            Ok(done)
        })
        .await?;
        if done {
            return Ok(scan.lock().await.take().map(SqlServerLoginMappingScan::finish).unwrap_or_default());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_kinds_ignore_the_database_and_database_kinds_require_one() {
        assert_eq!(scoped_database(SqlServerSecurityKind::Logins, Some("app")), Ok(None));
        assert_eq!(scoped_database(SqlServerSecurityKind::Users, Some("app")), Ok(Some("app")));
        assert!(scoped_database(SqlServerSecurityKind::Schemas, None).is_err());
        assert!(scoped_database(SqlServerSecurityKind::DatabaseRoles, Some(" ")).is_err());
    }
}
