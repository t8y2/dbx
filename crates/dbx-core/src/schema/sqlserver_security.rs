use crate::connection::{AppState, PoolKind};
use crate::db::sqlserver::{
    self, SqlServerSecurityDetail, SqlServerSecurityKind, SqlServerSecurityListing, SqlServerSecurityUnavailable,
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
