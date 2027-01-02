pub mod exact_metadata;
pub mod native_jobs;
pub mod table_structure_sql;

pub use dbx_drivers::metadata::sqlite_ddl;

use crate::agent_recovery::{RecoveryDecision, RecoveryPolicy, RecoveryScope};
use crate::connection::{
    connection_url_for_endpoint, database_connection_config, gaussdb_uses_m_jdbc_driver, task_client_session_id,
    uses_metadata_gate, AppState, MysqlMode, PoolKind, METADATA_POOL_ACQUIRE_TIMEOUT,
};
use crate::db;
use crate::models::connection::{ConnectionConfig, DatabaseType};
use crate::query::{agent_execute_query_params, should_discard_pool_after_error, QueryExecutionOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

#[cfg(all(test, unix))]
mod agent_metadata_routing_tests;
mod agent_pg_sequences;
#[cfg(all(test, unix))]
pub(crate) mod external_table_filter_tests;
mod kingbase;
mod postgres_view_comments;
#[cfg(test)]
mod postgres_virtual_database_tests;
pub(crate) use postgres_view_comments::enrich_postgres_view_ddl_with_comments;
mod mongodb_columns;
mod oracle_ddl_indexes;
mod oracle_metadata_sessions;
mod oracle_partitions;
pub(crate) use oracle_metadata_sessions::OracleMetadataSessions;
use oracle_metadata_sessions::TableReadSession;
pub mod oracle_routines;
mod oracle_table_triggers;
mod oracle_triggers;
pub use oracle_ddl_indexes::{prepare_schema_sync_oracle_ddl_core, separate_table_ddl_indexes_core};
mod oracle_type_data;
mod oracle_type_details;
mod oracle_type_evolution;
mod oracle_type_management;
#[cfg(test)]
mod oracle_type_transport_tests;
pub mod plugin_metadata;
#[cfg(test)]
mod plugin_metadata_tests;
#[cfg(test)]
mod sqlserver_temporal_ddl_tests;
#[cfg(all(test, unix))]
mod trigger_metadata_routing_tests;

macro_rules! extract_pool {
    ($pool:expr, $variant:ident) => {
        $pool.and_then(|v| match v {
            PoolKind::$variant(val) => Some(val.clone()),
            _ => None,
        })
    };
}

macro_rules! dispatch_mysql {
    ($p:expr, $mode:expr, $mysql:path, $ob:path $(, $arg:expr)*) => {
        if *$mode == MysqlMode::OceanBaseOracle {
            $ob($p $(, $arg)*).await
        } else {
            $mysql($p $(, $arg)*).await
        }
    };
}

async fn clone_metadata_pool(state: &AppState, pool_key: &str) -> Option<PoolKind> {
    state.pool_handle(pool_key).await
}

pub(crate) struct EphemeralAgentMetadataSession {
    client_session_id: Option<String>,
    cleanup_guard: Option<crate::connection::ClientSessionPoolCleanupGuard>,
}

impl EphemeralAgentMetadataSession {
    pub(crate) async fn open(state: &AppState, connection_id: &str, database: Option<&str>, task_kind: &str) -> Self {
        let db_config = connection_config(state, connection_id).await;
        Self::for_config(state, connection_id, database, task_kind, db_config.as_ref()).await
    }

    async fn for_config(
        state: &AppState,
        connection_id: &str,
        database: Option<&str>,
        task_kind: &str,
        config: Option<&ConnectionConfig>,
    ) -> Self {
        // 同库只读目录查询沿用列库会话。展开表时也不再为列、索引或外键重新发现节点并打开会话。
        let client_session_id = if matches!(task_kind, "tables" | "objects" | "columns" | "indexes" | "foreign-keys")
            && config.is_some_and(|config| crate::connection::uses_kyuubi_database_list_pool(config, database))
        {
            None
        } else {
            ephemeral_agent_metadata_session_id(config, task_kind)
        };
        let cleanup_guard = match client_session_id.as_deref() {
            Some(client_session_id) => {
                state.metadata_session_pool_cleanup_guard(connection_id, database, client_session_id).await
            }
            None => None,
        };
        Self { client_session_id, cleanup_guard }
    }

    pub(crate) fn client_session_id(&self) -> Option<&str> {
        self.client_session_id.as_deref()
    }

    pub(crate) async fn finish(mut self, state: &AppState, connection_id: &str, database: Option<&str>) {
        if close_ephemeral_agent_metadata_session(state, connection_id, database, self.client_session_id()).await {
            if let Some(cleanup_guard) = self.cleanup_guard.as_mut() {
                cleanup_guard.disarm();
            }
        }
    }
}

macro_rules! try_sqlserver {
    ($pool:expr, $method:ident $(, $arg:expr)*) => {
        if let Some(client) = extract_pool!($pool.as_ref(), SqlServer) {
            let mut client = lock_sqlserver_metadata_client(&client).await?;
            return db::sqlserver::$method(&mut client $(, $arg)*).await;
        }
    };
}

async fn lock_sqlserver_metadata_client<'a>(
    client: &'a Arc<tokio::sync::Mutex<db::sqlserver::SqlServerClient>>,
) -> Result<tokio::sync::MutexGuard<'a, db::sqlserver::SqlServerClient>, String> {
    lock_metadata_mutex_with_timeout(client, METADATA_POOL_ACQUIRE_TIMEOUT).await
}

async fn lock_metadata_mutex_with_timeout<T>(
    client: &Arc<tokio::sync::Mutex<T>>,
    timeout: Duration,
) -> Result<tokio::sync::MutexGuard<'_, T>, String> {
    tokio::time::timeout(timeout, client.lock()).await.map_err(|_| crate::query::METADATA_POOL_BUSY_ERROR.to_string())
}

const ORACLE_TABLE_COMMENT_BATCH_SIZE: usize = 500;
const TDENGINE_COMMENT_SEARCH_TIMEOUT: Duration = Duration::from_secs(5);
const TDENGINE_COMMENT_SEARCH_CACHE_TTL: Duration = Duration::from_secs(10);
const TDENGINE_LIKE_PATTERN_MAX_BYTES: usize = 100;

pub use dbx_types::metadata_filter::{
    sql_like_pattern_matches_case_insensitive, table_name_filter_matches, TableNameFilter,
};
pub use dbx_types::oracle_trigger::{MetadataIdentityMode, MetadataReadOptions};

fn clickhouse_metadata_database<'a>(database: &'a str, schema: &'a str) -> &'a str {
    if schema.trim().is_empty() {
        database
    } else {
        schema
    }
}

fn agent_metadata_timeout(config: Option<&ConnectionConfig>) -> Option<Duration> {
    let Some(config) = config else {
        return Some(Duration::from_secs(60));
    };
    match config.effective_query_timeout_secs() {
        0 => None,
        seconds => Some(Duration::from_secs(seconds.max(60))),
    }
}

fn mysql_database_list_timeout(config: Option<&ConnectionConfig>) -> Duration {
    config
        .map(|config| Duration::from_secs(config.effective_connect_timeout_secs()))
        .unwrap_or_else(db::connection_timeout)
}

pub async fn list_databases_core(state: &AppState, connection_id: &str) -> Result<Vec<db::DatabaseInfo>, String> {
    retry_metadata_connection(state, connection_id, None, || list_databases_once(state, connection_id)).await
}

/// Only the sidebar requests unavailable databases and their status, so the
/// ordinary database list still supplies the online names to query callers.
pub async fn list_sqlserver_sidebar_databases_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Option<Vec<db::sqlserver::SqlServerSidebarDatabase>>, String> {
    retry_metadata_connection(state, connection_id, None, || async {
        let pool_handle = state.pool_handle(connection_id).await;
        let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) else {
            return Ok(None);
        };
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        db::sqlserver::list_sidebar_databases(&mut client).await.map(Some)
    })
    .await
}

/// Lists XuguDB tablespaces and their physical data files for the selected
/// database. This is deliberately a no-op for every other database type so
/// the common schema surface and non-Xugu drivers remain untouched.
pub async fn list_xugu_tablespaces_core(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
) -> Result<Vec<db::XuguTablespaceInfo>, String> {
    let config = connection_config(state, connection_id).await;
    if !config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Xugu) {
        return Ok(Vec::new());
    }
    retry_metadata_connection(state, connection_id, database.filter(|database| !database.is_empty()), || async {
        let pool_key = state
            .get_or_create_metadata_pool_for_session(
                connection_id,
                database.filter(|database| !database.is_empty()),
                None,
            )
            .await?;
        let config = connection_config(state, connection_id).await;
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let mut client = client.lock().await;
            return client
                .list_xugu_tablespaces::<Vec<db::XuguTablespaceInfo>>(database, agent_metadata_timeout(config.as_ref()))
                .await;
        }
        Ok(Vec::new())
    })
    .await
}

/// Loads the more expensive database-level properties needed only by the
/// connection resource browser. General metadata paths keep using
/// `list_databases_core`, which only enumerates names.
pub async fn list_database_metadata_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<db::DatabaseInfo>, String> {
    retry_metadata_connection(state, connection_id, None, || list_database_metadata_once(state, connection_id)).await
}

pub async fn list_database_storage_core(
    state: &AppState,
    connection_id: &str,
    database_names: &[String],
) -> Result<Vec<db::DatabaseStorageInfo>, String> {
    retry_metadata_connection(state, connection_id, None, || {
        list_database_storage_once(state, connection_id, database_names)
    })
    .await
}

async fn list_database_storage_once(
    state: &AppState,
    connection_id: &str,
    database_names: &[String],
) -> Result<Vec<db::DatabaseStorageInfo>, String> {
    const DATABASE_STORAGE_TIMEOUT: Duration = Duration::from_secs(5);
    const MAX_DATABASE_STORAGE_NAMES: usize = 2048;

    if database_names.is_empty() {
        return Ok(Vec::new());
    }
    let config = connection_config(state, connection_id).await;
    if config.as_ref().is_some_and(is_native_mysql_browser_config) {
        let mut seen = std::collections::HashSet::new();
        let requested = database_names
            .iter()
            .filter(|name| !name.is_empty() && seen.insert((*name).clone()))
            .take(MAX_DATABASE_STORAGE_NAMES)
            .cloned()
            .collect::<Vec<_>>();
        let Some(database) = requested.first() else { return Ok(Vec::new()) };
        let config = config.as_ref().expect("native mysql config verified above");
        let key = if mysql_browser_can_share_database_list_pool(config) && !state.mysql_admin_pool(connection_id).await
        {
            connection_id.to_string()
        } else {
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?
        };
        if let Some(PoolKind::Mysql(pool, MysqlMode::Normal | MysqlMode::Bare)) = state.pool_handle(&key).await {
            let budget = mysql_browser_explicit_budget(config);
            let names = requested.as_slice();
            return read_mysql_browser(state, connection_id, database, &key, &pool, |pool| async move {
                db::mysql::list_database_storage_with_budget(&pool, names, budget).await
            })
            .await;
        }
        return Ok(Vec::new());
    }
    if !config.as_ref().is_some_and(|config| {
        config.db_type == DatabaseType::Postgres && config.driver_profile.as_deref() != Some("cockroachdb")
    }) {
        return Ok(Vec::new());
    }

    let pool = {
        let pool_handle = state.pool_handle(connection_id).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(Vec::new()),
        }
    };
    let mut seen = std::collections::HashSet::new();
    let requested = database_names
        .iter()
        .filter(|name| !name.is_empty() && seen.insert((*name).clone()))
        .take(MAX_DATABASE_STORAGE_NAMES)
        .cloned()
        .collect::<Vec<_>>();
    if requested.is_empty() {
        return Ok(Vec::new());
    }

    let alias_mode = postgres_database_alias_mode(config.as_ref());
    match tokio::time::timeout(
        DATABASE_STORAGE_TIMEOUT,
        db::postgres::list_database_storage_with_alias_mode(&pool, &requested, alias_mode),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => {
            log::warn!(
                "[list_database_storage:timeout] connection_id={} database_count={} timeout_ms={}",
                connection_id,
                requested.len(),
                DATABASE_STORAGE_TIMEOUT.as_millis()
            );
            Ok(Vec::new())
        }
    }
}

pub async fn list_sqlserver_linked_servers_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<db::LinkedServerInfo>, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let pool_handle = state.pool_handle(connection_id).await;
    if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        return db::sqlserver::list_linked_servers(&mut client).await;
    }
    Ok(vec![])
}

pub async fn get_sqlserver_completion_context_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<db::sqlserver::SqlServerCompletionContext, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_pool(connection_id, Some(database)).await?;
        let db_config = connection_config(state, connection_id).await;
        let completion_context_sql = db::sqlserver::completion_context_sql_for_profile(
            db_config.as_ref().and_then(|config| config.driver_profile.as_deref()),
        );
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            let result: db::QueryResult = session
                .invoke_with_timeout(
                    "executeQuery",
                    serde_json::json!({
                        "connection": config.as_ref(),
                        "database": database,
                        "sql": completion_context_sql,
                        "maxRows": 1
                    }),
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await?;
            return db::sqlserver::completion_context_from_query_result(result);
        }
        try_sqlserver!(pool_handle, get_completion_context);
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let mut client = client.lock().await;
            let result = client
                .execute_query_with_timeout::<db::QueryResult>(
                    agent_execute_query_params(
                        completion_context_sql,
                        if database.is_empty() { None } else { Some(database) },
                        None,
                        QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
                    ),
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await?;
            return db::sqlserver::completion_context_from_query_result(result);
        }
        Err("SQL Server completion context requires a SQL Server connection".to_string())
    })
    .await
}

pub async fn list_sqlserver_linked_server_catalogs_core(
    state: &AppState,
    connection_id: &str,
    server: &str,
) -> Result<Vec<db::DatabaseInfo>, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let pool_handle = state.pool_handle(connection_id).await;
    if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        return db::sqlserver::list_linked_server_catalogs(&mut client, server).await;
    }
    Ok(vec![])
}

pub async fn list_sqlserver_linked_server_schemas_core(
    state: &AppState,
    connection_id: &str,
    server: &str,
    catalog: &str,
) -> Result<Vec<String>, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let pool_handle = state.pool_handle(connection_id).await;
    if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        return db::sqlserver::list_linked_server_schemas(&mut client, server, catalog).await;
    }
    Ok(vec![])
}

pub async fn list_sqlserver_linked_server_tables_core(
    state: &AppState,
    connection_id: &str,
    server: &str,
    catalog: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<db::TableInfo>, String> {
    let _metadata_permit = state.acquire_metadata_permit(connection_id, None, DatabaseType::SqlServer, None).await?;
    let pool_handle = state.pool_handle(connection_id).await;
    if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        return db::sqlserver::list_linked_server_tables(&mut client, server, catalog, schema, filter, limit, offset)
            .await;
    }
    Ok(vec![])
}

// ---------------------------------------------------------------------------
// Doris / StarRocks multi-catalog federation.
//
// These engines expose external catalogs (iceberg, hive, jdbc, ...) alongside
// the native `internal` catalog via `SHOW CATALOGS`. The functions below browse
// a specific catalog's databases/tables and read table metadata using 3-part
// qualified names (`<catalog>.<database>.<table>`), which the engines accept
// directly. The native `internal` catalog continues to use the existing
// `list_databases_core` / `list_tables_core` paths.
// ---------------------------------------------------------------------------

/// `SHOW CATALOGS` → catalogs visible to the current user. Returns an empty
/// list when the connection pool is not a MySQL pool (Doris/StarRocks always
/// use the MySQL protocol, so this is a defensive no-op); the caller's
/// flat-sidebar fallback then renders the standard database list.
pub async fn list_doris_catalogs_core(state: &AppState, connection_id: &str) -> Result<Vec<db::CatalogInfo>, String> {
    retry_metadata_connection(state, connection_id, None, || list_doris_catalogs_once(state, connection_id)).await
}

async fn list_doris_catalogs_once(state: &AppState, connection_id: &str) -> Result<Vec<db::CatalogInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    if let Some(PoolKind::Mysql(p, _)) = clone_metadata_pool(state, &pool_key).await {
        return if db_config.as_ref().is_some_and(db::starrocks::is_config) {
            db::starrocks::list_catalogs(&p).await
        } else {
            db::doris::list_catalogs(&p).await
        };
    }
    Ok(vec![])
}

/// `SHOW DATABASES FROM <catalog>` → databases in the given catalog.
///
/// For `internal`, system databases are filtered (mirroring `list_databases_core`).
/// For external catalogs, permission errors degrade to an empty list (the user
/// asked that inaccessible catalogs simply not be shown).
pub async fn list_doris_catalog_databases_core(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
) -> Result<Vec<db::DatabaseInfo>, String> {
    retry_metadata_connection(state, connection_id, None, || {
        list_doris_catalog_databases_once(state, connection_id, catalog)
    })
    .await
}

async fn list_doris_catalog_databases_once(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
) -> Result<Vec<db::DatabaseInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    let PoolKind::Mysql(p, _) = &pool else {
        return Ok(vec![]);
    };
    let databases = if db_config.as_ref().is_some_and(db::starrocks::is_config) {
        db::starrocks::list_catalog_databases(p, catalog).await
    } else {
        db::doris::list_catalog_databases(p, catalog).await
    };
    // External catalogs may reject `SHOW DATABASES FROM <catalog>` when the user
    // lacks permission — surface as an empty list rather than an error.
    let databases = match databases {
        Ok(databases) => databases,
        Err(error) => {
            log::warn!(
                "[schema][doris:list_catalog_databases] connection_id={} catalog={} error={}",
                connection_id,
                catalog,
                error
            );
            return Ok(vec![]);
        }
    };
    if catalog == "internal" || catalog.eq_ignore_ascii_case("default_catalog") {
        return Ok(filter_mysql_system_databases_for_config(databases, db_config.as_ref()));
    }
    Ok(databases)
}

/// `SHOW TABLES FROM <catalog>.<database>` → tables in an external catalog.
pub async fn list_doris_catalog_tables_core(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<db::TableInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        list_doris_catalog_tables_once(
            state,
            connection_id,
            catalog,
            database,
            filter,
            limit,
            offset,
            object_types,
            table_name_filter,
        )
    })
    .await
}

async fn list_doris_catalog_tables_once(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<db::TableInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    let PoolKind::Mysql(p, _) = &pool else {
        return Ok(vec![]);
    };
    let tables = if db_config.as_ref().is_some_and(db::starrocks::is_config) {
        db::starrocks::list_catalog_tables(p, catalog, database).await
    } else {
        db::doris::list_catalog_tables(p, catalog, database).await
    }?;
    Ok(filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
}

/// Columns of an external catalog table via `SHOW COLUMNS FROM <catalog>.<db>.<table>`.
pub async fn get_doris_catalog_columns_core(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        get_doris_catalog_columns_once(state, connection_id, catalog, database, table)
    })
    .await
}

async fn get_doris_catalog_columns_once(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    let PoolKind::Mysql(p, _) = &pool else {
        return Ok(vec![]);
    };
    let columns = if db_config.as_ref().is_some_and(db::starrocks::is_config) {
        db::starrocks::get_catalog_columns(p, catalog, database, table).await
    } else {
        db::doris::get_catalog_columns(p, catalog, database, table).await
    }?;
    Ok(deduplicate_column_infos(columns))
}

/// DDL for an external catalog table via `SHOW CREATE TABLE <catalog>.<db>.<table>`.
pub async fn get_doris_catalog_table_ddl_core(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<String, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        get_doris_catalog_table_ddl_once(state, connection_id, catalog, database, table)
    })
    .await
}

async fn get_doris_catalog_table_ddl_once(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<String, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    let PoolKind::Mysql(p, _) = &pool else {
        return Err("DDL not supported for this connection".to_string());
    };
    if db_config.as_ref().is_some_and(db::starrocks::is_config) {
        db::starrocks::get_catalog_table_ddl(p, catalog, database, table).await
    } else {
        db::doris::get_catalog_table_ddl(p, catalog, database, table).await
    }
}

/// Best-effort index listing for an external catalog table (derived from DDL).
pub async fn list_doris_catalog_indexes_core(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<Vec<db::IndexInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        list_doris_catalog_indexes_once(state, connection_id, catalog, database, table)
    })
    .await
}

async fn list_doris_catalog_indexes_once(
    state: &AppState,
    connection_id: &str,
    catalog: &str,
    database: &str,
    table: &str,
) -> Result<Vec<db::IndexInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    let PoolKind::Mysql(p, _) = &pool else {
        return Ok(vec![]);
    };
    if db_config.as_ref().is_some_and(db::starrocks::is_config) {
        db::starrocks::list_catalog_indexes(p, catalog, database, table).await
    } else {
        db::doris::list_catalog_indexes(p, catalog, database, table).await
    }
}

/// Table comment for an external catalog table. Doris does not reliably expose
/// comments for external catalog tables, so this returns `None`.
pub async fn get_doris_catalog_table_comment_core(
    _state: &AppState,
    _connection_id: &str,
    _catalog: &str,
    _database: &str,
    _table: &str,
) -> Result<Option<String>, String> {
    Ok(None)
}

/// Foreign keys are not applicable to external catalog tables.
pub async fn list_doris_catalog_foreign_keys_core(
    _state: &AppState,
    _connection_id: &str,
    _catalog: &str,
    _database: &str,
    _table: &str,
) -> Result<Vec<db::ForeignKeyInfo>, String> {
    Ok(vec![])
}

/// Triggers are not applicable to external catalog tables.
pub async fn list_doris_catalog_triggers_core(
    _state: &AppState,
    _connection_id: &str,
    _catalog: &str,
    _database: &str,
    _table: &str,
) -> Result<Vec<db::TriggerInfo>, String> {
    Ok(vec![])
}

/// Resolve a non-internal catalog for dispatch to the Doris multi-catalog path.
/// Returns `Some(catalog)` only when `catalog` is a non-empty, non-`internal`
/// name and the connection is a Doris-family engine that supports
/// `SHOW CATALOGS`. Otherwise `None` (caller uses the default metadata path).
pub async fn resolve_external_doris_catalog(
    state: &AppState,
    connection_id: &str,
    catalog: Option<&str>,
) -> Option<String> {
    let catalog = catalog?.trim();
    if catalog.is_empty() || catalog.eq_ignore_ascii_case("internal") || catalog.eq_ignore_ascii_case("default_catalog")
    {
        return None;
    }
    let config = connection_config(state, connection_id).await?;
    if db::mysql_compatible::supports_external_catalogs(&config) {
        Some(catalog.to_string())
    } else {
        None
    }
}

async fn list_databases_once(state: &AppState, connection_id: &str) -> Result<Vec<db::DatabaseInfo>, String> {
    log::info!("[list_databases] connection_id={connection_id}");
    let db_config = connection_config(state, connection_id).await;
    {
        let pool_handle = state.pool_handle(connection_id).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            return session
                .invoke_with_timeout::<Vec<db::DatabaseInfo>>(
                    "listDatabases",
                    serde_json::json!({ "connection": config.as_ref() }),
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), ClickHouse) {
            return db::clickhouse_driver::list_databases(&client).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb) {
            return db::influxdb_driver::list_databases(&client).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb3) {
            return db::influxdb3_driver::list_databases(&client).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), VictoriaMetrics) {
            return db::victoriametrics_driver::list_databases(&client).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Salesforce) {
            // singleDatabase trait: the whole org is one synthesized database
            // node; sObjects are listed as its tables.
            let name = client.org_display_name().await;
            return Ok(vec![db::DatabaseInfo { name, ..Default::default() }]);
        }
        try_sqlserver!(pool_handle, list_databases);
        if matches!(pool_handle.as_ref(), Some(PoolKind::Agent(_)))
            || (pool_handle.is_none()
                && db_config.as_ref().is_some_and(|config| {
                    crate::database_capabilities::is_agent_type(&config.db_type)
                        || crate::connection::sqlserver_uses_legacy_driver(config)
                }))
        {
            let is_mongo = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::MongoDb);
            if is_mongo {
                let dbs = crate::mongo_ops::mongo_list_databases_core(state, connection_id).await?;
                return Ok(dbs.into_iter().map(|name| db::DatabaseInfo { name, ..Default::default() }).collect());
            }
            let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, None, None).await?;
            let metadata_pool = state.pool_handle(&pool_key).await;
            let client = extract_pool!(metadata_pool.as_ref(), Agent).ok_or("Pool not found")?;
            let mut client = client.lock().await;
            return client.list_databases(agent_metadata_timeout(db_config.as_ref())).await;
        }
    }

    let db_config = connection_config(state, connection_id).await;
    let mysql_database_list_timeout = mysql_database_list_timeout(db_config.as_ref());
    let pool = clone_metadata_pool(state, connection_id).await.ok_or("Connection not found")?;

    match &pool {
        PoolKind::Mysql(p, mode)
            if *mode != MysqlMode::OceanBaseOracle && db_config.as_ref().is_some_and(db::dolt::is_config) =>
        {
            db::dolt::list_databases(p).await
        }
        PoolKind::Mysql(p, _)
            if db_config
                .as_ref()
                .is_some_and(|config| db::mysql_compatible::uses_show_metadata(config) || is_mycat_config(config)) =>
        {
            db::mysql::list_databases_show_with_timeout(p, mysql_database_list_timeout)
                .await
                .map(|databases| filter_mysql_system_databases_for_config(databases, db_config.as_ref()))
        }
        PoolKind::Mysql(p, mode) if *mode == MysqlMode::OceanBaseOracle => db::ob_oracle::list_databases(p).await,
        PoolKind::Mysql(p, _) => db::mysql::list_databases_with_timeout(p, mysql_database_list_timeout).await,
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss) => {
            db::postgres::list_opengauss_databases(p).await
        }
        PoolKind::Postgres(p) => {
            db::postgres::list_databases_with_alias_mode(p, postgres_database_alias_mode(db_config.as_ref())).await
        }
        PoolKind::Sqlite(p) => db::sqlite::list_databases(p).await,
        PoolKind::Rqlite(client) => db::rqlite_driver::list_databases(client).await,
        PoolKind::Turso(client) => db::turso_driver::list_databases(client).await,
        PoolKind::HBase(client) => db::hbase_driver::list_namespaces(client).await,
        #[cfg(feature = "duckdb-sidecar")]
        PoolKind::DuckDbWorker(client) => client.list_databases().await,
        PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::list_databases(client).await,
        _ => Ok(vec![]),
    }
}

fn uses_shared_database_comments(config: &ConnectionConfig) -> bool {
    match config.db_type {
        DatabaseType::Postgres => {
            is_native_postgres_config(config)
                || matches!(config.driver_profile.as_deref(), Some("greenplum" | "opengauss" | "gaussdb"))
        }
        DatabaseType::OpenGauss | DatabaseType::Gaussdb => true,
        _ => false,
    }
}

fn postgres_database_alias_mode(config: Option<&ConnectionConfig>) -> db::postgres::PostgresDatabaseAliasMode {
    let Some(config) = config else {
        return db::postgres::PostgresDatabaseAliasMode::Exact;
    };
    if is_questdb_config(config) {
        db::postgres::PostgresDatabaseAliasMode::Disabled
    } else if config.db_type == DatabaseType::Redshift || config.driver_profile.as_deref() == Some("redshift") {
        db::postgres::PostgresDatabaseAliasMode::AsciiCaseInsensitive
    } else {
        db::postgres::PostgresDatabaseAliasMode::Exact
    }
}

async fn list_database_metadata_once(state: &AppState, connection_id: &str) -> Result<Vec<db::DatabaseInfo>, String> {
    let config = connection_config(state, connection_id).await;
    if config.as_ref().is_some_and(|config| {
        db::dolt::is_config(config) || db::mysql_compatible::uses_show_metadata(config) || is_mycat_config(config)
    }) {
        return list_databases_once(state, connection_id).await;
    }
    let pool_handle = state.pool_handle(connection_id).await;
    if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
        let mut client = lock_sqlserver_metadata_client(&client).await?;
        return db::sqlserver::list_database_metadata(&mut client).await;
    }
    if let Some(PoolKind::Mysql(pool, mode)) = pool_handle.as_ref() {
        let pool = pool.clone();
        let mode = *mode;
        return if mode == MysqlMode::OceanBaseOracle {
            db::ob_oracle::list_databases(&pool).await
        } else if config.as_ref().is_some_and(is_native_mysql_browser_config) {
            if pool.admin_only() || !config.as_ref().is_some_and(mysql_browser_can_share_database_list_pool) {
                return db::mysql::list_databases_show(&pool).await;
            }
            match db::mysql::list_database_attributes(&pool).await {
                Err(error) if pool.record_admin_rejection(&error) => db::mysql::list_databases_show(&pool).await,
                result => result,
            }
        } else {
            db::mysql::list_database_metadata(&pool).await
        };
    }
    if let Some(pool) = extract_pool!(pool_handle.as_ref(), Postgres) {
        let shared_comments = config.as_ref().is_some_and(uses_shared_database_comments);
        let alias_mode = postgres_database_alias_mode(config.as_ref());
        return db::postgres::list_database_metadata_with_alias_mode(&pool, shared_comments, alias_mode).await;
    }
    list_databases_once(state, connection_id).await
}

pub async fn list_schemas_core(state: &AppState, connection_id: &str, database: &str) -> Result<Vec<String>, String> {
    list_schemas_core_with_visible_filter(state, connection_id, database, false).await
}

pub async fn list_schemas_core_with_visible_filter(
    state: &AppState,
    connection_id: &str,
    database: &str,
    apply_visible_filter: bool,
) -> Result<Vec<String>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        list_schemas_once(state, connection_id, database, apply_visible_filter)
    })
    .await
}

pub async fn list_schema_infos_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<db::SchemaInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        list_schema_infos_once(state, connection_id, database)
    })
    .await
}

async fn list_schema_infos_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<db::SchemaInfo>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let db_config = connection_config(state, connection_id).await;
    let show_system_schemas = db_config.as_ref().is_some_and(|config| config.show_system_schemas);
    match clone_metadata_pool(state, &pool_key).await {
        Some(PoolKind::Postgres(pool)) => {
            return db::postgres::list_schema_infos_with_system(&pool, show_system_schemas).await;
        }
        Some(PoolKind::Agent(client)) if db_config.as_ref().is_some_and(|c| c.db_type == DatabaseType::Kingbase) => {
            let timeout = agent_metadata_timeout(db_config.as_ref());
            return kingbase::list_schema_infos(client, database, show_system_schemas, timeout).await;
        }
        _ => {}
    }

    let schemas = list_schemas_once(state, connection_id, database, false).await?;
    Ok(schemas.into_iter().map(|name| db::SchemaInfo { name, comment: None }).collect())
}

/// Renders one `list_data_types` row for the structure editor's dropdown:
/// search_path-visible simple lowercase names stay bare so they remain
/// interchangeable with the static list; everything else — off-search_path
/// schemas, mixed case, lowercase reserved words like a type literally named
/// `order` — comes back schema-qualified with the quoting the identifier
/// requires, so generated `CREATE TABLE` / `ALTER TABLE ... TYPE` resolves
/// (#14525 review follow-up).
fn render_postgres_type_name(schema: &str, name: &str, visible: bool) -> String {
    if visible
        && crate::sql_dialect::is_simple_lower_identifier(name)
        && !crate::sql_dialect::is_postgres_reserved_identifier(name)
    {
        return name.to_string();
    }
    format!(
        "{}.{}",
        crate::sql_dialect::quote_gaussdb_jdbc_identifier(schema, "\""),
        crate::sql_dialect::quote_gaussdb_jdbc_identifier(name, "\"")
    )
}

pub async fn list_data_types_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<String>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            return session
                .invoke_with_timeout::<Vec<String>>(
                    "listDataTypes",
                    serde_json::json!({ "connection": config.as_ref(), "database": database }),
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await
                .map(deduplicate_data_type_names);
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let mut client = client.lock().await;
            return client
                .list_data_types::<Vec<String>>(database, agent_metadata_timeout(db_config.as_ref()))
                .await
                .map(deduplicate_data_type_names);
        }
        if let Some(PoolKind::Postgres(pool)) = pool_handle.as_ref() {
            let entries = db::postgres::list_data_types(pool).await?;
            return Ok(entries
                .into_iter()
                .map(|entry| render_postgres_type_name(&entry.schema, &entry.name, entry.visible))
                .filter(|name| !name.is_empty())
                .collect::<Vec<_>>()
                .into_iter()
                .collect());
        }
        Ok(Vec::new())
    })
    .await
}

fn deduplicate_data_type_names(names: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut result = Vec::new();
    for name in names {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.to_ascii_lowercase();
        if seen.insert(key) {
            result.push(trimmed.to_string());
        }
    }
    result
}

async fn list_schemas_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    apply_visible_filter: bool,
) -> Result<Vec<String>, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let db_config = connection_config(state, connection_id).await;
    let show_system_schemas = db_config.as_ref().is_some_and(|config| config.show_system_schemas);
    let visible_schema_filter = visible_schema_filter(db_config.as_ref(), database, apply_visible_filter);

    {
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            return session
                .invoke_with_timeout::<Vec<String>>(
                    "listSchemas",
                    serde_json::json!({ "connection": config.as_ref(), "database": database }),
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await;
        }
        try_sqlserver!(pool_handle, list_schemas);
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let fallback_config = db_config.clone();
            let mut client = client.lock().await;
            match client
                .list_schemas_filtered::<Vec<String>>(
                    database,
                    visible_schema_filter.as_deref(),
                    show_system_schemas,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await
            {
                Ok(schemas) if !schemas.is_empty() => {
                    return Ok(filter_visible_schema_names(schemas, visible_schema_filter.as_deref()))
                }
                Ok(schemas) => {
                    if let Some(config) = fallback_config.as_ref() {
                        match native_postgres_metadata_pool(state, connection_id, database, config).await {
                            Ok(Some(pool)) => {
                                return db::postgres::list_schemas_with_system(&pool, show_system_schemas).await.map(
                                    |schemas| filter_visible_schema_names(schemas, visible_schema_filter.as_deref()),
                                )
                            }
                            Ok(None) => {
                                return Ok(filter_visible_schema_names(schemas, visible_schema_filter.as_deref()))
                            }
                            Err(error) => {
                                log::warn!(
                                    "[schema][agent:list_schemas:fallback-failed] connection_id={} database={} error={}",
                                    connection_id,
                                    database,
                                    error
                                );
                            }
                        }
                    }
                    return Ok(filter_visible_schema_names(schemas, visible_schema_filter.as_deref()));
                }
                Err(agent_error) => {
                    if let Some(config) = fallback_config.as_ref() {
                        if let Some(pool) =
                            native_postgres_metadata_pool(state, connection_id, database, config).await?
                        {
                            return db::postgres::list_schemas_with_system(&pool, show_system_schemas)
                                .await
                                .map(|schemas| filter_visible_schema_names(schemas, visible_schema_filter.as_deref()))
                                .map_err(|fallback_error| {
                                    crate::db::agent_driver::append_legacy_error_context(
                                        &agent_error,
                                        &format!("Native PostgreSQL metadata fallback failed: {fallback_error}"),
                                    )
                                });
                        }
                    }
                    return Err(agent_error);
                }
            }
        }
    }

    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

    match &pool {
        PoolKind::Mysql(p, mode) if *mode == MysqlMode::OceanBaseOracle => db::ob_oracle::list_schemas(p)
            .await
            .map(|schemas| filter_visible_schema_names(schemas, visible_schema_filter.as_deref())),
        PoolKind::Postgres(p) => db::postgres::list_schemas_with_system(p, show_system_schemas)
            .await
            .map(|schemas| filter_visible_schema_names(schemas, visible_schema_filter.as_deref())),
        #[cfg(feature = "duckdb-sidecar")]
        PoolKind::DuckDbWorker(client) => {
            let database = database.to_string();
            client
                .list_schemas(database)
                .await
                .map(|schemas| filter_visible_schema_names(schemas, visible_schema_filter.as_deref()))
        }
        _ => Ok(vec![]),
    }
}

fn visible_schema_filter(
    config: Option<&ConnectionConfig>,
    database: &str,
    apply_visible_filter: bool,
) -> Option<Vec<String>> {
    if !apply_visible_filter {
        return None;
    }
    config?.visible_schemas.as_ref()?.get(database).cloned()
}

fn filter_visible_schema_names(schemas: Vec<String>, visible: Option<&[String]>) -> Vec<String> {
    let Some(visible) = visible else {
        return schemas;
    };
    let visible: std::collections::HashSet<&str> = visible.iter().map(String::as_str).collect();
    schemas.into_iter().filter(|schema| visible.contains(schema.as_str())).collect()
}

pub async fn list_tables_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<db::TableInfo>, String> {
    list_tables_core_impl(
        state,
        connection_id,
        database,
        schema,
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
        false,
        None,
    )
    .await
}

/// Sidebar table-tree variant of [`list_tables_core`]: for PostgreSQL-family
/// connections `limit`/`offset` count top-level relations, and every partition
/// below a returned root is included in the same page. Other drivers ignore
/// the flag and keep row-based pagination.
pub async fn list_table_roots_page_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<db::TableInfo>, String> {
    list_tables_core_impl(
        state,
        connection_id,
        database,
        schema,
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
        true,
        None,
    )
    .await
}

/// Child tables of one parent table (TDengine: the child tables of a super
/// table), paged by `limit`/`offset`. Lets the sidebar load a super table's
/// children on demand instead of listing every child table up front.
///
/// Agents that predate this scope ignore it and answer with the unscoped list;
/// the post-filter keeps that answer from leaking unrelated tables.
pub async fn list_table_children_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    parent_name: &str,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<db::TableInfo>, String> {
    let tables = list_tables_core_impl(
        state,
        connection_id,
        database,
        schema,
        None,
        limit,
        offset,
        None,
        None,
        false,
        Some(parent_name),
    )
    .await?;
    Ok(tables
        .into_iter()
        .filter(|table| table.parent_name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case(parent_name)))
        .collect())
}

#[allow(clippy::too_many_arguments)]
async fn list_tables_core_impl(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    page_table_roots: bool,
    parent_table: Option<&str>,
) -> Result<Vec<db::TableInfo>, String> {
    let db_config = connection_config(state, connection_id).await;
    if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle) {
        validate_oceanbase_metadata_page(limit, offset)?;
        if limit == Some(0) {
            return Ok(vec![]);
        }
    }
    let metadata_session = TableReadSession::open(state, connection_id, database, "tables").await?;
    let result = retry_metadata_connection_for_session(
        state,
        connection_id,
        Some(database),
        metadata_session.client_session_id(),
        || {
            list_tables_once(
                state,
                connection_id,
                database,
                schema,
                filter,
                limit,
                offset,
                object_types,
                table_name_filter,
                metadata_session.client_session_id(),
                page_table_roots,
                parent_table,
            )
        },
    )
    .await;
    metadata_session.finish(state, connection_id, database, result.is_ok()).await;
    result
}

/// List vector database collections, returning structured info (name, id, dimension).
/// Only works for PoolKind::VectorDb connections; returns an error for other types.
pub async fn list_vector_collections_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<db::vector_driver::CollectionInfo>, String> {
    let pool_key = state
        .get_or_create_metadata_pool_for_session(
            connection_id,
            if database.is_empty() { None } else { Some(database) },
            None,
        )
        .await?;
    let client = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::VectorDb(client)) => client.clone(),
            _ => return Err("Not a vector database connection".to_string()),
        }
    };
    db::vector_driver::list_collections_with_db(&client, database).await
}

/// Get detailed metadata for a single vector collection (dimension, config, etc).
pub async fn get_vector_collection_detail_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    collection: &str,
) -> Result<db::vector_driver::CollectionInfo, String> {
    let pool_key = state
        .get_or_create_metadata_pool_for_session(
            connection_id,
            if database.is_empty() { None } else { Some(database) },
            None,
        )
        .await?;
    let client = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::VectorDb(client)) => client.clone(),
            _ => return Err("Not a vector database connection".to_string()),
        }
    };
    db::vector_driver::get_collection_detail(&client, database, collection).await
}

pub async fn drop_vector_database_core(state: &AppState, connection_id: &str, database: &str) -> Result<(), String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let client = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::VectorDb(client)) => client.clone(),
            _ => return Err("Not a vector database connection".to_string()),
        }
    };
    db::vector_driver::drop_database(&client, database).await
}

pub async fn drop_vector_collection_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    collection: &str,
) -> Result<(), String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let client = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::VectorDb(client)) => client.clone(),
            _ => return Err("Not a vector database connection".to_string()),
        }
    };
    db::vector_driver::drop_collection(&client, database, collection).await
}

pub async fn rename_vector_collection_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    collection: &str,
    new_name: &str,
) -> Result<(), String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let client = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::VectorDb(client)) => client.clone(),
            _ => return Err("Not a vector database connection".to_string()),
        }
    };
    db::vector_driver::rename_collection(&client, database, collection, new_name).await
}

pub async fn get_table_comment_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Option<String>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Err("Table comments are not available for linked server tables".to_string());
    }

    let metadata_session =
        EphemeralAgentMetadataSession::open(state, connection_id, Some(database), "table-comment").await;
    let result = get_table_comment_core_for_session(
        state,
        connection_id,
        database,
        schema,
        table,
        metadata_session.client_session_id(),
    )
    .await;
    metadata_session.finish(state, connection_id, Some(database)).await;
    result
}

pub async fn get_mysql_table_auto_increment_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    table: &str,
) -> Result<Option<String>, String> {
    let db_config = connection_config(state, connection_id).await;
    let supported = db_config.as_ref().is_some_and(|config| {
        crate::db_admin_sql::supports_mysql_auto_increment(Some(config.db_type), config.driver_profile.as_deref())
    });
    if !supported {
        return Err("AUTO_INCREMENT metadata is supported only for compatible MySQL-family connections.".to_string());
    }
    let uses_agent_metadata = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Goldendb);

    retry_metadata_connection_for_session(state, connection_id, Some(database), None, || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
        match &pool {
            PoolKind::Mysql(pool, mode) if *mode != MysqlMode::OceanBaseOracle => {
                db::mysql::get_table_auto_increment(pool, database, table).await
            }
            PoolKind::Agent(client) if uses_agent_metadata => {
                let sql = mysql_auto_increment_metadata_sql(database, table);
                let mut client = client.lock().await;
                let result = client
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            &sql,
                            Some(database),
                            None,
                            QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
                        ),
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await?;
                mysql_auto_increment_from_query_result(result)
            }
            _ => Err("AUTO_INCREMENT metadata is supported only for compatible MySQL-family connections.".to_string()),
        }
    })
    .await
}

fn mysql_auto_increment_metadata_sql(database: &str, table: &str) -> String {
    format!(
        "SELECT CAST(AUTO_INCREMENT AS CHAR) AS AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = {} AND TABLE_NAME = {} LIMIT 1",
        sql_string(database),
        sql_string(table),
    )
}

fn mysql_auto_increment_from_query_result(result: db::QueryResult) -> Result<Option<String>, String> {
    let column_index = result
        .columns
        .iter()
        .position(|column| column.eq_ignore_ascii_case("AUTO_INCREMENT"))
        .ok_or_else(|| "AUTO_INCREMENT metadata query did not return the AUTO_INCREMENT column.".to_string())?;
    let Some(value) = result.rows.first().and_then(|row| row.get(column_index)) else {
        return Ok(None);
    };
    let text = match value {
        serde_json::Value::Null => return Ok(None),
        serde_json::Value::String(value) => value.trim().to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        _ => return Err("AUTO_INCREMENT metadata query returned a non-numeric value.".to_string()),
    };
    if text.is_empty() {
        return Ok(None);
    }
    if !text.bytes().all(|byte| byte.is_ascii_digit()) || text.parse::<u64>().is_err() {
        return Err("AUTO_INCREMENT metadata query returned an out-of-range value.".to_string());
    }
    Ok(Some(text))
}

// Must not contain "connection": `is_connection_error` matches that substring, and the
// metadata retry would then rebuild and drop the shared pool under concurrent requests
// (t8y2/dbx#14067).
const TABLE_COMMENT_UNSUPPORTED_ERROR: &str = "Table comment lookup is not supported for this database type";

async fn get_table_comment_core_with_pool_key(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    pool_key: &str,
) -> Result<Option<String>, String> {
    let db_config = connection_config(state, connection_id).await;

    {
        let pool_handle = state.pool_handle(pool_key).await;
        try_sqlserver!(pool_handle, get_table_comment, schema, table);
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            if crate::connection::sql_database_type(config) == DatabaseType::Kingbase {
                return agent_pg_sequences::relation_comment(
                    pool_handle.as_ref().ok_or("Pool not found")?,
                    database,
                    schema,
                    table,
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await;
            }
            if is_oracle_external_driver_config(config.as_ref()) {
                return external_driver_oracle_table_comment(session.clone(), config.as_ref(), database, schema, table)
                    .await;
            }
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            if db_config
                .as_ref()
                .is_some_and(|config| matches!(config.db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle))
            {
                let sql = oracle_table_comment_sql(schema, table);
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let mut client = client.lock().await;
                let result = client
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            &sql,
                            Some(database),
                            Some(schema),
                            QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
                        ),
                        timeout,
                    )
                    .await?;
                return single_table_comment_from_query_result(result);
            }
            if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::SqlServer) {
                // JDBC `REMARKS` is always NULL on SQL Server, so the legacy Agent's
                // table list cannot supply the `MS_Description` written by the editor.
                let sql = db::sqlserver::sqlserver_table_comment_sql(schema, table);
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let mut client = client.lock().await;
                let result = client
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            &sql,
                            Some(database),
                            Some(schema),
                            QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
                        ),
                        timeout,
                    )
                    .await?;
                return single_table_comment_from_query_result(result);
            }
            if db_config.as_ref().is_some_and(|config| {
                matches!(config.db_type, DatabaseType::Kingbase | DatabaseType::Sundb | DatabaseType::Dameng)
            }) {
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let mut client = client.lock().await;
                return client.get_table_comment::<Option<String>>(database, schema, table, timeout).await;
            }
            if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Tdengine) {
                let metadata_database = if schema.trim().is_empty() { database } else { schema };
                let sql = tdengine_table_comment_sql(metadata_database, table);
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let mut client = client.lock().await;
                let result = client
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            &sql,
                            Some(database),
                            (!schema.trim().is_empty()).then_some(schema),
                            QueryExecutionOptions { max_rows: Some(2), ..Default::default() },
                        ),
                        timeout,
                    )
                    .await?;
                return single_table_comment_from_query_result(result);
            }
        }
    }

    let pool = clone_metadata_pool(state, pool_key).await.ok_or("Pool not found")?;

    match &pool {
        PoolKind::Mysql(p, mode)
            if *mode != MysqlMode::OceanBaseOracle
                && !db_config.as_ref().is_some_and(db::mysql_compatible::uses_show_metadata)
                && !db_config.as_ref().is_some_and(db::manticoresearch::is_config) =>
        {
            db::mysql::get_table_comment(p, database, table).await
        }
        PoolKind::Postgres(p) if !db_config.as_ref().is_some_and(is_questdb_config) => {
            db::postgres::get_table_comment(p, schema, table).await
        }
        _ => Err(TABLE_COMMENT_UNSUPPORTED_ERROR.to_string()),
    }
}

async fn get_table_comment_core_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Result<Option<String>, String> {
    retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
        get_table_comment_core_with_pool_key(state, connection_id, database, schema, table, &pool_key).await
    })
    .await
}

fn oracle_table_comment_sql(schema: &str, table: &str) -> String {
    format!(
        "SELECT COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = {} AND TABLE_NAME = {} AND TABLE_TYPE IN ('TABLE', 'VIEW')",
        sql_string(schema),
        sql_string(table),
    )
}

fn tdengine_table_comment_sql(database: &str, table: &str) -> String {
    format!(
        "SELECT table_comment FROM information_schema.ins_stables WHERE db_name = {} AND stable_name = {} \
         UNION ALL SELECT table_comment FROM information_schema.ins_tables WHERE db_name = {} AND table_name = {}",
        sql_string(database),
        sql_string(table),
        sql_string(database),
        sql_string(table),
    )
}

fn tdengine_table_comments_sql(database: &str, filter: &str) -> String {
    let pattern = tdengine_table_comment_like_pattern(filter);
    format!(
        "SELECT stable_name, table_comment FROM information_schema.ins_stables \
         WHERE db_name = {database} AND table_comment IS NOT NULL AND LOWER(table_comment) LIKE {pattern} \
         UNION ALL SELECT table_name, table_comment FROM information_schema.ins_tables \
         WHERE db_name = {database} AND table_comment IS NOT NULL AND LOWER(table_comment) LIKE {pattern}",
        database = sql_string(database),
        pattern = sql_string(&pattern),
    )
}

fn tdengine_table_comment_like_pattern(filter: &str) -> String {
    let normalized_filter = filter.trim().to_lowercase();
    if normalized_filter.is_empty() {
        return "%%".to_string();
    }

    let mut pattern = String::with_capacity(TDENGINE_LIKE_PATTERN_MAX_BYTES);
    pattern.push('%');
    for ch in normalized_filter.chars() {
        let fragment = match ch {
            '\\' | '%' | '_' => format!("\\{ch}"),
            _ => ch.to_string(),
        };
        if pattern.len() + fragment.len() + 1 > TDENGINE_LIKE_PATTERN_MAX_BYTES {
            break;
        }
        pattern.push_str(&fragment);
        pattern.push('%');
    }
    pattern
}

fn tdengine_table_comment_cache_key(database: &str, schema: &str, filter: &str) -> String {
    serde_json::json!([database, schema, filter.trim().to_lowercase()]).to_string()
}

fn single_table_comment_from_query_result(result: db::QueryResult) -> Result<Option<String>, String> {
    Ok(result
        .rows
        .first()
        .and_then(|row| row.iter().find_map(|value| value.as_str().map(str::to_string)))
        .filter(|value| !value.trim().is_empty()))
}

fn oracle_table_comments_sql(schema: &str, table_names: &[String]) -> Option<String> {
    oracle_table_comments_sql_for_owner(&oracle_owner_filter(schema), table_names)
}

fn oracle_table_comments_sql_for_owner(owner: &str, table_names: &[String]) -> Option<String> {
    if table_names.is_empty() {
        return None;
    }
    let names = table_names.iter().map(|name| sql_string(name)).collect::<Vec<_>>().join(", ");
    Some(format!(
        "SELECT TABLE_NAME, COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = {} AND TABLE_NAME IN ({}) AND TABLE_TYPE IN ('TABLE', 'VIEW') AND COMMENTS IS NOT NULL",
        owner,
        names,
    ))
}

fn table_comments_from_query_result(result: db::QueryResult) -> HashMap<String, String> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            let name = row.first()?.as_str()?.to_string();
            let comment = row.get(1)?.as_str()?.trim().to_string();
            (!name.is_empty() && !comment.is_empty()).then_some((name, comment))
        })
        .collect()
}

// Oracle 11g can spend about a minute evaluating SYS_CONTEXT inside the ALL_SYNONYMS START WITH clause.
const ORACLE_CURRENT_SCHEMA_SQL: &str = "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL";
// Private database links resolve in the session's current schema, and the metadata session
// may have switched to the requested owner. Reads through a link run as the login user, who
// owns the private links the session can use.
const ORACLE_SESSION_USER_SQL: &str = "SELECT SYS_CONTEXT('USERENV','SESSION_USER') AS SESSION_USER FROM DUAL";
const ORACLE_SYNONYM_MAX_DEPTH: usize = 16;

/// An object owner left empty on a database link stands for the link user's default schema,
/// which is only known after asking the remote database.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct OracleObjectRef {
    owner: String,
    name: String,
    db_link: Option<String>,
}

struct OracleSynonymResolver {
    current: OracleObjectRef,
    visited: HashSet<OracleObjectRef>,
    depth: usize,
    /// Candidates tried after the current chain finds nothing, last entry first.
    retries: Vec<OracleObjectRef>,
    database_link_name: bool,
}

impl OracleSynonymResolver {
    /// The SQL editor sends `TABLE@LINK` as a single table name. The literal name is read
    /// first, so a quoted local name that contains `@` keeps resolving even when no such link
    /// exists. Then it is read as a remote object owned by the requested schema, and last under
    /// the link user's default schema because a one-part reference still arrives with the query
    /// tab's schema.
    fn new(owner: String, name: String) -> Self {
        let current = OracleObjectRef { owner, name, db_link: None };
        let retries = match split_oracle_database_link(&current.name) {
            Some((name, db_link)) => {
                let remote = OracleObjectRef { owner: current.owner.clone(), name, db_link: Some(db_link) };
                let link_user = OracleObjectRef { owner: String::new(), ..remote.clone() };
                vec![link_user, remote]
            }
            None => Vec::new(),
        };
        let database_link_name = !retries.is_empty();
        Self { current: current.clone(), visited: HashSet::from([current]), depth: 0, retries, database_link_name }
    }

    /// Reads through a link, and every candidate of a name that may be a link, keep the login
    /// user as the session schema: the requested owner may only exist on the remote side.
    fn uses_login_schema(&self) -> bool {
        self.database_link_name || self.current.db_link.is_some()
    }

    fn current(&self) -> &OracleObjectRef {
        &self.current
    }

    fn include_public_synonym(&self) -> bool {
        self.depth == 0
    }

    fn can_follow(&self) -> bool {
        self.depth < ORACLE_SYNONYM_MAX_DEPTH
    }

    fn follow(&mut self, target: OracleObjectRef) -> bool {
        if !self.can_follow() || !self.visited.insert(target.clone()) {
            return false;
        }
        self.current = target;
        self.depth += 1;
        true
    }

    /// The local object reached through at least one synonym. A PUBLIC synonym does not resolve
    /// once it is qualified with the requested schema, so writes must address this object.
    /// Remote targets keep the synonym name, which already carries the database link.
    fn followed_local_target(&self) -> Option<&OracleObjectRef> {
        (self.depth > 0 && self.current.db_link.is_none()).then_some(&self.current)
    }

    fn retry_next_candidate(&mut self) -> bool {
        while let Some(target) = self.retries.pop() {
            if self.visited.insert(target.clone()) {
                self.current = target;
                self.depth = 0;
                return true;
            }
        }
        false
    }

    fn pending_database_link_user(&self) -> Option<String> {
        self.current.owner.is_empty().then(|| self.current.db_link.clone()).flatten()
    }

    fn resolve_database_link_user(&mut self, owner: String) -> bool {
        let resolved = OracleObjectRef { owner, ..self.current.clone() };
        if !self.visited.insert(resolved.clone()) {
            return false;
        }
        self.current = resolved;
        true
    }
}

/// Database link names are spliced into dictionary view names, so only the plain
/// `NAME[.DOMAIN]` spelling is accepted.
fn oracle_database_link_name(value: &str) -> Option<String> {
    let value = value.trim();
    let identifier_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '#');
    let valid = value.len() <= 128
        && value.split('.').enumerate().all(|(index, part)| {
            part.chars().next().is_some_and(|first| index > 0 || first.is_ascii_alphabetic())
                && part.chars().all(identifier_char)
        });
    valid.then(|| value.to_ascii_uppercase())
}

fn split_oracle_database_link(name: &str) -> Option<(String, String)> {
    let (object, db_link) = name.split_once('@')?;
    if object.is_empty() {
        return None;
    }
    Some((object.to_string(), oracle_database_link_name(db_link)?))
}

fn oracle_dictionary_link_suffix(db_link: Option<&str>) -> Result<String, String> {
    match db_link {
        None => Ok(String::new()),
        Some(link) => oracle_database_link_name(link)
            .map(|link| format!("@{link}"))
            .ok_or_else(|| "Invalid Oracle database link name".to_string()),
    }
}

fn oracle_database_link_user_sql(db_link: &str) -> Result<String, String> {
    Ok(format!("SELECT USERNAME FROM USER_USERS{}", oracle_dictionary_link_suffix(Some(db_link))?))
}

fn oracle_identifier_from_query_result(result: db::QueryResult, column: &str) -> Option<String> {
    let index = result.columns.iter().position(|name| name.trim().eq_ignore_ascii_case(column))?;
    let value = query_result_cell_string(result.rows.first()?, index)?;
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn oracle_current_schema_from_query_result(result: db::QueryResult) -> Result<String, String> {
    let schema_index = result
        .columns
        .iter()
        .position(|column| column.trim().eq_ignore_ascii_case("CURRENT_SCHEMA"))
        .ok_or_else(|| "Oracle current schema query did not return CURRENT_SCHEMA".to_string())?;
    let schema = result
        .rows
        .first()
        .and_then(|row| row.get(schema_index))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Oracle current schema query returned an empty schema".to_string())?;
    let schema = schema.trim();
    if schema.is_empty() {
        return Err("Oracle current schema query returned an empty schema".to_string());
    }
    Ok(schema.to_string())
}

#[cfg(test)]
fn oracle_columns_sql(schema: &str, table: &str) -> Result<String, String> {
    let schema = schema.trim();
    if schema.is_empty() {
        return Err("Oracle columns query requires a resolved schema".to_string());
    }
    oracle_columns_sql_for_resolved_owner(&schema.to_uppercase(), table, None)
}

fn oracle_columns_sql_for_resolved_owner(owner: &str, table: &str, db_link: Option<&str>) -> Result<String, String> {
    if owner.trim().is_empty() {
        return Err("Oracle columns query requires a resolved schema".to_string());
    }
    let owner = sql_string(owner);
    let at = oracle_dictionary_link_suffix(db_link)?;
    Ok(format!(
        "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.NULLABLE, c.DATA_DEFAULT, \
         c.DATA_LENGTH, c.DATA_PRECISION, c.DATA_SCALE, c.COLUMN_ID, \
         CASE WHEN EXISTS ( \
           SELECT 1 \
           FROM ALL_CONS_COLUMNS{at} cols \
           JOIN ALL_CONSTRAINTS{at} con \
             ON con.OWNER = cols.OWNER \
            AND con.CONSTRAINT_NAME = cols.CONSTRAINT_NAME \
            AND con.CONSTRAINT_TYPE = 'P' \
           WHERE cols.OWNER = c.OWNER \
             AND cols.TABLE_NAME = c.TABLE_NAME \
             AND cols.COLUMN_NAME = c.COLUMN_NAME \
         ) THEN 1 ELSE 0 END AS IS_PK, \
         ( \
           SELECT cm.COMMENTS \
           FROM ALL_COL_COMMENTS{at} cm \
           WHERE cm.OWNER = c.OWNER \
             AND cm.TABLE_NAME = c.TABLE_NAME \
             AND cm.COLUMN_NAME = c.COLUMN_NAME \
         ) AS COMMENTS \
         FROM ALL_TAB_COLUMNS{at} c \
         WHERE c.OWNER = {owner} \
           AND c.TABLE_NAME = {table} \
         ORDER BY c.COLUMN_ID",
        table = sql_string(table),
    ))
}

fn oracle_synonym_target_sql(
    owner: &str,
    table: &str,
    db_link: Option<&str>,
    include_public: bool,
) -> Result<String, String> {
    if owner.trim().is_empty() {
        return Err("Oracle synonym query requires a resolved schema".to_string());
    }
    let owner = sql_string(owner);
    let owner_filter =
        if include_public { format!("s.OWNER IN ({owner}, 'PUBLIC')") } else { format!("s.OWNER = {owner}") };
    let at = oracle_dictionary_link_suffix(db_link)?;
    // A link name in a remote dictionary is relative to the remote database, so the
    // resolver does not chain links.
    let remote_filter = if db_link.is_some() { " AND s.DB_LINK IS NULL" } else { "" };
    Ok(format!(
        "SELECT s.TABLE_OWNER, s.TABLE_NAME, s.DB_LINK \
         FROM ALL_SYNONYMS{at} s \
         WHERE s.SYNONYM_NAME = {} \
           AND {owner_filter}{remote_filter} \
         ORDER BY CASE WHEN s.OWNER = {owner} THEN 0 ELSE 1 END",
        sql_string(table),
    ))
}

fn oracle_object_type_sql(owner: &str, name: &str) -> String {
    format!(
        "SELECT OBJECT_TYPE FROM ALL_OBJECTS \
         WHERE OWNER = {} AND OBJECT_NAME = {} \
           AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')",
        sql_string(owner),
        sql_string(name),
    )
}

/// A materialized view is listed as both a TABLE and a MATERIALIZED VIEW object, and editing
/// must treat it as the latter.
fn oracle_object_type_from_query_result(result: db::QueryResult) -> Option<String> {
    let types: Vec<String> = result.rows.iter().filter_map(|row| query_result_cell_string(row, 0)).collect();
    ["MATERIALIZED VIEW", "VIEW", "TABLE"]
        .into_iter()
        .find(|candidate| types.iter().any(|object_type| object_type.eq_ignore_ascii_case(candidate)))
        .map(str::to_string)
}

fn oracle_synonym_target_from_query_result(
    result: db::QueryResult,
    source: &OracleObjectRef,
) -> Option<OracleObjectRef> {
    let owner_index = result.columns.iter().position(|column| column.eq_ignore_ascii_case("TABLE_OWNER"))?;
    let table_index = result.columns.iter().position(|column| column.eq_ignore_ascii_case("TABLE_NAME"))?;
    let link_index = result.columns.iter().position(|column| column.eq_ignore_ascii_case("DB_LINK"));
    let row = result.rows.first()?;
    let db_link =
        match link_index.and_then(|index| query_result_cell_string(row, index)).filter(|link| !link.is_empty()) {
            Some(link) => Some(oracle_database_link_name(&link)?),
            None => source.db_link.clone(),
        };
    // `CREATE SYNONYM s FOR t@link` stores no owner; the remote object belongs to the link user.
    let owner = match query_result_cell_string(row, owner_index) {
        Some(owner) => owner,
        None if db_link.is_some() => String::new(),
        None => return None,
    };
    Some(OracleObjectRef { owner, name: query_result_cell_string(row, table_index)?, db_link })
}

fn oracle_column_type(data_type: &str, precision: Option<i32>, scale: Option<i32>, length: Option<i32>) -> String {
    match data_type.to_ascii_uppercase().as_str() {
        "NUMBER" => match (precision, scale) {
            (Some(precision), Some(scale)) if scale > 0 => format!("NUMBER({precision},{scale})"),
            (Some(precision), _) => format!("NUMBER({precision})"),
            _ => "NUMBER".to_string(),
        },
        "VARCHAR2" | "NVARCHAR2" | "CHAR" | "NCHAR" | "RAW" => match length {
            Some(length) => format!("{data_type}({length})"),
            None => data_type.to_string(),
        },
        _ => data_type.to_string(),
    }
}

fn oracle_columns_from_query_result(result: db::QueryResult) -> Vec<db::ColumnInfo> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            let name = query_result_cell_string(&row, 0)?;
            let data_type = query_result_cell_string(&row, 1).unwrap_or_default();
            let nullable = query_result_cell_string(&row, 2).unwrap_or_default();
            let default_value = query_result_cell_string(&row, 3)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let length = query_result_cell_i64(&row, 4).and_then(|value| i32::try_from(value).ok());
            let precision = query_result_cell_i64(&row, 5).and_then(|value| i32::try_from(value).ok());
            let scale = query_result_cell_i64(&row, 6).and_then(|value| i32::try_from(value).ok());
            let is_primary_key = query_result_cell_i64(&row, 8).unwrap_or(0) == 1;
            let comment = query_result_cell_string(&row, 9).filter(|value| !value.trim().is_empty());
            Some(db::ColumnInfo {
                name,
                data_type: oracle_column_type(&data_type, precision, scale, length),
                is_nullable: nullable == "Y",
                column_default: default_value,
                is_primary_key,
                extra: None,
                comment,
                numeric_precision: precision,
                numeric_scale: scale,
                character_maximum_length: length,
                enum_values: None,
                ..Default::default()
            })
        })
        .collect()
}

/// Runs the Oracle column resolver's dictionary queries over either the native agent or an
/// external JDBC driver session.
enum OracleMetadataQuery<'a> {
    Agent { client: &'a mut db::agent_driver::AgentDriverClient, database: &'a str, timeout_duration: Option<Duration> },
    ExternalDriver { session: &'a crate::plugins::PluginDriverSession, config: &'a ConnectionConfig, database: &'a str },
}

impl OracleMetadataQuery<'_> {
    async fn run(&mut self, sql: &str, schema: Option<&str>, max_rows: usize) -> Result<db::QueryResult, String> {
        match self {
            Self::Agent { client, database, timeout_duration } => {
                client
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            sql,
                            if database.is_empty() { None } else { Some(*database) },
                            schema,
                            QueryExecutionOptions {
                                skip_server_output: true,
                                max_rows: Some(max_rows),
                                ..Default::default()
                            },
                        ),
                        *timeout_duration,
                    )
                    .await
            }
            Self::ExternalDriver { session, config, database } => {
                session
                    .invoke_with_timeout(
                        "executeQuery",
                        serde_json::json!({
                            "connection": config,
                            "database": database,
                            "schema": schema.unwrap_or(""),
                            "sql": sql,
                            "maxRows": max_rows
                        }),
                        agent_metadata_timeout(Some(config)),
                    )
                    .await
            }
        }
    }

    /// A query through a link that Oracle cannot resolve (`ORA-02019`) means the name was not
    /// a usable database link. That candidate yields no rows; other remote errors still fail.
    async fn run_candidate(
        &mut self,
        sql: &str,
        schema: Option<&str>,
        max_rows: usize,
        through_link: bool,
    ) -> Result<Option<db::QueryResult>, String> {
        match self.run(sql, schema, max_rows).await {
            Ok(result) => Ok(Some(result)),
            Err(error) if through_link && is_oracle_missing_database_link_error(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

fn is_oracle_missing_database_link_error(error: &str) -> bool {
    error.contains("ORA-02019")
}

async fn oracle_columns_via_sql(
    database: &str,
    schema: &str,
    table: &str,
    client: &mut db::agent_driver::AgentDriverClient,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ColumnInfo>, String> {
    let mut query = OracleMetadataQuery::Agent { client, database, timeout_duration };
    oracle_columns_via_metadata_query(&mut query, schema, table).await
}

async fn external_driver_oracle_columns_via_sql(
    session: Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    let mut query = OracleMetadataQuery::ExternalDriver { session: &session, config, database };
    oracle_columns_via_metadata_query(&mut query, schema, table).await
}

fn oracle_column_lookup_table_candidates(table: &str) -> Vec<String> {
    let exact = table.to_string();
    let uppercase = table.trim().to_uppercase();
    if uppercase.is_empty() || uppercase == exact {
        return vec![exact];
    }
    vec![exact, uppercase]
}

async fn oracle_columns_via_metadata_query(
    query: &mut OracleMetadataQuery<'_>,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    for candidate in oracle_column_lookup_table_candidates(table) {
        let columns = oracle_columns_via_metadata_query_exact(query, schema, &candidate).await?;
        if !columns.is_empty() {
            return Ok(columns);
        }
    }
    Ok(Vec::new())
}

async fn oracle_columns_via_metadata_query_exact(
    query: &mut OracleMetadataQuery<'_>,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    let request_schema = (!schema.trim().is_empty()).then_some(schema);
    let owner = match request_schema {
        Some(schema) => schema.trim().to_uppercase(),
        None => oracle_current_schema_from_query_result(query.run(ORACLE_CURRENT_SCHEMA_SQL, None, 1).await?)?,
    };
    let mut resolver = OracleSynonymResolver::new(owner, table.to_string());
    let mut session_user = None;

    loop {
        if resolver.uses_login_schema() && session_user.is_none() {
            let result = query.run(ORACLE_SESSION_USER_SQL, None, 1).await?;
            session_user = oracle_identifier_from_query_result(result, "SESSION_USER");
            if session_user.is_none() {
                return Ok(Vec::new());
            }
        }
        let session_schema = if resolver.uses_login_schema() { session_user.as_deref() } else { request_schema };
        let through_link = resolver.current().db_link.is_some();

        if let Some(db_link) = resolver.pending_database_link_user() {
            let sql = oracle_database_link_user_sql(&db_link)?;
            let owner = query
                .run_candidate(&sql, session_schema, 1, through_link)
                .await?
                .and_then(|result| oracle_identifier_from_query_result(result, "USERNAME"));
            if !owner.is_some_and(|owner| resolver.resolve_database_link_user(owner)) {
                if resolver.retry_next_candidate() {
                    continue;
                }
                return Ok(Vec::new());
            }
        }

        let object = resolver.current();
        let sql = oracle_columns_sql_for_resolved_owner(&object.owner, &object.name, object.db_link.as_deref())?;
        let columns = query
            .run_candidate(&sql, session_schema, 10_000, through_link)
            .await?
            .map(oracle_columns_from_query_result)
            .unwrap_or_default();
        if !columns.is_empty() {
            let mut columns = deduplicate_column_infos(columns);
            if let Some(target) = resolver.followed_local_target().cloned() {
                let sql = oracle_object_type_sql(&target.owner, &target.name);
                let object_type = oracle_object_type_from_query_result(query.run(&sql, session_schema, 10).await?);
                for column in &mut columns {
                    column.resolved_schema = Some(target.owner.clone());
                    column.resolved_table = Some(target.name.clone());
                    column.resolved_object_type = object_type.clone();
                }
            }
            return Ok(columns);
        }

        let target = if resolver.can_follow() {
            let object = resolver.current();
            let sql = oracle_synonym_target_sql(
                &object.owner,
                &object.name,
                object.db_link.as_deref(),
                resolver.include_public_synonym(),
            )?;
            query
                .run_candidate(&sql, session_schema, 1, through_link)
                .await?
                .and_then(|result| oracle_synonym_target_from_query_result(result, resolver.current()))
        } else {
            None
        };
        if target.is_some_and(|target| resolver.follow(target)) || resolver.retry_next_candidate() {
            continue;
        }
        return Ok(Vec::new());
    }
}

fn should_query_oracle_columns_via_sql_first(db_type: &DatabaseType, client_session_id: Option<&str>) -> bool {
    *db_type == DatabaseType::Oracle && client_session_id.is_some_and(|session_id| !session_id.trim().is_empty())
}

fn object_statistics_owner_filter(schema: &str, exact_identity: bool) -> String {
    if exact_identity && !schema.is_empty() {
        sql_string(schema)
    } else {
        oracle_owner_filter(schema)
    }
}

fn oracle_object_statistics_dba_segments_sql(schema: &str, exact_identity: bool) -> String {
    oracle_object_statistics_owner_segments_sql(schema, "DBA_SEGMENTS", exact_identity)
}

fn oracle_object_statistics_owner_segments_sql(schema: &str, segment_view: &str, exact_identity: bool) -> String {
    let owner = object_statistics_owner_filter(schema, exact_identity);
    format!(
        "SELECT t.TABLE_NAME, t.OWNER, t.NUM_ROWS, NVL(s.BYTES, 0) AS TOTAL_BYTES, \
                TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT, \
                TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT \
         FROM ALL_TABLES t \
         LEFT JOIN ALL_OBJECTS o \
           ON o.OWNER = {owner} AND o.OBJECT_NAME = t.TABLE_NAME AND o.OBJECT_TYPE = 'TABLE' AND o.SUBOBJECT_NAME IS NULL \
         LEFT JOIN ( \
           SELECT owner, table_name, SUM(bytes) AS BYTES \
           FROM ( \
             SELECT s.OWNER, s.SEGMENT_NAME AS TABLE_NAME, s.BYTES \
             FROM {segment_view} s \
             WHERE s.OWNER = {owner} AND s.SEGMENT_TYPE IN ('TABLE','TABLE PARTITION','TABLE SUBPARTITION') \
             UNION ALL \
             SELECT i.TABLE_OWNER AS OWNER, i.TABLE_NAME, s.BYTES \
             FROM ALL_INDEXES i \
             JOIN {segment_view} s ON s.OWNER = i.OWNER AND s.SEGMENT_NAME = i.INDEX_NAME \
             WHERE i.TABLE_OWNER = {owner} AND s.SEGMENT_TYPE IN ('INDEX','INDEX PARTITION','INDEX SUBPARTITION') \
             UNION ALL \
             SELECT l.OWNER, l.TABLE_NAME, s.BYTES \
             FROM ALL_LOBS l \
             JOIN {segment_view} s ON s.OWNER = l.OWNER AND s.SEGMENT_NAME IN (l.SEGMENT_NAME, l.INDEX_NAME) \
             WHERE l.OWNER = {owner} AND s.SEGMENT_TYPE IN ('LOBSEGMENT','LOB PARTITION','LOB SUBPARTITION','LOBINDEX') \
           ) \
           GROUP BY owner, table_name \
         ) s ON s.OWNER = t.OWNER AND s.TABLE_NAME = t.TABLE_NAME \
         WHERE t.OWNER = {owner} AND t.NESTED = 'NO' \
         ORDER BY t.TABLE_NAME"
    )
}

fn oracle_object_statistics_user_segments_sql(schema: &str, exact_identity: bool) -> String {
    let owner = object_statistics_owner_filter(schema, exact_identity);
    // USER_SEGMENTS exposes objects owned by the login/current user, while DBX
    // may switch CURRENT_SCHEMA before metadata queries for cross-schema browsing.
    format!(
        "SELECT t.TABLE_NAME, t.OWNER, t.NUM_ROWS, NVL(s.BYTES, 0) AS TOTAL_BYTES, \
                TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT, \
                TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT \
         FROM ALL_TABLES t \
         LEFT JOIN USER_OBJECTS o \
           ON o.OBJECT_NAME = t.TABLE_NAME AND o.OBJECT_TYPE = 'TABLE' AND o.SUBOBJECT_NAME IS NULL \
         LEFT JOIN ( \
           SELECT table_name, SUM(bytes) AS BYTES \
           FROM ( \
             SELECT s.SEGMENT_NAME AS TABLE_NAME, s.BYTES \
             FROM USER_SEGMENTS s \
             WHERE s.SEGMENT_TYPE IN ('TABLE','TABLE PARTITION','TABLE SUBPARTITION') \
             UNION ALL \
             SELECT i.TABLE_NAME, s.BYTES \
             FROM ALL_INDEXES i \
             JOIN USER_SEGMENTS s ON s.SEGMENT_NAME = i.INDEX_NAME \
             WHERE i.TABLE_OWNER = {owner} AND s.SEGMENT_TYPE IN ('INDEX','INDEX PARTITION','INDEX SUBPARTITION') \
             UNION ALL \
             SELECT l.TABLE_NAME, s.BYTES \
             FROM ALL_LOBS l \
             JOIN USER_SEGMENTS s ON s.SEGMENT_NAME IN (l.SEGMENT_NAME, l.INDEX_NAME) \
             WHERE l.OWNER = {owner} AND s.SEGMENT_TYPE IN ('LOBSEGMENT','LOB PARTITION','LOB SUBPARTITION','LOBINDEX') \
           ) \
           GROUP BY table_name \
         ) s ON s.TABLE_NAME = t.TABLE_NAME \
         WHERE t.OWNER = {owner} AND t.OWNER = USER AND t.NESTED = 'NO' \
         ORDER BY t.TABLE_NAME"
    )
}

fn oracle_object_statistics_rows_and_timestamps_sql(schema: &str, exact_identity: bool) -> String {
    let owner = object_statistics_owner_filter(schema, exact_identity);
    format!(
        "SELECT t.TABLE_NAME, t.OWNER, t.NUM_ROWS, CAST(NULL AS NUMBER) AS TOTAL_BYTES, \
                TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT, \
                TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT \
         FROM ALL_TABLES t \
         LEFT JOIN ALL_OBJECTS o \
           ON o.OWNER = {owner} AND o.OBJECT_NAME = t.TABLE_NAME AND o.OBJECT_TYPE = 'TABLE' AND o.SUBOBJECT_NAME IS NULL \
         WHERE t.OWNER = {owner} AND t.NESTED = 'NO' \
         ORDER BY t.TABLE_NAME"
    )
}

fn oracle_object_statistics_rows_only_sql(schema: &str, exact_identity: bool) -> String {
    format!(
        "SELECT t.TABLE_NAME, t.OWNER, t.NUM_ROWS, CAST(NULL AS NUMBER) AS TOTAL_BYTES \
         FROM ALL_TABLES t \
         WHERE t.OWNER = {} AND t.NESTED = 'NO' \
         ORDER BY t.TABLE_NAME",
        object_statistics_owner_filter(schema, exact_identity),
    )
}

fn dameng_object_statistics_sql(schema: &str, rows: &str, size: &str) -> String {
    // DM exposes a table-scoped size estimator. It avoids joining the global
    // segment and index dictionaries, which can exhaust memory on large catalogs.
    format!(
        "SELECT t.TABLE_NAME, t.OWNER, {rows} AS NUM_ROWS, {size} AS TOTAL_BYTES \
         FROM ALL_TABLES t \
         WHERE t.OWNER = {} AND (t.NESTED IS NULL OR t.NESTED = 'NO') \
         ORDER BY t.TABLE_NAME",
        oracle_owner_filter(schema),
    )
}

/// One attempt of an object-statistics fallback chain: a log label, the SQL to
/// run, and whether an empty (but successful) result should be accepted instead
/// of falling through to the next attempt.
type ObjectStatisticsAttempt = (&'static str, String, bool);

fn oracle_object_statistics_query_plan(schema: &str, exact_identity: bool) -> Vec<ObjectStatisticsAttempt> {
    // Oracle ships no ALL_SEGMENTS view — the dictionary only has USER_SEGMENTS
    // and DBA_SEGMENTS — so the former first attempt raised ORA-00942 everywhere.
    vec![
        ("dba-segments", oracle_object_statistics_dba_segments_sql(schema, exact_identity), true),
        ("user-segments", oracle_object_statistics_user_segments_sql(schema, exact_identity), false),
        ("rows-and-timestamps", oracle_object_statistics_rows_and_timestamps_sql(schema, exact_identity), true),
        ("rows-only", oracle_object_statistics_rows_only_sql(schema, exact_identity), true),
    ]
}

fn oceanbase_oracle_object_statistics_sql(schema: &str, exact_identity: bool) -> String {
    format!(
        r#"WITH locations AS (
  SELECT DISTINCT DATABASE_NAME, TABLE_NAME, TABLE_ID, TABLE_TYPE,
         DATA_TABLE_ID, TABLET_ID, LS_ID, SVR_IP, SVR_PORT, ROLE
  FROM SYS.DBA_OB_TABLE_LOCATIONS WHERE DATABASE_NAME = {owner}
), base_tables AS (
  SELECT DISTINCT DATABASE_NAME, TABLE_NAME, TABLE_ID FROM locations
  WHERE TABLE_TYPE = 'USER TABLE'
), owned_tablets AS (
  SELECT b.DATABASE_NAME, b.TABLE_NAME, l.TABLET_ID,
         MAX(CASE WHEN l.ROLE = 'LEADER' THEN l.LS_ID END) AS LS_ID,
         MAX(CASE WHEN l.ROLE = 'LEADER' THEN l.SVR_IP END) AS SVR_IP,
         MAX(CASE WHEN l.ROLE = 'LEADER' THEN l.SVR_PORT END) AS SVR_PORT,
         SUM(CASE WHEN l.ROLE = 'LEADER' THEN 1 ELSE 0 END) AS LEADER_COUNT
  FROM base_tables b JOIN locations l
    ON l.DATABASE_NAME = b.DATABASE_NAME
   AND (l.TABLE_ID = b.TABLE_ID OR (l.DATA_TABLE_ID = b.TABLE_ID
        AND l.TABLE_TYPE IN ('INDEX', 'LOB AUX TABLE')))
  GROUP BY b.DATABASE_NAME, b.TABLE_NAME, l.TABLET_ID
), tablet_sizes AS (
  SELECT o.DATABASE_NAME, o.TABLE_NAME, o.TABLET_ID,
         CASE WHEN o.LEADER_COUNT = 1 AND COUNT(r.TABLET_ID) = 1
                   AND COUNT(r.REQUIRED_SIZE) = 1
              THEN MAX(r.REQUIRED_SIZE) ELSE NULL END AS TABLET_BYTES
  FROM owned_tablets o LEFT JOIN SYS.DBA_OB_TABLET_REPLICAS r
    ON r.TABLET_ID = o.TABLET_ID AND r.LS_ID = o.LS_ID
   AND r.SVR_IP = o.SVR_IP AND r.SVR_PORT = o.SVR_PORT
  GROUP BY o.DATABASE_NAME, o.TABLE_NAME, o.TABLET_ID, o.LEADER_COUNT
), sizes AS (
  SELECT DATABASE_NAME, TABLE_NAME,
         CASE WHEN COUNT(*) = COUNT(TABLET_BYTES)
              THEN SUM(TABLET_BYTES) ELSE NULL END AS TOTAL_BYTES
  FROM tablet_sizes GROUP BY DATABASE_NAME, TABLE_NAME
)
SELECT t.TABLE_NAME, t.OWNER, t.NUM_ROWS, s.TOTAL_BYTES
FROM ALL_TABLES t
LEFT JOIN sizes s ON s.DATABASE_NAME = t.OWNER AND s.TABLE_NAME = t.TABLE_NAME
WHERE t.OWNER = {owner} AND t.NESTED = 'NO'
ORDER BY t.TABLE_NAME"#,
        owner = object_statistics_owner_filter(schema, exact_identity),
    )
}

fn oceanbase_oracle_object_statistics_query_plan(schema: &str, exact_identity: bool) -> Vec<ObjectStatisticsAttempt> {
    vec![
        ("tablet-replicas", oceanbase_oracle_object_statistics_sql(schema, exact_identity), true),
        ("rows-only", oracle_object_statistics_rows_only_sql(schema, exact_identity), true),
    ]
}

fn dameng_object_statistics_query_plan(schema: &str) -> Vec<ObjectStatisticsAttempt> {
    // NUM_ROWS can be NULL until optimizer statistics are collected. Prefer
    // DM's table counter, but keep size and row metadata independently usable
    // when either function is unavailable to the current user.
    let rows = "NVL(NULLIF(TABLE_ROWCOUNT(t.OWNER, t.TABLE_NAME), -1), t.NUM_ROWS)";
    let size = "NVL(TABLE_USED_PAGES(t.OWNER, t.TABLE_NAME) * PAGE, 0)";
    let no_size = "CAST(NULL AS NUMBER)";
    vec![
        ("table-used-pages", dameng_object_statistics_sql(schema, rows, size), true),
        ("rows-only", dameng_object_statistics_sql(schema, rows, no_size), true),
        ("catalog-with-size", dameng_object_statistics_sql(schema, "t.NUM_ROWS", size), true),
        ("catalog-only", dameng_object_statistics_sql(schema, "t.NUM_ROWS", no_size), true),
    ]
}

fn vastbase_object_statistics_sql(schema: &str) -> String {
    let schema = if schema.is_empty() { "public" } else { schema };
    format!(
        "SELECT c.relname, n.nspname, \
                CASE WHEN c.reltuples >= 0 THEN CAST(c.reltuples AS BIGINT) END AS estimated_rows, \
                CASE WHEN c.relkind <> 'f' THEN pg_catalog.pg_total_relation_size(c.oid) END AS total_bytes \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = E{} AND c.relkind IN ('r','m','f','p') \
         ORDER BY c.relname",
        sql_string(&schema.replace('\\', "\\\\")),
    )
}

fn gbase8a_object_statistics_sql(database: &str) -> String {
    format!(
        "SELECT TABLE_NAME, TABLE_SCHEMA, TABLE_ROWS, \
                COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS TOTAL_BYTES \
         FROM information_schema.TABLES \
         WHERE TABLE_SCHEMA = {} AND TABLE_TYPE <> 'VIEW' \
         ORDER BY TABLE_NAME",
        sql_string(database),
    )
}

fn query_result_cell_i64(row: &[serde_json::Value], index: usize) -> Option<i64> {
    let value = row.get(index)?;
    if value.is_null() {
        return None;
    }
    value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|value| i64::try_from(value).ok()))
        .or_else(|| value.as_f64().map(|value| value as i64))
        .or_else(|| value.as_str()?.trim().parse::<i64>().ok())
}

fn oracle_timestamp_cell(row: &[serde_json::Value], index: usize) -> Option<String> {
    query_result_cell_string(row, index).map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
}

fn oracle_object_statistics_from_query_result(result: db::QueryResult) -> Vec<db::ObjectStatistics> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            let name = query_result_cell_string(&row, 0)?;
            if name.trim().is_empty() {
                return None;
            }
            Some(db::ObjectStatistics {
                name,
                schema: query_result_cell_string(&row, 1),
                estimated_rows: query_result_cell_i64(&row, 2),
                total_bytes: query_result_cell_i64(&row, 3),
                created_at: oracle_timestamp_cell(&row, 4),
                updated_at: oracle_timestamp_cell(&row, 5),
                ..Default::default()
            })
        })
        .collect()
}

fn comment_is_blank(comment: &Option<String>) -> bool {
    comment.as_deref().map(str::trim).unwrap_or("").is_empty()
}

fn oracle_table_info_can_have_comment(table: &db::TableInfo) -> bool {
    oracle_type_is_table_or_view(&table.table_type)
}

fn oracle_object_info_can_have_table_comment(object: &db::ObjectInfo) -> bool {
    oracle_type_is_table_or_view(&object.object_type)
}

fn oracle_type_is_table_or_view(value: &str) -> bool {
    let normalized = value.to_ascii_uppercase().replace([' ', '-'], "_");
    matches!(normalized.as_str(), "TABLE" | "BASE_TABLE" | "VIEW")
}

fn oracle_missing_table_comment_names(tables: &[db::TableInfo]) -> Vec<String> {
    unique_oracle_comment_names(
        tables
            .iter()
            .filter(|table| oracle_table_info_can_have_comment(table) && comment_is_blank(&table.comment))
            .map(|table| table.name.as_str()),
    )
}

fn oracle_missing_object_table_comment_names(objects: &[db::ObjectInfo]) -> Vec<String> {
    unique_oracle_comment_names(
        objects
            .iter()
            .filter(|object| oracle_object_info_can_have_table_comment(object) && comment_is_blank(&object.comment))
            .map(|object| object.name.as_str()),
    )
}

fn unique_oracle_comment_names<'a>(names: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut unique = Vec::new();
    for name in names {
        let name = name.trim();
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        unique.push(name.to_string());
    }
    unique
}

fn apply_table_comments(tables: &mut [db::TableInfo], comments: &HashMap<String, String>) {
    let mut lookup = table_comment_lookup(comments);
    for table in tables {
        if !comment_is_blank(&table.comment) {
            continue;
        }
        if let Some(comment) = lookup(&table.name) {
            table.comment = Some(comment.clone());
        }
    }
}

fn apply_oracle_object_table_comments(objects: &mut [db::ObjectInfo], comments: &HashMap<String, String>) {
    let mut lookup = table_comment_lookup(comments);
    for object in objects {
        if !comment_is_blank(&object.comment) {
            continue;
        }
        if let Some(comment) = lookup(&object.name) {
            object.comment = Some(comment.clone());
        }
    }
}

fn table_comment_lookup<'a>(comments: &'a HashMap<String, String>) -> impl FnMut(&str) -> Option<&'a String> {
    let mut folded = None;
    move |name| {
        if comments.is_empty() {
            return None;
        }
        comments.get(name).or_else(|| {
            // Missing comments are common. Build the ASCII fallback once per
            // result, retaining the first match in the original iteration order.
            let index = folded.get_or_insert_with(|| {
                let mut index = HashMap::with_capacity(comments.len());
                for (key, value) in comments {
                    index.entry(key.to_ascii_lowercase()).or_insert(value);
                }
                index
            });
            index.get(&name.to_ascii_lowercase()).copied()
        })
    }
}

async fn oracle_table_comments_for_names(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    table_names: &[String],
    timeout_duration: Option<Duration>,
) -> Result<HashMap<String, String>, String> {
    let mut comments = HashMap::new();
    for chunk in table_names.chunks(ORACLE_TABLE_COMMENT_BATCH_SIZE) {
        let Some(sql) = oracle_table_comments_sql(schema, chunk) else {
            continue;
        };
        let result = client
            .execute_query_with_timeout::<db::QueryResult>(
                agent_execute_query_params(
                    &sql,
                    if database.is_empty() { None } else { Some(database) },
                    if schema.is_empty() { None } else { Some(schema) },
                    QueryExecutionOptions {
                        skip_server_output: true,
                        max_rows: Some(chunk.len()),
                        ..Default::default()
                    },
                ),
                timeout_duration,
            )
            .await?;
        comments.extend(table_comments_from_query_result(result));
    }
    Ok(comments)
}

async fn load_oracle_table_comments_for_tables(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    tables: &mut [db::TableInfo],
    timeout_duration: Option<Duration>,
) -> Result<(), String> {
    let table_names = oracle_missing_table_comment_names(tables);
    if table_names.is_empty() {
        return Ok(());
    }
    let comments = oracle_table_comments_for_names(client, database, schema, &table_names, timeout_duration).await?;
    apply_table_comments(tables, &comments);
    Ok(())
}

async fn load_tdengine_table_comments_for_filter(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    filter: &str,
    tables: &mut [db::TableInfo],
) -> Result<(), String> {
    let metadata_database = if schema.trim().is_empty() { database } else { schema };
    let sql = tdengine_table_comments_sql(metadata_database, filter);
    let cache_key = tdengine_table_comment_cache_key(database, schema, filter);
    let result = client
        .execute_query_cached_with_timeout::<db::QueryResult>(
            cache_key,
            TDENGINE_COMMENT_SEARCH_CACHE_TTL,
            agent_execute_query_params(
                &sql,
                if database.is_empty() { None } else { Some(database) },
                if schema.is_empty() { None } else { Some(schema) },
                QueryExecutionOptions::default(),
            ),
            Some(TDENGINE_COMMENT_SEARCH_TIMEOUT),
        )
        .await?;
    let comments = table_comments_from_query_result(result);
    apply_table_comments(tables, &comments);
    Ok(())
}

pub(super) async fn load_oracle_table_comments_for_objects(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    objects: &mut [db::ObjectInfo],
    timeout_duration: Option<Duration>,
) -> Result<(), String> {
    let table_names = oracle_missing_object_table_comment_names(objects);
    if table_names.is_empty() {
        return Ok(());
    }
    let comments = oracle_table_comments_for_names(client, database, schema, &table_names, timeout_duration).await?;
    apply_oracle_object_table_comments(objects, &comments);
    Ok(())
}

/// Fills table and view comments on an exact-identity object list. The owner and
/// names are matched verbatim, because case-folding them could attach the comment
/// of a different object such as `APP.T` to `"app"."t"`. Comments are decorative
/// here, so a failed lookup is logged and keeps the listing usable.
async fn load_oracle_exact_table_comments_for_objects(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    owner: &str,
    objects: &mut [db::ObjectInfo],
    timeout_duration: Option<Duration>,
) {
    let table_names = objects
        .iter()
        .filter(|object| oracle_object_info_can_have_table_comment(object) && comment_is_blank(&object.comment))
        .map(|object| object.name.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let owner_literal = sql_string(owner);
    let mut comments = HashMap::new();
    for chunk in table_names.chunks(ORACLE_TABLE_COMMENT_BATCH_SIZE) {
        let Some(sql) = oracle_table_comments_sql_for_owner(&owner_literal, chunk) else {
            continue;
        };
        let params = agent_execute_query_params(
            &sql,
            (!database.is_empty()).then_some(database),
            None,
            QueryExecutionOptions { skip_server_output: true, max_rows: Some(chunk.len()), ..Default::default() },
        );
        match client.execute_query_with_timeout::<db::QueryResult>(params, timeout_duration).await {
            Ok(result) => comments.extend(table_comments_from_query_result(result)),
            Err(error) => {
                log::warn!("[schema][oracle:list_objects:comment-lookup-failed] owner={owner} error={error}");
                break;
            }
        }
    }
    for object in objects.iter_mut().filter(|object| oracle_object_info_can_have_table_comment(object)) {
        if comment_is_blank(&object.comment) {
            if let Some(comment) = comments.get(&object.name) {
                object.comment = Some(comment.clone());
            }
        }
    }
}

/// Runs an object-statistics fallback chain against an arbitrary query
/// transport, so the agent drivers and generic JDBC connections
/// (`PoolKind::ExternalDriver`) can share the same vendor SQL and the same
/// "try the next catalog view" behaviour.
async fn object_statistics_from_query_plan<F, Fut>(
    vendor: &str,
    schema: &str,
    plan: Vec<ObjectStatisticsAttempt>,
    mut run: F,
) -> Result<Vec<db::ObjectStatistics>, String>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<db::QueryResult, String>>,
{
    let mut last_error = None;
    for (source, sql, accept_empty) in plan {
        match run(sql).await {
            Ok(result) if accept_empty || !result.rows.is_empty() => {
                return Ok(oracle_object_statistics_from_query_result(result));
            }
            Ok(_) => {
                log::debug!("[schema][{vendor}:list_object_statistics:empty-fallback] schema={schema} source={source}");
            }
            Err(error) => {
                // SQL variants can work around missing privileges or functions, but
                // session recovery belongs to the outer metadata retry loop.
                if db::agent_driver::try_agent_error_from_legacy(&error).is_some_and(|failure| {
                    RecoveryPolicy::decide(&failure, RecoveryScope::ReadOnlyMetadata { retried: false })
                        .discards_session()
                }) {
                    return Err(error);
                }
                log::debug!(
                    "[schema][{vendor}:list_object_statistics:fallback-failed] schema={schema} source={source} error={error}"
                );
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| format!("{vendor} object statistics are unavailable")))
}

async fn oracle_agent_list_object_statistics(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    exact_identity: bool,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ObjectStatistics>, String> {
    object_statistics_from_query_plan(
        "Oracle",
        schema,
        oracle_object_statistics_query_plan(schema, exact_identity),
        |sql| {
            let client = client.clone();
            async move {
                let mut client = client.lock().await;
                agent_object_statistics_query(&mut client, database, schema, &sql, timeout_duration).await
            }
        },
    )
    .await
}

async fn dameng_agent_list_object_statistics(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ObjectStatistics>, String> {
    object_statistics_from_query_plan("Dameng", schema, dameng_object_statistics_query_plan(schema), |sql| {
        let client = client.clone();
        async move {
            let mut client = client.lock().await;
            agent_object_statistics_query(&mut client, database, schema, &sql, timeout_duration).await
        }
    })
    .await
}

async fn agent_list_object_statistics(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    sql: String,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ObjectStatistics>, String> {
    let mut client = client.lock().await;
    let result = agent_object_statistics_query(&mut client, database, schema, &sql, timeout_duration).await?;
    Ok(oracle_object_statistics_from_query_result(result))
}

/// Vendors whose object statistics can be collected over a generic JDBC
/// connection (`PoolKind::ExternalDriver`).
///
/// The bundled JDBC plugin exposes no `listObjectStatistics` RPC, but the
/// vendor statistics SQL is plain SQL that runs fine through `executeQuery`, so
/// the only missing piece is recognising which database sits behind the JDBC
/// URL. The prefixes mirror `DbxJdbcPlugin.driverQuirks`, which picks its own
/// metadata dialect the same way.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ExternalDriverStatisticsDialect {
    Oracle,
    OceanbaseOracle,
    Dameng,
    Kingbase,
}

fn external_driver_statistics_dialect(config: &ConnectionConfig) -> Option<ExternalDriverStatisticsDialect> {
    if config.db_type == DatabaseType::OceanbaseOracle
        || crate::models::connection::jdbc_dialect_hint(config)
            == Some(crate::models::connection::JdbcDialectHint::OceanbaseOracle)
    {
        return Some(ExternalDriverStatisticsDialect::OceanbaseOracle);
    }
    // `is_oracle_external_driver_config` (added alongside the JDBC Oracle DDL
    // fix) checks both the `jdbc:oracle:` URL prefix and the driver class, so
    // it recognises more real-world configs than a URL-only sniff would.
    if config.db_type == DatabaseType::Oracle || is_oracle_external_driver_config(config) {
        return Some(ExternalDriverStatisticsDialect::Oracle);
    }
    match crate::connection::sql_database_type(config) {
        DatabaseType::Dameng => return Some(ExternalDriverStatisticsDialect::Dameng),
        DatabaseType::Kingbase => return Some(ExternalDriverStatisticsDialect::Kingbase),
        // Generic JDBC connections carry no vendor in `db_type`; sniff the URL.
        DatabaseType::Jdbc => {}
        _ => return None,
    }
    let url = config.connection_string.as_deref().map(str::trim).filter(|url| !url.is_empty())?.to_ascii_lowercase();
    if url.starts_with("jdbc:dm:") || url.starts_with("jdbc:dm6:") {
        Some(ExternalDriverStatisticsDialect::Dameng)
    } else {
        None
    }
}

fn external_driver_statistics_query_plan(
    dialect: ExternalDriverStatisticsDialect,
    schema: &str,
    exact_identity: bool,
) -> Vec<ObjectStatisticsAttempt> {
    match dialect {
        ExternalDriverStatisticsDialect::Oracle => oracle_object_statistics_query_plan(schema, exact_identity),
        ExternalDriverStatisticsDialect::OceanbaseOracle => {
            oceanbase_oracle_object_statistics_query_plan(schema, exact_identity)
        }
        ExternalDriverStatisticsDialect::Dameng => dameng_object_statistics_query_plan(schema),
        ExternalDriverStatisticsDialect::Kingbase => kingbase::object_statistics_query_plan(schema),
    }
}

fn external_driver_statistics_vendor(dialect: ExternalDriverStatisticsDialect) -> &'static str {
    match dialect {
        ExternalDriverStatisticsDialect::Oracle => "Oracle",
        ExternalDriverStatisticsDialect::OceanbaseOracle => "OceanBase Oracle",
        ExternalDriverStatisticsDialect::Dameng => "Dameng",
        ExternalDriverStatisticsDialect::Kingbase => "Kingbase",
    }
}

async fn external_driver_list_object_statistics(
    session: Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    dialect: ExternalDriverStatisticsDialect,
    database: &str,
    schema: &str,
    exact_identity: bool,
) -> Result<Vec<db::ObjectStatistics>, String> {
    let timeout_duration = agent_metadata_timeout(Some(config));
    object_statistics_from_query_plan(
        external_driver_statistics_vendor(dialect),
        schema,
        external_driver_statistics_query_plan(dialect, schema, exact_identity),
        |sql| {
            let session = session.clone();
            async move {
                session
                    .invoke_with_timeout(
                        "executeQuery",
                        serde_json::json!({
                            "connection": config,
                            "database": database,
                            "schema": schema,
                            "sql": sql,
                            "maxRows": 10_000,
                            "fetchSize": 1000,
                        }),
                        timeout_duration,
                    )
                    .await
            }
        },
    )
    .await
}

async fn agent_object_statistics_query(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    sql: &str,
    timeout_duration: Option<Duration>,
) -> Result<db::QueryResult, String> {
    client
        .execute_query_with_timeout(
            agent_execute_query_params(
                sql,
                if database.is_empty() { None } else { Some(database) },
                if schema.is_empty() { None } else { Some(schema) },
                QueryExecutionOptions { skip_server_output: true, max_rows: Some(10_000), ..Default::default() },
            ),
            timeout_duration,
        )
        .await
}

#[cfg(feature = "mq-admin")]
fn message_queue_topic_tables(topics: Vec<crate::mq::TopicInfo>) -> Vec<db::TableInfo> {
    topics
        .into_iter()
        .map(|topic| db::TableInfo {
            name: topic.name,
            table_type: "TOPIC".to_string(),
            valid: None,
            comment: None,
            parent_schema: topic.namespace,
            parent_name: None,
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn list_tables_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    client_session_id: Option<&str>,
    page_table_roots: bool,
    parent_table: Option<&str>,
) -> Result<Vec<db::TableInfo>, String> {
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let db_config = connection_config(state, connection_id).await;

    #[cfg(feature = "mq-admin")]
    if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::MessageQueue) {
        let topics = crate::mq::service::mq_list_topics_core(
            state,
            connection_id,
            crate::mq::NamespaceRef { tenant: database.to_string(), namespace: schema.to_string() },
            crate::mq::ListTopicsOpts::default(),
        )
        .await?;
        return Ok(filter_table_infos(
            message_queue_topic_tables(topics),
            filter,
            limit,
            offset,
            object_types,
            table_name_filter,
        ));
    }

    {
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { driver_id, config, session }) = pool_handle.as_ref() {
            let driver_id = driver_id.clone();
            let config = config.clone();
            let session = session.clone();
            let force_local_table_name_filter = table_name_filter.is_some_and(|filter| !filter.is_empty());
            if uses_presto_like_information_schema_tables(&config.db_type) {
                return external_driver_presto_like_tables(
                    session,
                    config.as_ref(),
                    database,
                    schema,
                    filter,
                    if force_local_table_name_filter { None } else { limit },
                    if force_local_table_name_filter { None } else { offset },
                )
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
            }
            let mut params =
                serde_json::json!({ "connection": config.as_ref(), "database": database, "schema": schema });
            if let Some(filter) = filter.map(str::trim).filter(|value| !value.is_empty()) {
                params["filter"] = serde_json::json!(filter);
            }
            if let Some(object_types) = object_types {
                params["object_types"] = serde_json::json!(object_types);
            }
            // Include/exclude name patterns are evaluated in core, so the plugin
            // must return the full candidate list before core applies pagination.
            if !force_local_table_name_filter {
                if let Some(limit) = limit {
                    params["limit"] = serde_json::json!(limit);
                }
                if let Some(offset) = offset {
                    params["offset"] = serde_json::json!(offset);
                }
            }
            return session
                .invoke_with_timeout::<Vec<db::TableInfo>>(
                    "listTables",
                    params,
                    agent_metadata_timeout(Some(config.as_ref())),
                )
                .await
                .map(|tables| {
                    let final_offset = if !force_local_table_name_filter
                        && external_driver_paging_likely_applied(&driver_id, limit, tables.len())
                    {
                        Some(0)
                    } else {
                        offset
                    };
                    filter_table_infos(tables, filter, limit, final_offset, object_types, table_name_filter)
                });
        }
        #[cfg(feature = "duckdb-sidecar")]
        if let Some(client) = extract_pool!(pool_handle.as_ref(), DuckDbWorker) {
            let database = database.to_string();
            let schema = schema.to_string();
            return client
                .list_tables(database, schema)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), ClickHouse) {
            if requests_table_objects_only(object_types) && table_name_filter.is_none_or(TableNameFilter::is_empty) {
                return db::clickhouse_driver::list_table_objects_filtered(
                    &client,
                    clickhouse_metadata_database(database, schema),
                    filter,
                    limit,
                    offset,
                )
                .await
                .map(|tables| filter_table_infos(tables, None, None, None, object_types, None));
            }
            return db::clickhouse_driver::list_tables(&client, clickhouse_metadata_database(database, schema))
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb) {
            return db::influxdb_driver::list_tables(&client, database)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb3) {
            return db::influxdb3_driver::list_tables(&client, database)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), VictoriaMetrics) {
            return db::victoriametrics_driver::list_tables(&client)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
        }
        if let Some(linked) = crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema) {
            if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
                let mut client = lock_sqlserver_metadata_client(&client).await?;
                return db::sqlserver::list_linked_server_tables(
                    &mut client,
                    &linked.server,
                    &linked.catalog,
                    &linked.schema,
                    filter,
                    None,
                    None,
                )
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
            }
        }
        if requests_table_objects_only(object_types) && table_name_filter.is_none_or(TableNameFilter::is_empty) {
            if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
                let mut client = lock_sqlserver_metadata_client(&client).await?;
                return db::sqlserver::list_table_objects(&mut client, schema, filter, limit, offset).await;
            }
        }
        if object_types.is_some() || table_name_filter.is_some_and(|filter| !filter.is_empty()) {
            if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
                let mut client = lock_sqlserver_metadata_client(&client).await?;
                return db::sqlserver::list_tables(&mut client, schema, filter, None, None)
                    .await
                    .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
            }
        }
        try_sqlserver!(pool_handle, list_tables, schema, filter, limit, offset);
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let use_mongodb_collection_listing = uses_mongodb_agent_collection_listing(db_config.as_ref());
            let is_oracle = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle);
            let is_oceanbase = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle);
            let is_tdengine = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Tdengine);
            let use_agent_table_paging = db_config.as_ref().is_some_and(supports_agent_table_paging);
            let filter_locally_after_oracle_comments =
                is_oracle && filter.is_some_and(|filter| !filter.trim().is_empty());
            let filter_locally_after_tdengine_comments =
                is_tdengine && filter.is_some_and(|filter| !filter.trim().is_empty());
            let filter_locally_after_comments =
                filter_locally_after_oracle_comments || filter_locally_after_tdengine_comments;
            let timeout_duration = agent_metadata_timeout(db_config.as_ref());
            let fallback_config = db_config.clone();
            let mut client = client.lock().await;
            if use_mongodb_collection_listing {
                let collection_names = client.mongo_list_collections::<Vec<String>>(database).await?;
                return Ok(filter_mongodb_agent_collections(
                    collection_names,
                    filter,
                    limit,
                    offset,
                    object_types,
                    table_name_filter,
                ));
            }
            let agent_filter = if filter_locally_after_comments { None } else { filter };
            let force_local_table_name_filter = table_name_filter.is_some_and(|filter| !filter.is_empty());
            let agent_limit = if filter_locally_after_comments || force_local_table_name_filter {
                None
            } else if use_agent_table_paging {
                limit
            } else {
                None
            };
            let agent_offset = if filter_locally_after_comments || force_local_table_name_filter {
                None
            } else if use_agent_table_paging {
                offset
            } else {
                None
            };
            // Only the TDengine agent understands the hierarchy scope; do not leak
            // the extra fields to agents that never defined them.
            let agent_scope = if is_tdengine {
                db::agent_driver::AgentTableScope { page_table_roots, parent_name: parent_table }
            } else {
                db::agent_driver::AgentTableScope::default()
            };
            match client
                .list_tables_scoped::<Vec<db::TableInfo>>(
                    database,
                    schema,
                    agent_filter,
                    agent_limit,
                    agent_offset,
                    object_types,
                    agent_scope,
                    timeout_duration,
                )
                .await
            {
                Ok(mut tables) if !tables.is_empty() => {
                    if is_oracle {
                        load_oracle_table_comments_for_tables(
                            &mut client,
                            database,
                            schema,
                            &mut tables,
                            timeout_duration,
                        )
                        .await?;
                    }
                    if filter_locally_after_tdengine_comments {
                        if let Err(error) = load_tdengine_table_comments_for_filter(
                            &mut client,
                            database,
                            schema,
                            filter.expect("TDengine comment filtering requires a non-empty filter"),
                            &mut tables,
                        )
                        .await
                        {
                            // TDengine 2.x can lack the information_schema views. SHOW
                            // metadata remains usable, so preserve name filtering when
                            // the optional comment lookup is unavailable or times out.
                            log::warn!(
                                "[schema][tdengine:list_tables:comment-search-failed] connection_id={} database={} schema={} error={}",
                                connection_id,
                                database,
                                schema,
                                error
                            );
                        }
                    }
                    let final_offset = if filter_locally_after_comments || force_local_table_name_filter {
                        offset
                    } else if is_oceanbase || agent_paging_likely_applied(use_agent_table_paging, limit, tables.len()) {
                        Some(0)
                    } else {
                        offset
                    };
                    let tables =
                        filter_table_infos(tables, filter, limit, final_offset, object_types, table_name_filter);
                    return Ok(tables);
                }
                Ok(tables) => {
                    if let Some(config) = fallback_config.as_ref() {
                        match native_postgres_metadata_pool(state, connection_id, database, config).await {
                            Ok(Some(pool)) => {
                                return if object_types.is_some() {
                                    db::postgres::list_tables_filtered(&pool, schema, filter, None, None).await.map(
                                        |tables| {
                                            filter_table_infos(
                                                tables,
                                                filter,
                                                limit,
                                                offset,
                                                object_types,
                                                table_name_filter,
                                            )
                                        },
                                    )
                                } else {
                                    db::postgres::list_tables_filtered(&pool, schema, filter, limit, offset).await
                                };
                            }
                            Ok(None) => {
                                return Ok(filter_table_infos(
                                    tables,
                                    filter,
                                    limit,
                                    offset,
                                    object_types,
                                    table_name_filter,
                                ))
                            }
                            Err(error) => {
                                log::warn!(
                                    "[schema][agent:list_tables:fallback-failed] connection_id={} database={} schema={} error={}",
                                    connection_id,
                                    database,
                                    schema,
                                    error
                                );
                            }
                        }
                    }
                    return Ok(filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter));
                }
                Err(agent_error) => {
                    if let Some(config) = fallback_config.as_ref() {
                        if let Some(pool) =
                            native_postgres_metadata_pool(state, connection_id, database, config).await?
                        {
                            let result = if object_types.is_some() {
                                db::postgres::list_tables_filtered(&pool, schema, filter, None, None).await.map(
                                    |tables| {
                                        filter_table_infos(
                                            tables,
                                            filter,
                                            limit,
                                            offset,
                                            object_types,
                                            table_name_filter,
                                        )
                                    },
                                )
                            } else {
                                db::postgres::list_tables_filtered(&pool, schema, filter, limit, offset).await
                            };
                            return result.map_err(|fallback_error| {
                                crate::db::agent_driver::append_legacy_error_context(
                                    &agent_error,
                                    &format!("Native PostgreSQL metadata fallback failed: {fallback_error}"),
                                )
                            });
                        }
                    }
                    return Err(agent_error);
                }
            }
        }
    }

    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

    match &pool {
        PoolKind::Mysql(p, _) if db_config.as_ref().is_some_and(db::starrocks::is_config) => {
            db::starrocks::list_tables(p, database)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
        }
        PoolKind::Mysql(p, _) if db_config.as_ref().is_some_and(db::mysql_compatible::uses_show_metadata) => {
            db::mysql::list_tables_show(p, database)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
        }
        PoolKind::Mysql(p, _)
            if db_config.as_ref().is_some_and(db::dolt::system_tables_visible)
                && db::dolt::requests_system_tables(
                    table_name_filter.map(|filter| filter.include_patterns.as_slice()),
                ) =>
        {
            db::dolt::list_system_tables(p, mysql_table_metadata_catalog(database, schema), filter)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
        }
        PoolKind::Mysql(p, _) if db_config.as_ref().is_some_and(db::oceanbase_mysql::is_config) => {
            db::oceanbase_mysql::list_tables(p, mysql_table_metadata_catalog(database, schema))
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
        }
        PoolKind::Mysql(p, mode) => {
            if *mode == MysqlMode::OceanBaseOracle {
                let tables = db::ob_oracle::list_tables(p, schema).await?;
                Ok(filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
            } else if mysql_table_list_source_for_config(db_config.as_ref()) == MysqlTableListSource::ShowFullTables {
                db::mysql::list_logical_tables_show(p, mysql_table_metadata_catalog(database, schema))
                    .await
                    .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
            } else {
                let catalog = mysql_table_metadata_catalog(database, schema);
                read_mysql_browser(state, connection_id, catalog, &pool_key, p, |pool| async move {
                    db::mysql::list_tables_filtered(
                        &pool,
                        catalog,
                        filter,
                        limit,
                        offset,
                        object_types,
                        table_name_filter,
                    )
                    .await
                })
                .await
                .map(|tables| filter_table_infos(tables, None, None, None, object_types, None))
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
            db::questdb::list_tables(p, schema)
                .await
                .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_cloudberry_config) => {
            if object_types.is_some() || table_name_filter.is_some_and(|filter| !filter.is_empty()) {
                db::cloudberry::list_tables_filtered(p, schema, filter, None, None)
                    .await
                    .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
            } else if page_table_roots {
                db::cloudberry::list_table_roots_page_filtered(p, schema, filter, limit, offset).await
            } else {
                db::cloudberry::list_tables_filtered(p, schema, filter, limit, offset).await
            }
        }
        PoolKind::Postgres(p) => {
            if let Some(gp_caps) = state.greenplum_capabilities_for_pool(&pool_key, p, db_config.as_ref()).await {
                if requests_table_objects_only(object_types) && table_name_filter.is_none_or(TableNameFilter::is_empty)
                {
                    if page_table_roots {
                        db::greenplum::list_table_roots_page_filtered(p, &gp_caps, schema, filter, limit, offset, true)
                            .await
                    } else {
                        db::greenplum::list_tables_filtered(p, &gp_caps, schema, filter, limit, offset, true).await
                    }
                } else if object_types.is_some() || table_name_filter.is_some_and(|filter| !filter.is_empty()) {
                    db::greenplum::list_tables_filtered(p, &gp_caps, schema, filter, None, None, false).await.map(
                        |tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter),
                    )
                } else if page_table_roots {
                    db::greenplum::list_table_roots_page_filtered(p, &gp_caps, schema, filter, limit, offset, false)
                        .await
                } else {
                    db::greenplum::list_tables_filtered(p, &gp_caps, schema, filter, limit, offset, false).await
                }
            } else if requests_table_objects_only(object_types)
                && table_name_filter.is_none_or(TableNameFilter::is_empty)
            {
                if page_table_roots {
                    db::postgres::list_table_roots_page_filtered(p, schema, filter, limit, offset, true).await
                } else {
                    db::postgres::list_table_objects_filtered(p, schema, filter, limit, offset).await
                }
            } else if object_types.is_some() || table_name_filter.is_some_and(|filter| !filter.is_empty()) {
                db::postgres::list_tables_filtered(p, schema, filter, None, None)
                    .await
                    .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter))
            } else if page_table_roots {
                db::postgres::list_table_roots_page_filtered(p, schema, filter, limit, offset, false).await
            } else {
                db::postgres::list_tables_filtered(p, schema, filter, limit, offset).await
            }
        }
        PoolKind::Sqlite(p) => db::sqlite::list_tables(p, schema)
            .await
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Rqlite(client) => db::rqlite_driver::list_tables(client, schema)
            .await
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Turso(client) => db::turso_driver::list_tables(client, schema)
            .await
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::MongoDb(client) => db::mongo_driver::list_collections(client, database)
            .await
            .map(|names| collection_names_to_tables(names, "COLLECTION"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Elasticsearch(client) => db::elasticsearch_driver::list_indices(client)
            .await
            .map(|names| collection_names_to_tables(names, "INDEX"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Easysearch(client) => db::easysearch_driver::list_indices(client)
            .await
            .map(|names| collection_names_to_tables(names, "INDEX"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Meilisearch(client) => db::meilisearch_driver::list_indexes(client)
            .await
            .map(|names| collection_names_to_tables(names, "INDEX"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::Salesforce(client) => db::salesforce_driver::SfClient::list_tables(client)
            .await
            .map(|names| collection_names_to_tables(names, "SOBJECT"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::HBase(client) => db::hbase_driver::list_tables(client, database)
            .await
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::VectorDb(client) => db::vector_driver::list_collections(client)
            .await
            .map(|infos| collection_names_to_tables(infos.into_iter().map(|i| i.name).collect(), "COLLECTION"))
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::list_tables(client, schema)
            .await
            .map(|tables| filter_table_infos(tables, filter, limit, offset, object_types, table_name_filter)),
        _ => Ok(vec![]),
    }
}

fn collection_names_to_tables(names: Vec<String>, table_type: &str) -> Vec<db::TableInfo> {
    names
        .into_iter()
        .map(|name| db::TableInfo {
            name,
            table_type: table_type.to_string(),
            valid: None,
            comment: None,
            parent_schema: None,
            parent_name: None,
        })
        .collect()
}

fn filter_mongodb_agent_collections(
    names: Vec<String>,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Vec<db::TableInfo> {
    filter_table_infos(
        collection_names_to_tables(names, "COLLECTION"),
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
    )
}

fn filter_table_infos(
    tables: Vec<db::TableInfo>,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Vec<db::TableInfo> {
    let filter = filter.unwrap_or("");
    let limit = limit.unwrap_or(usize::MAX);
    let offset = offset.unwrap_or(0);
    tables
        .into_iter()
        .filter(|table| metadata_name_or_comment_matches(&table.name, table.comment.as_deref(), filter))
        .filter(|table| table_name_filter_matches(&table.name, table_name_filter))
        .filter(|table| table_info_matches_object_types(table, object_types))
        .skip(offset)
        .take(limit)
        .collect()
}

fn filter_object_infos(
    objects: Vec<db::ObjectInfo>,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Vec<db::ObjectInfo> {
    let filter = filter.unwrap_or("");
    let limit = limit.unwrap_or(usize::MAX);
    let offset = offset.unwrap_or(0);
    objects
        .into_iter()
        .filter(|object| metadata_name_or_comment_matches(&object.name, object.comment.as_deref(), filter))
        .filter(|object| table_name_filter_matches(&object.name, table_name_filter))
        .filter(|object| object_info_matches_object_types(object, object_types))
        .skip(offset)
        .take(limit)
        .collect()
}

fn metadata_name_or_comment_matches(name: &str, comment: Option<&str>, filter: &str) -> bool {
    if filter.trim().is_empty() {
        return true;
    }
    crate::sql::contains_or_fuzzy_match(name, filter)
        || comment.is_some_and(|comment| crate::sql::contains_or_fuzzy_match(comment, filter))
}

fn object_info_matches_object_types(object: &db::ObjectInfo, object_types: Option<&[String]>) -> bool {
    let Some(object_types) = object_types else {
        return true;
    };
    if object_types.is_empty() {
        return true;
    }
    let object_type = normalize_object_info_object_type(&object.object_type);
    object_types.iter().any(|expected| normalize_object_info_object_type(expected) == object_type)
}

fn normalize_object_info_object_type(value: &str) -> String {
    let upper = value.to_ascii_uppercase().replace(' ', "_");
    if upper.contains("MATERIALIZED") && upper.contains("VIEW") {
        return "MATERIALIZED_VIEW".to_string();
    }
    if upper == "BASE_TABLE" || upper.contains("TABLE") {
        return "TABLE".to_string();
    }
    if upper.contains("VIEW") {
        return "VIEW".to_string();
    }
    upper
}

fn table_info_matches_object_types(table: &db::TableInfo, object_types: Option<&[String]>) -> bool {
    let Some(object_types) = object_types else {
        return true;
    };
    if object_types.is_empty() {
        return true;
    }
    let table_type = normalize_table_info_object_type(&table.table_type);
    object_types.iter().any(|object_type| normalize_table_info_object_type(object_type) == table_type)
}

fn normalize_table_info_object_type(value: &str) -> String {
    let upper = value.to_ascii_uppercase().replace(' ', "_");
    if upper.contains("MATERIALIZED") && upper.contains("VIEW") {
        return "MATERIALIZED_VIEW".to_string();
    }
    if upper.contains("VIEW") {
        return "VIEW".to_string();
    }
    if upper.contains("COLLECTION") {
        return "COLLECTION".to_string();
    }
    if upper.contains("INDEX") {
        return "INDEX".to_string();
    }
    "TABLE".to_string()
}

fn requests_table_objects_only(object_types: Option<&[String]>) -> bool {
    object_types.is_some_and(|types| types.len() == 1 && normalize_table_info_object_type(&types[0]) == "TABLE")
}

fn uses_presto_like_information_schema_tables(db_type: &DatabaseType) -> bool {
    matches!(db_type, DatabaseType::PrestoSql | DatabaseType::Trino)
}

fn uses_mongodb_agent_collection_listing(config: Option<&ConnectionConfig>) -> bool {
    config.is_some_and(|config| config.db_type == DatabaseType::MongoDb)
}

async fn external_driver_presto_like_tables(
    session: Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<db::TableInfo>, String> {
    let query_limit = limit.map(|limit| limit.saturating_add(offset.unwrap_or(0)).max(1)).unwrap_or(100000);
    let result: db::QueryResult = session
        .invoke_with_timeout(
            "executeQuery",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "sql": presto_like_information_schema_tables_sql(database, schema, filter, Some(query_limit)),
                "maxRows": query_limit,
                "fetchSize": 1000,
                "timeoutSecs": 60
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await?;
    Ok(presto_like_tables_from_query_result(&result))
}

async fn external_driver_presto_like_objects(
    session: Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    object_types: Option<&[String]>,
) -> Result<Vec<db::ObjectInfo>, String> {
    let tables = external_driver_presto_like_tables(session, config, database, schema, filter, None, None)
        .await
        .map(|tables| filter_table_infos(tables, filter, None, None, object_types, None))?;
    Ok(tables
        .into_iter()
        .map(|table| db::ObjectInfo {
            name: table.name,
            object_type: table.table_type,
            schema: Some(schema.to_string()),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            comment: table.comment,
            created_at: None,
            updated_at: None,
            parent_schema: table.parent_schema,
            parent_name: table.parent_name,
            trigger: None,
            xugu_type_members_expandable: None,
        })
        .collect())
}

async fn external_driver_presto_like_columns(
    session: Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    let result: db::QueryResult = session
        .invoke(
            "executeQuery",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "sql": presto_like_information_schema_columns_sql(database, schema, table),
                "maxRows": 10000,
                "fetchSize": 1000,
                "timeoutSecs": 60
            }),
        )
        .await?;
    Ok(presto_like_columns_from_query_result(&result))
}

fn presto_like_information_schema_tables_sql(
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
) -> String {
    let source = if database.trim().is_empty() {
        "information_schema.tables".to_string()
    } else {
        format!("{}.information_schema.tables", quote_presto_like_identifier(database))
    };
    let mut sql = format!(
        "SELECT table_name, CASE table_type WHEN 'BASE TABLE' THEN 'TABLE' ELSE table_type END AS table_type \
         FROM {source} \
         WHERE table_schema = {} AND table_type IN ('BASE TABLE', 'VIEW')",
        sql_string_literal(schema)
    );
    if let Some(filter) = filter.map(str::trim).filter(|value| !value.is_empty()) {
        sql.push_str(" AND lower(table_name) LIKE ");
        sql.push_str(&sql_string_literal(&format!("{}%", escape_presto_like_pattern(&filter.to_lowercase()))));
        sql.push_str(" ESCAPE '\\'");
    }
    sql.push_str(" ORDER BY table_type, table_name");
    if let Some(limit) = limit {
        sql.push_str(&format!(" LIMIT {}", limit.max(1)));
    }
    sql
}

fn presto_like_information_schema_columns_sql(database: &str, schema: &str, table: &str) -> String {
    let source = if database.trim().is_empty() {
        "information_schema.columns".to_string()
    } else {
        format!("{}.information_schema.columns", quote_presto_like_identifier(database))
    };
    format!(
        "SELECT column_name, data_type, is_nullable, column_default, comment \
         FROM {source} \
         WHERE table_schema = {} AND table_name = {} \
         ORDER BY ordinal_position",
        sql_string_literal(schema),
        sql_string_literal(table)
    )
}

fn presto_like_tables_from_query_result(result: &db::QueryResult) -> Vec<db::TableInfo> {
    result
        .rows
        .iter()
        .filter_map(|row| {
            let name = query_result_cell_string(row, 0)?;
            if name.trim().is_empty() {
                return None;
            }
            Some(db::TableInfo {
                name,
                table_type: normalize_information_schema_table_type(
                    query_result_cell_string(row, 1).as_deref().unwrap_or("TABLE"),
                ),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            })
        })
        .collect()
}

fn presto_like_columns_from_query_result(result: &db::QueryResult) -> Vec<db::ColumnInfo> {
    result
        .rows
        .iter()
        .filter_map(|row| {
            let name = query_result_cell_string(row, 0)?;
            if name.trim().is_empty() {
                return None;
            }
            let data_type = query_result_cell_string(row, 1).unwrap_or_default();
            Some(db::ColumnInfo {
                name,
                // Presto/Trino do not expose precision/length columns in information_schema.columns.
                data_type: data_type.clone(),
                is_nullable: query_result_cell_string(row, 2)
                    .map(|value| value.eq_ignore_ascii_case("YES"))
                    .unwrap_or(true),
                column_default: query_result_cell_string(row, 3),
                is_primary_key: false,
                extra: None,
                comment: query_result_cell_string(row, 4),
                numeric_precision: presto_like_numeric_precision(&data_type),
                numeric_scale: presto_like_numeric_scale(&data_type),
                character_maximum_length: presto_like_character_maximum_length(&data_type),
                enum_values: None,
                ..Default::default()
            })
        })
        .collect()
}

fn query_result_cell_string(row: &[serde_json::Value], index: usize) -> Option<String> {
    let value = row.get(index)?;
    if value.is_null() {
        return None;
    }
    value.as_str().map(ToString::to_string).or_else(|| Some(value.to_string()))
}

fn presto_like_numeric_precision(data_type: &str) -> Option<i32> {
    presto_like_type_argument(data_type, &["decimal", "numeric"], 0)
}

fn presto_like_numeric_scale(data_type: &str) -> Option<i32> {
    presto_like_type_argument(data_type, &["decimal", "numeric"], 1)
}

fn presto_like_character_maximum_length(data_type: &str) -> Option<i32> {
    presto_like_type_argument(data_type, &["char", "varchar"], 0)
}

fn presto_like_type_argument(data_type: &str, type_names: &[&str], index: usize) -> Option<i32> {
    let value = data_type.trim();
    let open = value.find('(')?;
    let close = value[open + 1..].find(')')? + open + 1;
    let name = value[..open].trim().to_ascii_lowercase();
    if !type_names.iter().any(|type_name| *type_name == name) {
        return None;
    }
    value[open + 1..close].split(',').nth(index)?.trim().parse::<i32>().ok()
}

fn normalize_information_schema_table_type(table_type: &str) -> String {
    match table_type.trim().to_ascii_uppercase().replace(' ', "_").as_str() {
        "BASE_TABLE" => "TABLE".to_string(),
        "VIEW" => "VIEW".to_string(),
        "MATERIALIZED_VIEW" => "MATERIALIZED_VIEW".to_string(),
        _ => table_type.to_string(),
    }
}

fn mysql_table_metadata_catalog<'a>(database: &'a str, schema: &'a str) -> &'a str {
    if schema.trim().is_empty() {
        database
    } else {
        schema
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MysqlTableListSource {
    InformationSchema,
    ShowFullTables,
}

fn is_shardingsphere_proxy_version(version: &str) -> bool {
    const MARKER: &[u8] = b"shardingsphere-proxy";
    version.as_bytes().windows(MARKER.len()).any(|window| window.eq_ignore_ascii_case(MARKER))
}

pub(in crate::schema) fn is_mycat_version(version: &str) -> bool {
    const MARKER: &[u8] = b"mycat";
    version.as_bytes().windows(MARKER.len()).any(|window| window.eq_ignore_ascii_case(MARKER))
}

pub(in crate::schema) fn is_mycat_config(config: &ConnectionConfig) -> bool {
    config.database_info.as_ref().and_then(|info| info.product_version.as_deref()).is_some_and(is_mycat_version)
        || config.database_info.as_ref().and_then(|info| info.server_comment.as_deref()).is_some_and(is_mycat_version)
}

fn is_shardingsphere_proxy_config(config: &ConnectionConfig) -> bool {
    config
        .database_info
        .as_ref()
        .and_then(|info| info.product_version.as_deref())
        .is_some_and(is_shardingsphere_proxy_version)
}

/// MySQL 8+ resolves `TABLE_COMMENT` from the data dictionary, so the browser's
/// lightweight table list can select it without the per-table open that 5.x-era
/// servers pay for `.frm` metadata (the #14139 budget). MariaDB and proxy forks
/// keep that cost, and unknown versions fail closed to the lazy comment.
pub(in crate::schema) fn mysql_lightweight_comment_supported(version: Option<&str>) -> bool {
    let Some(version) = version else { return false };
    let lowered = version.to_ascii_lowercase();
    if lowered.contains("mariadb") || is_mycat_version(version) || is_shardingsphere_proxy_version(version) {
        return false;
    }
    version.split('.').next().and_then(|major| major.trim().parse::<u64>().ok()).is_some_and(|major| major >= 8)
}

fn mysql_lightweight_comment_for_config(config: Option<&ConnectionConfig>) -> bool {
    mysql_lightweight_comment_supported(
        config.and_then(|config| config.database_info.as_ref()).and_then(|info| info.product_version.as_deref()),
    )
}

fn mysql_table_list_source_for_config(config: Option<&ConnectionConfig>) -> MysqlTableListSource {
    if config.is_some_and(db::tdsql_mysql::is_config)
        || config.is_some_and(is_mycat_config)
        || config.is_some_and(is_shardingsphere_proxy_config)
    {
        MysqlTableListSource::ShowFullTables
    } else {
        MysqlTableListSource::InformationSchema
    }
}

fn quote_presto_like_identifier(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn sql_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn escape_presto_like_pattern(value: &str) -> String {
    value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

#[cfg(test)]
mod tests {
    use super::agent_postgres_extension_fallback_config;
    use super::db;
    use super::{
        clickhouse_metadata_database, dameng_object_statistics_query_plan, deduplicate_column_infos,
        ephemeral_agent_metadata_session_id, external_driver_statistics_dialect, external_driver_statistics_query_plan,
        external_driver_uses_generic_ddl, external_driver_uses_mysql_ddl, filter_mongodb_agent_collections,
        filter_mysql_system_databases_for_config, filter_object_infos, filter_table_infos, filter_visible_schema_names,
        finalize_object_source, gaussdb_m_indexes_sql, gaussdb_m_view_object_source_sql, gbase8a_object_statistics_sql,
        is_agent_postgres_metadata_fallback_config, is_mysql_external_driver_config, is_oracle_external_driver_config,
        is_retryable_metadata_error, is_sqlserver_external_driver_config, metadata_error_action,
        metadata_name_or_comment_matches, mysql_auto_increment_from_query_result, mysql_auto_increment_metadata_sql,
        mysql_browser_interactive_budget, mysql_database_list_timeout, mysql_external_driver_ddl_from_query_result,
        mysql_external_driver_ddl_sql, mysql_object_source_ddl_column_index, mysql_object_source_sql,
        mysql_show_create_trigger_is_unsupported, mysql_table_list_source_for_config, mysql_table_metadata_catalog,
        mysql_trigger_source_ddl_from_cells, mysql_trigger_source_sql, normalize_information_schema_table_type,
        oracle_columns_from_query_result, oracle_columns_sql, oracle_columns_sql_for_resolved_owner,
        oracle_completion_synonyms_sql, oracle_current_schema_from_query_result, oracle_database_link_name,
        oracle_database_link_user_sql, oracle_identifier_from_query_result, oracle_object_statistics_dba_segments_sql,
        oracle_object_statistics_from_query_result, oracle_object_statistics_rows_only_sql,
        oracle_object_statistics_user_segments_sql, oracle_object_type_from_query_result, oracle_object_type_sql,
        oracle_synonym_target_from_query_result, oracle_synonym_target_sql, oracle_table_comment_sql,
        oracle_table_comments_sql, presto_like_columns_from_query_result, presto_like_information_schema_columns_sql,
        presto_like_information_schema_tables_sql, presto_like_tables_from_query_result,
        reference_key_columns_from_indexes, reference_keys_from_indexes, replace_metadata_runtime,
        should_append_oracle_style_comment_ddl, should_query_oracle_columns_via_sql_first,
        single_table_comment_from_query_result, split_oracle_database_link, table_comments_from_query_result,
        table_name_filter_matches, tdengine_table_comment_like_pattern, tdengine_table_comment_sql,
        tdengine_table_comments_sql, uses_mongodb_agent_collection_listing, visible_schema_filter,
        ExternalDriverStatisticsDialect, MetadataErrorAction, MysqlTableListSource, OracleObjectRef,
        OracleSynonymResolver, ReferenceKeyInfo, TableNameFilter, ORACLE_CURRENT_SCHEMA_SQL, ORACLE_SYNONYM_MAX_DEPTH,
        TABLE_COMMENT_UNSUPPORTED_ERROR, TDENGINE_COMMENT_SEARCH_TIMEOUT, TDENGINE_LIKE_PATTERN_MAX_BYTES,
    };
    use super::{list_databases_core, list_tables_core};
    use super::{
        object_types_include_custom_types, object_types_include_relations, object_types_include_routines,
        object_types_include_sequences, object_types_only_custom_types, supports_custom_type_details,
        supports_pg_custom_type_objects, with_agent_pg_sequence_objects,
    };

    use crate::connection::{AppState, PoolKind};
    use crate::models::connection::{ConnectionConfig, DatabaseConnectionInfo, DatabaseType};
    #[cfg(unix)]
    use crate::plugins::{
        InstalledPlugin, PluginDriverManifest, PluginDriverSession, PluginManifest, PluginRuntimeEnv,
    };
    use std::collections::HashMap;
    use std::time::Duration;

    #[test]
    fn reference_keys_require_effective_unfiltered_plain_unique_columns() {
        let index = |name: &str, columns: &[&str], is_unique: bool, is_primary: bool| db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: name.to_string(),
            columns: columns.iter().map(|column| (*column).to_string()).collect(),
            is_unique,
            is_primary,
            filter: None,
            index_type: None,
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        };
        let mut filtered = index("uq_active_code", &["active_code"], true, false);
        filtered.filter = Some("active = true".to_string());
        let mut expression = index("uq_lower_email", &["lower(email)"], true, false);
        expression.key_is_expression = vec![true];
        let mut composite_expression = index("uq_tenant_lower_code", &["tenant_id", "lower(code)"], true, false);
        composite_expression.key_is_expression = vec![false, true];
        let indexes = vec![
            index("clickhouse_primary", &["event_id"], false, true),
            index("uq_code", &["code"], true, false),
            index("uq_Code", &["Code"], true, false),
            index("uq_tenant_code", &["tenant_id", "code"], true, false),
            index("uq_tenant_code_duplicate", &["tenant_id", "code"], true, false),
            index("uq_empty", &[""], true, false),
            index("uq_repeated", &["tenant_id", "tenant_id"], true, false),
            filtered,
            expression,
            composite_expression,
        ];

        assert_eq!(
            reference_keys_from_indexes(&indexes),
            vec![
                ReferenceKeyInfo { columns: vec!["code".to_string()] },
                ReferenceKeyInfo { columns: vec!["Code".to_string()] },
                ReferenceKeyInfo { columns: vec!["tenant_id".to_string(), "code".to_string()] },
            ]
        );
        assert_eq!(reference_key_columns_from_indexes(&indexes), vec!["code", "Code"]);
    }

    fn oracle_current_schema_result(columns: &[&str], rows: Vec<Vec<serde_json::Value>>) -> db::QueryResult {
        db::QueryResult {
            columns: columns.iter().map(|column| (*column).to_string()).collect(),
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: Vec::new(),
            rows,
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    }

    async fn spawn_turso_table_server() -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut saw_table_query = false;
            while !saw_table_query {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 4096];
                let header_end = loop {
                    if let Some(index) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        break index + 4;
                    }
                    let read = socket.read(&mut chunk).await.unwrap();
                    assert!(read > 0, "request ended before headers were complete");
                    request.extend_from_slice(&chunk[..read]);
                };
                let headers = String::from_utf8(request[..header_end].to_vec()).unwrap();
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                while request.len() < header_end + content_length {
                    let read = socket.read(&mut chunk).await.unwrap();
                    assert!(read > 0, "request ended before body was complete");
                    request.extend_from_slice(&chunk[..read]);
                }

                assert!(headers.starts_with("POST /v2/pipeline HTTP/1.1"));
                assert!(headers.to_ascii_lowercase().contains("authorization: bearer test-token"));
                let request_body: serde_json::Value =
                    serde_json::from_slice(&request[header_end..header_end + content_length]).unwrap();
                let sql = request_body["requests"][0]["stmt"]["sql"].as_str().unwrap();
                let is_table_query = sql.contains("sqlite_master");
                saw_table_query |= is_table_query;

                let body = if is_table_query {
                    r#"{"results":[{"type":"ok","response":{"type":"execute","result":{"cols":[{"name":"name","decltype":"TEXT"},{"name":"type","decltype":"TEXT"}],"rows":[[{"type":"text","value":"dbx_test_records"},{"type":"text","value":"table"}]],"rows_read":1,"rows_written":0}}}]}"#
                } else {
                    r#"{"results":[{"type":"ok","response":{"type":"execute","result":{"cols":[{"name":"1","decltype":"INTEGER"}],"rows":[[{"type":"integer","value":"1"}]],"rows_read":1,"rows_written":0}}}]}"#
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        (format!("http://{address}"), server)
    }

    async fn turso_test_state(base_url: &str) -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dbx-turso-schema-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Turso);
        config.database = Some("main".to_string());
        config.host = base_url.to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        let client = db::turso_driver::TursoClient::new(base_url, "test-token", false, Duration::from_secs(2)).unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert("test".to_string(), PoolKind::Turso(client));
            })
            .await;
        (state, dir)
    }

    fn test_column(name: &str, comment: Option<&str>, is_primary_key: bool) -> super::db::ColumnInfo {
        super::db::ColumnInfo {
            name: name.to_string(),
            data_type: "VARCHAR".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key,
            extra: None,
            comment: comment.map(|value| value.to_string()),
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        }
    }

    pub(super) fn test_connection_config(db_type: DatabaseType) -> ConnectionConfig {
        ConnectionConfig {
            oracle_oci_nls_lang: None,
            oracle_oci_tns_admin: None,
            docs_notes_path: None,
            id: "test".to_string(),
            name: "test".to_string(),
            note: String::new(),
            db_type,
            driver_profile: None,
            driver_label: None,
            url_params: None,
            agent_java_options: Vec::new(),
            host: "127.0.0.1".to_string(),
            port: 5432,
            username: "user".to_string(),
            password: "secret".to_string(),
            database: Some("demo".to_string()),
            default_schema: None,
            visible_databases: None,
            visible_database_patterns: None,
            visible_schemas: None,
            show_system_schemas: false,
            sidebar_auto_load_all_tables: false,
            show_database_links: None,
            show_native_jobs: None,
            show_user_admin: None,
            attached_databases: Vec::new(),
            init_script: None,
            color: None,
            transport_layers: Vec::new(),
            connect_timeout_secs: 5,
            query_timeout_secs: 30,
            write_timeout_secs: 0,
            idle_timeout_secs: 60,
            manual_transaction_timeout_secs: 300,
            mysql_connection_limit: 0,
            idle_disconnect_secs: 0,
            keepalive_interval_secs: 0,
            ssl: false,
            ca_cert_path: String::new(),
            client_cert_path: String::new(),
            client_key_path: String::new(),
            sysdba: false,
            oracle_connection_type: None,
            connection_string: None,
            redis_connection_mode: None,
            redis_sentinel_master: String::new(),
            redis_sentinel_nodes: String::new(),
            redis_sentinel_username: String::new(),
            redis_sentinel_password: String::new(),
            redis_sentinel_tls: false,
            redis_cluster_nodes: String::new(),
            redis_key_separator: crate::models::connection::default_redis_key_separator(),
            redis_scan_page_size: None,
            redis_database_aliases: Default::default(),
            redis_key_templates: Vec::new(),
            redis_key_filter: None,
            redis_key_grouping: None,
            etcd_endpoints: String::new(),
            gbase_server: String::new(),
            informix_server: String::new(),
            external_config: None,
            plugin_id: None,
            plugin_connection_provider: None,
            plugin_connection_type: None,
            connection_secrets: HashMap::new(),
            jdbc_driver_class: None,
            jdbc_driver_paths: Vec::new(),
            one_time: false,
            save_password: true,
            read_only: false,
            is_production: false,
            production_databases: vec![],
            production_badge_scope: None,
            watermark: None,
            database_info: None,
        }
    }

    #[test]
    fn mysql_database_list_timeout_uses_configured_and_effective_bounds() {
        let mut config = test_connection_config(DatabaseType::Mysql);

        config.connect_timeout_secs = 10;
        assert_eq!(mysql_database_list_timeout(Some(&config)), Duration::from_secs(10));

        config.connect_timeout_secs = 0;
        assert_eq!(
            mysql_database_list_timeout(Some(&config)),
            Duration::from_secs(crate::models::connection::default_connect_timeout_secs())
        );

        config.connect_timeout_secs = 500;
        assert_eq!(mysql_database_list_timeout(Some(&config)), Duration::from_secs(300));
        assert_eq!(mysql_database_list_timeout(None), db::connection_timeout());
    }

    #[tokio::test]
    async fn turso_schema_dispatch_lists_databases_and_tables() {
        let (base_url, server) = spawn_turso_table_server().await;
        let (state, dir) = turso_test_state(&base_url).await;

        let databases = list_databases_core(&state, "test").await.unwrap();
        assert_eq!(databases.into_iter().map(|database| database.name).collect::<Vec<_>>(), ["main"]);

        let tables = list_tables_core(&state, "test", "main", "main", None, None, None, None, None).await.unwrap();
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "dbx_test_records");
        assert_eq!(tables[0].table_type, "BASE TABLE");

        server.await.unwrap();
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn supports_pg_custom_type_objects_only_for_verified_family() {
        for db_type in [DatabaseType::Postgres, DatabaseType::OpenGauss, DatabaseType::Gaussdb] {
            assert!(supports_pg_custom_type_objects(&test_connection_config(db_type)), "{db_type:?}");
        }
        for db_type in [
            DatabaseType::Kingbase,
            DatabaseType::Vastbase,
            DatabaseType::Highgo,
            DatabaseType::Uxdb,
            DatabaseType::Kwdb,
            DatabaseType::Redshift,
        ] {
            assert!(!supports_pg_custom_type_objects(&test_connection_config(db_type)), "{db_type:?}");
        }
    }

    #[test]
    fn supports_custom_type_details_preserves_pg_and_adds_oracle_families() {
        for db_type in [
            DatabaseType::Postgres,
            DatabaseType::OpenGauss,
            DatabaseType::Gaussdb,
            DatabaseType::Kingbase,
            DatabaseType::Vastbase,
            DatabaseType::Oracle,
            DatabaseType::OceanbaseOracle,
            DatabaseType::Dameng,
        ] {
            assert!(supports_custom_type_details(&test_connection_config(db_type)), "{db_type:?}");
        }
        for db_type in [
            DatabaseType::Highgo,
            DatabaseType::Uxdb,
            DatabaseType::Kwdb,
            DatabaseType::Redshift,
            DatabaseType::Mysql,
            DatabaseType::Xugu,
        ] {
            assert!(!supports_custom_type_details(&test_connection_config(db_type)), "{db_type:?}");
        }
    }

    #[test]
    fn object_types_include_custom_types_only_when_unfiltered_or_type_requested() {
        assert!(object_types_include_custom_types(None));
        assert!(object_types_include_custom_types(Some(&["TYPE".to_string()])));
        assert!(object_types_include_custom_types(Some(&["type_body".to_string()])));
        assert!(object_types_include_custom_types(Some(&["table".to_string(), "type".to_string()])));
        assert!(!object_types_include_custom_types(Some(&["TABLE".to_string()])));
        assert!(!object_types_include_custom_types(Some(&["FUNCTION".to_string()])));
    }

    #[test]
    fn object_types_include_sequences_only_for_sequence_requests() {
        assert!(object_types_include_sequences(None));
        assert!(object_types_include_sequences(Some(&["SEQUENCE".to_string()])));
        assert!(object_types_include_sequences(Some(&["sequence".to_string()])));
        assert!(object_types_include_sequences(Some(&["TABLE".to_string(), "SEQUENCE".to_string()])));
        assert!(!object_types_include_sequences(Some(&["TABLE".to_string()])));
        assert!(!object_types_include_sequences(Some(&[])));
    }

    #[test]
    fn with_agent_pg_sequence_objects_merges_without_duplicating() {
        let objects = vec![test_object_info("dbx9016_serial", "TABLE"), test_object_info("dbx9016_seq", "SEQUENCE")];
        let sequences =
            vec![test_object_info("dbx9016_seq", "SEQUENCE"), test_object_info("dbx9016_serial_id_seq", "SEQUENCE")];

        let merged = with_agent_pg_sequence_objects(objects, &sequences);

        assert_eq!(
            merged.iter().map(|object| object.name.as_str()).collect::<Vec<_>>(),
            ["dbx9016_serial", "dbx9016_seq", "dbx9016_serial_id_seq"]
        );
        assert_eq!(merged[1].object_type, "SEQUENCE");
        assert_eq!(merged[2].object_type, "SEQUENCE");
    }

    #[test]
    fn object_types_select_independent_catalog_branches() {
        assert!(object_types_include_relations(None));
        assert!(object_types_include_routines(None));
        assert!(object_types_include_custom_types(None));

        assert!(object_types_include_relations(Some(&["TABLE".to_string()])));
        assert!(object_types_include_relations(Some(&["VIEW".to_string()])));
        assert!(object_types_include_relations(Some(&["SEQUENCE".to_string()])));
        assert!(!object_types_include_routines(Some(&["TABLE".to_string()])));
        assert!(!object_types_include_custom_types(Some(&["TABLE".to_string()])));

        assert!(object_types_include_routines(Some(&["PROCEDURE".to_string()])));
        assert!(object_types_include_routines(Some(&["FUNCTION".to_string()])));
        assert!(!object_types_include_relations(Some(&["FUNCTION".to_string()])));
        assert!(!object_types_include_custom_types(Some(&["FUNCTION".to_string()])));

        assert!(object_types_include_custom_types(Some(&["TYPE".to_string()])));
        assert!(!object_types_include_relations(Some(&["TYPE".to_string()])));
        assert!(!object_types_include_routines(Some(&["TYPE".to_string()])));

        // The sidebar type group sends the TYPE_BODY companion kind as well;
        // it must select the type branch alone, never relations or routines.
        let type_group = ["TYPE".to_string(), "TYPE_BODY".to_string()];
        assert!(object_types_include_custom_types(Some(&type_group)));
        assert!(!object_types_include_relations(Some(&type_group)));
        assert!(!object_types_include_routines(Some(&type_group)));
    }

    #[test]
    fn object_types_only_custom_types_detects_dedicated_type_requests() {
        assert!(!object_types_only_custom_types(None));
        assert!(object_types_only_custom_types(Some(&["TYPE".to_string()])));
        assert!(object_types_only_custom_types(Some(&["TYPE".to_string(), "TYPE_BODY".to_string()])));
        assert!(object_types_only_custom_types(Some(&["type_body".to_string()])));
        assert!(!object_types_only_custom_types(Some(&["TYPE".to_string(), "TABLE".to_string()])));
        assert!(!object_types_only_custom_types(Some(&["TABLE".to_string()])));
        assert!(!object_types_only_custom_types(Some(&[])));
    }

    #[test]
    fn agent_metadata_uses_unique_ephemeral_sessions_only_for_agents() {
        let oracle = test_connection_config(DatabaseType::Oracle);
        let first = ephemeral_agent_metadata_session_id(Some(&oracle), "completion-objects").unwrap();
        let second = ephemeral_agent_metadata_session_id(Some(&oracle), "completion-objects").unwrap();

        assert_ne!(first, second);
        assert!(first.starts_with("completion-objects:"));

        let postgres = test_connection_config(DatabaseType::Postgres);
        assert!(ephemeral_agent_metadata_session_id(Some(&postgres), "completion-objects").is_none());
        assert!(ephemeral_agent_metadata_session_id(None, "completion-objects").is_none());
    }

    #[test]
    fn mysql_table_child_metadata_prefers_schema_when_present() {
        assert_eq!(mysql_table_metadata_catalog("app_db", ""), "app_db");
        assert_eq!(mysql_table_metadata_catalog("app_db", "tenant_db"), "tenant_db");
    }

    #[test]
    fn mysql_external_driver_detection_only_accepts_standard_jdbc_signals() {
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some(" jdbc:mysql://127.0.0.1:3306/demo ".to_string());
        assert!(is_mysql_external_driver_config(&config));

        config.jdbc_driver_class = Some("com.example.AoeMysqlDriver".to_string());
        assert!(!is_mysql_external_driver_config(&config));

        config.connection_string = Some("jdbc:mariadb://127.0.0.1:3306/demo".to_string());
        config.jdbc_driver_class = Some("com.mysql.cj.jdbc.Driver".to_string());
        assert!(!is_mysql_external_driver_config(&config));

        config.connection_string = None;
        assert!(is_mysql_external_driver_config(&config));

        config.jdbc_driver_class = Some("org.mariadb.jdbc.Driver".to_string());
        assert!(!is_mysql_external_driver_config(&config));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mysql_external_driver_ddl_falls_back_to_generic_source() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-mysql-wrapper-ddl-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let calls = dir.join("calls.log");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  case "$line" in
    *'"method":"executeQuery"'*)
      echo executeQuery >> '{}'
      printf '{{"id":%s,"error":{{"message":"SHOW CREATE TABLE is not supported"}}}}\n' "$id"
      ;;
    *'"method":"getObjectSource"'*)
      echo getObjectSource >> '{}'
      printf '{{"id":%s,"result":{{"source":"CREATE TABLE fallback_ddl"}}}}\n' "$id"
      ;;
  esac
done
"#,
                calls.display(),
                calls.display()
            ),
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();

        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.sh".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(dir.join("plugin.sh")),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.id = "mysql-wrapper".to_string();
        config.database = Some("demo".to_string());
        config.connection_string = Some("jdbc:mysql://127.0.0.1:3306/demo".to_string());
        config.jdbc_driver_class = Some("com.example.AoeMysqlDriver".to_string());
        state.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    "mysql-wrapper".to_string(),
                    PoolKind::ExternalDriver {
                        driver_id: "jdbc".to_string(),
                        config: std::sync::Arc::new(config),
                        session,
                    },
                );
            })
            .await;

        let ddl = super::get_table_ddl_core(&state, "mysql-wrapper", "demo", "", "orders", None)
            .await
            .expect("generic DDL should be returned after SHOW CREATE TABLE fails");

        assert_eq!(ddl, "CREATE TABLE fallback_ddl");
        assert_eq!(std::fs::read_to_string(&calls).unwrap(), "executeQuery\ngetObjectSource\n");

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn oracle_external_driver_detection_only_accepts_standard_jdbc_signals() {
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some(" jdbc:oracle:thin:@//127.0.0.1:1521/ORCL ".to_string());
        assert!(is_oracle_external_driver_config(&config));

        config.connection_string = Some("jdbc:postgresql://127.0.0.1:5432/demo".to_string());
        config.jdbc_driver_class = Some("oracle.jdbc.OracleDriver".to_string());
        assert!(!is_oracle_external_driver_config(&config));

        config.connection_string = None;
        config.jdbc_driver_class = Some(" oracle.jdbc.driver.OracleDriver ".to_string());
        assert!(is_oracle_external_driver_config(&config));

        config.connection_string = Some("jdbc:oracle:thin:@//127.0.0.1:1521/ORCL".to_string());
        config.jdbc_driver_class = Some("com.mysql.cj.jdbc.Driver".to_string());
        assert!(!is_oracle_external_driver_config(&config));

        config.connection_string = Some("__DBX_SAVED_CREDENTIAL__:xyz".to_string());
        config.jdbc_driver_class = Some("oracle.jdbc.OracleDriver".to_string());
        assert!(is_oracle_external_driver_config(&config));

        config.db_type = DatabaseType::Oracle;
        assert!(!is_oracle_external_driver_config(&config));
    }

    #[test]
    fn sqlserver_external_driver_detection_only_accepts_standard_jdbc_signals() {
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some(" jdbc:sqlserver://127.0.0.1:1433;databaseName=demo ".to_string());
        assert!(is_sqlserver_external_driver_config(&config));

        config.connection_string = Some("jdbc:jtds:sqlserver://127.0.0.1:1433/demo".to_string());
        assert!(is_sqlserver_external_driver_config(&config));

        config.connection_string = Some("jdbc:jtds:sqlserver://127.0.0.1:1433/demo".to_string());
        config.jdbc_driver_class = Some("com.mysql.cj.jdbc.Driver".to_string());
        assert!(!is_sqlserver_external_driver_config(&config));

        config.connection_string = None;
        config.jdbc_driver_class = Some(" com.microsoft.sqlserver.jdbc.SQLServerDriver ".to_string());
        assert!(is_sqlserver_external_driver_config(&config));

        config.jdbc_driver_class = Some("net.sourceforge.jtds.jdbc.Driver".to_string());
        assert!(is_sqlserver_external_driver_config(&config));

        config.connection_string = Some("jdbc:postgresql://127.0.0.1:5432/demo".to_string());
        config.jdbc_driver_class = Some("com.microsoft.sqlserver.jdbc.SQLServerDriver".to_string());
        assert!(!is_sqlserver_external_driver_config(&config));

        config.db_type = DatabaseType::SqlServer;
        config.connection_string = None;
        assert!(!is_sqlserver_external_driver_config(&config));
    }

    #[test]
    fn oracle_completion_synonyms_sql_matches_native_agent_semantics() {
        let sql = oracle_completion_synonyms_sql(
            "dbx_test",
            "SYN",
            Some(&db::CompletionAssistantMatchMode::Prefix),
            false,
            20,
            &["TABLE", "VIEW"],
        );
        assert!(sql.contains("FROM all_synonyms s"), "{sql}");
        assert!(
            sql.contains("JOIN all_objects o ON o.owner = s.table_owner AND o.object_name = s.table_name"),
            "{sql}"
        );
        assert!(sql.contains("WHERE s.db_link IS NULL AND s.owner = 'DBX_TEST'"), "{sql}");
        assert!(sql.contains("o.object_type IN ('TABLE', 'VIEW')"), "{sql}");
        assert!(sql.contains("UPPER(s.synonym_name) LIKE UPPER('SYN%') ESCAPE '\\'"), "{sql}");
        assert!(sql.contains("ORDER BY s.synonym_name"), "{sql}");
        assert!(sql.ends_with("WHERE ROWNUM <= 20"), "{sql}");

        // Case sensitive substring search keeps the mask verbatim and still escapes wildcards.
        let contains = oracle_completion_synonyms_sql(
            "DBX_TEST",
            " syn_tbl_ ",
            Some(&db::CompletionAssistantMatchMode::Contains),
            true,
            5,
            &["TABLE"],
        );
        assert!(contains.contains("s.synonym_name LIKE '%syn\\_tbl\\_%' ESCAPE '\\'"), "{contains}");
        assert!(contains.contains("o.object_type IN ('TABLE')"), "{contains}");
        assert!(contains.ends_with("WHERE ROWNUM <= 5"), "{contains}");

        // An empty mask must not add a name predicate at all.
        let unfiltered = oracle_completion_synonyms_sql("DBX_TEST", "   ", None, false, 10, &["TABLE", "VIEW"]);
        assert!(!unfiltered.contains("LIKE"), "{unfiltered}");
        assert!(unfiltered.contains("s.owner = 'DBX_TEST'"), "{unfiltered}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn oracle_external_driver_completion_includes_synonyms() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-oracle-synonym-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let queries = dir.join("queries.log");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  case "$line" in
    *'"method":"listTables"'*)
      printf '{{"id":%s,"result":[{{"name":"SYN_ORDERS","table_type":"TABLE","comment":null,"parent_schema":null,"parent_name":null}}]}}\n' "$id"
      ;;
    *'"method":"executeQuery"'*)
      printf '%s\n' "$line" >> '{}'
      case "$line" in
        *"o.object_type IN ('VIEW')"*)
          printf '{{"id":%s,"result":{{"columns":["OWNER","NAME"],"rows":[],"affected_rows":0,"execution_time_ms":0}}}}\n' "$id"
          ;;
        *)
          printf '{{"id":%s,"result":{{"columns":["OWNER","NAME"],"rows":[["DBX_TEST","SYN_ISSUE8534"]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
      esac
      ;;
  esac
done
"#,
                queries.display()
            ),
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();

        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.sh".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(dir.join("plugin.sh")),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.id = "oracle-synonym".to_string();
        config.database = Some("XE".to_string());
        config.connection_string = Some("jdbc:oracle:thin:@//127.0.0.1:1521/XE".to_string());
        state.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    "oracle-synonym".to_string(),
                    PoolKind::ExternalDriver {
                        driver_id: "jdbc".to_string(),
                        config: std::sync::Arc::new(config),
                        session,
                    },
                );
            })
            .await;

        let response = super::completion_assistant_search_core(
            &state,
            db::CompletionAssistantRequest {
                connection_id: "oracle-synonym".to_string(),
                database: "XE".to_string(),
                schema: Some("DBX_TEST".to_string()),
                object_kinds: vec![db::CompletionAssistantObjectKind::Table, db::CompletionAssistantObjectKind::View],
                mask: "SYN".to_string(),
                case_sensitive: false,
                global_search: false,
                max_results: Some(50),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: None,
                parent_name: None,
                match_mode: None,
            },
        )
        .await
        .unwrap();

        let synonym = response
            .candidates
            .iter()
            .find(|candidate| candidate.name == "SYN_ISSUE8534")
            .expect("synonym completion missing");
        assert_eq!(synonym.kind, db::CompletionAssistantCandidateKind::Table);
        assert_eq!(synonym.data_type.as_deref(), Some("SYNONYM"));
        assert_eq!(synonym.schema.as_deref(), Some("DBX_TEST"));
        assert!(response.candidates.iter().any(|candidate| candidate.name == "SYN_ORDERS"));
        assert!(response.fallback_used);

        // A view-only request must not surface a synonym that points at a table.
        let view_only = super::completion_assistant_search_core(
            &state,
            db::CompletionAssistantRequest {
                connection_id: "oracle-synonym".to_string(),
                database: "XE".to_string(),
                schema: Some("DBX_TEST".to_string()),
                object_kinds: vec![db::CompletionAssistantObjectKind::View],
                mask: "SYN".to_string(),
                case_sensitive: false,
                global_search: false,
                max_results: Some(50),
                search_in_comments: false,
                search_in_definitions: false,
                parent_schema: None,
                parent_name: None,
                match_mode: None,
            },
        )
        .await
        .unwrap();
        assert!(view_only.candidates.is_empty(), "{:?}", view_only.candidates);

        let queries = std::fs::read_to_string(&queries).unwrap();
        assert!(queries.contains("o.object_type IN ('VIEW')"), "{queries}");
        assert!(queries.contains("FROM all_synonyms s"), "{queries}");
        assert!(queries.contains("o.object_type IN ('TABLE', 'VIEW')"), "{queries}");
        assert!(queries.contains("s.owner = 'DBX_TEST'"), "{queries}");
        assert!(queries.contains("UPPER(s.synonym_name) LIKE UPPER('SYN%')"), "{queries}");

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    mod oracle_ddl_regression_tests {
        use super::*;
        use crate::types::ObjectSourceKind;
        use serde_json::{json, Value};
        use std::os::unix::fs::PermissionsExt;
        use std::path::PathBuf;

        async fn scripted_oracle_driver(source: Value, columns: Value, comment: Value) -> (AppState, PathBuf) {
            let dir = std::env::temp_dir().join(format!("dbx-oracle-ddl-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            for (method, response) in [("getObjectSource", source), ("getColumns", columns), ("executeQuery", comment)]
            {
                std::fs::write(dir.join(format!("{method}.json")), response.to_string()).unwrap();
            }
            let executable = dir.join("plugin.sh");
            std::fs::write(
                &executable,
                r#"#!/bin/sh
base=$(dirname "$0")
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$base/calls.log"
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  method=$(printf '%s' "$line" | sed -E 's/.*"method":"([^"]+)".*/\1/')
  case "$method" in
    getObjectSource|getColumns|executeQuery)
      response=$(cat "$base/$method.json")
      printf '%s\n' "$response" | sed 's/^{/{"id":'"$id"',/'
      ;;
    *) printf '{"id":%s,"error":{"message":"unsupported test method"}}\n' "$id" ;;
  esac
done
"#,
            )
            .unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
            let plugin = InstalledPlugin {
                manifest: PluginManifest {
                    id: "jdbc".into(),
                    name: "JDBC".into(),
                    version: "test".into(),
                    protocol_version: 1,
                    executable: Some("plugin.sh".into()),
                    drivers: vec![PluginDriverManifest {
                        id: "jdbc".into(),
                        label: "JDBC".into(),
                        kind: "external".into(),
                        database_type: Some("jdbc".into()),
                    }],
                    ..Default::default()
                },
                path: dir.clone(),
                compatibility: crate::plugins::PluginCompatibility {
                    compatible: true,
                    backend_executable: Some(executable),
                    ..Default::default()
                },
                provenance: None,
            };
            let session = std::sync::Arc::new(
                PluginDriverSession::start_for_test(plugin, "jdbc".into(), PluginRuntimeEnv::default()).await.unwrap(),
            );
            let state = AppState::new(crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap());
            let mut config = test_connection_config(DatabaseType::Jdbc);
            config.id = "oracle-ddl".into();
            config.database = Some("demo".into());
            config.connection_string = Some("jdbc:oracle:thin:@127.0.0.1:1521/demo".into());
            config.jdbc_driver_class = Some("oracle.jdbc.OracleDriver".into());
            state.configs.write().await.insert(config.id.clone(), config.clone());
            state
                .update_connection_pools(|connections| {
                    connections.insert(
                        config.id.clone(),
                        PoolKind::ExternalDriver {
                            driver_id: "jdbc".into(),
                            config: std::sync::Arc::new(config),
                            session,
                        },
                    );
                })
                .await;
            (state, dir)
        }

        fn column_response() -> Value {
            json!({"result": [db::ColumnInfo {
                name: "ID".into(), comment: Some("Column's comment".into()), ..Default::default()
            }]})
        }

        fn comment_response() -> Value {
            json!({"result": {"columns": ["COMMENTS"], "rows": [["View's comment"]], "affected_rows": 0, "execution_time_ms": 0}})
        }

        fn driver_calls(dir: &std::path::Path) -> Vec<Value> {
            std::fs::read_to_string(dir.join("calls.log"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        #[tokio::test]
        async fn canonical_schema_reaches_queries_and_identifiers() {
            for (requested, returned, expected) in [
                ("hr", Some(json!("HR")), "HR"),
                ("", Some(json!("HR")), "HR"),
                ("mixed_owner", Some(json!("mixed_owner")), "mixed_owner"),
                ("Mixed\"Owner", Some(json!("Mixed\"Owner")), "Mixed\"Owner"),
                ("FallbackOwner", None, "FallbackOwner"),
                ("FallbackOwner", Some(Value::Null), "FallbackOwner"),
                ("FallbackOwner", Some(json!("")), "FallbackOwner"),
                ("FallbackOwner", Some(json!("  ")), "FallbackOwner"),
                ("", None, ""),
            ] {
                for shape in ["table", "view body", "view ddl"] {
                    let object_type = (shape != "table").then_some(ObjectSourceKind::View);
                    let qualified = if expected.is_empty() {
                        "\"ORDERS\"".to_string()
                    } else {
                        format!("{}.\"ORDERS\"", crate::schema::oracle_ident(expected))
                    };
                    let source = match shape {
                        "table" => format!("CREATE TABLE {qualified} (\"ID\" NUMBER)"),
                        "view ddl" => format!("CREATE VIEW {qualified} AS SELECT 1 FROM DUAL -- tail;"),
                        _ => "SELECT 1 FROM DUAL -- tail;".to_string(),
                    };
                    let mut result = json!({"name": "ORDERS", "object_type": if object_type.is_some() { "VIEW" } else { "TABLE" }, "source": source});
                    if let Some(returned) = returned.clone() {
                        result["schema"] = returned;
                    }
                    let (state, dir) =
                        scripted_oracle_driver(json!({"result": result}), column_response(), comment_response()).await;
                    let ddl = crate::schema::get_table_display_ddl_core(
                        &state,
                        "oracle-ddl",
                        "demo",
                        requested,
                        "ORDERS",
                        object_type,
                    )
                    .await
                    .unwrap();
                    assert!(
                        ddl.starts_with(&format!(
                            "CREATE {} {qualified}",
                            if shape == "table" { "TABLE" } else { "VIEW" }
                        )),
                        "{ddl}"
                    );
                    assert!(ddl.contains(&format!("COMMENT ON TABLE {qualified} IS 'View''s comment';")), "{ddl}");
                    assert!(
                        ddl.contains(&format!("COMMENT ON COLUMN {qualified}.\"ID\" IS 'Column''s comment';")),
                        "{ddl}"
                    );
                    assert_eq!(
                        crate::sql::split_sql_statements_for_database(&ddl, DatabaseType::Oracle).len(),
                        3,
                        "{ddl}"
                    );
                    let calls = driver_calls(&dir);
                    let source_call = calls.iter().find(|call| call["method"] == "getObjectSource").unwrap();
                    assert_eq!(source_call["params"]["schema"], requested);
                    let columns_call = calls.iter().find(|call| call["method"] == "getColumns").unwrap();
                    assert_eq!(columns_call["params"]["schema"], expected);
                    let comment_call = calls
                        .iter()
                        .find(|call| call["params"]["sql"].as_str().is_some_and(|sql| sql.contains("ALL_TAB_COMMENTS")))
                        .unwrap();
                    assert_eq!(comment_call["params"]["schema"], expected);
                    assert_eq!(
                        comment_call["params"]["sql"],
                        crate::schema::oracle_table_comment_sql(expected, "ORDERS")
                    );
                    state.shutdown(Duration::from_secs(1)).await;
                    std::fs::remove_dir_all(dir).unwrap();
                }
            }
        }

        #[tokio::test]
        async fn optional_metadata_failures_preserve_source_and_available_comments() {
            let error = json!({"error": {"message": "dictionary denied"}});
            for (columns, comment, comment_count) in [
                (
                    json!({"result": []}),
                    json!({"result": {"columns": ["COMMENTS"], "rows": [], "affected_rows": 0, "execution_time_ms": 0}}),
                    0,
                ),
                (error.clone(), comment_response(), 1),
                (column_response(), error.clone(), 1),
                (error.clone(), error, 0),
            ] {
                for object_type in [None, Some(ObjectSourceKind::View)] {
                    let source = if object_type.is_none() {
                        "CREATE TABLE \"HR\".\"ORDERS\" (\"ID\" NUMBER);"
                    } else {
                        "CREATE VIEW \"HR\".\"ORDERS\" AS SELECT 1 FROM DUAL -- tail;"
                    };
                    let (state, dir) = scripted_oracle_driver(
                        json!({"result": {"name": "ORDERS", "object_type": if object_type.is_some() { "VIEW" } else { "TABLE" }, "schema": "HR", "source": source}}),
                        columns.clone(), comment.clone(),
                    ).await;
                    let ddl = crate::schema::get_table_display_ddl_core(
                        &state,
                        "oracle-ddl",
                        "demo",
                        "hr",
                        "ORDERS",
                        object_type,
                    )
                    .await
                    .unwrap();
                    assert!(ddl.starts_with(source), "{ddl}");
                    assert_eq!(ddl.matches("COMMENT ON").count(), comment_count, "{ddl}");
                    assert_eq!(
                        crate::sql::split_sql_statements_for_database(&ddl, DatabaseType::Oracle).len(),
                        1 + comment_count,
                        "{ddl}"
                    );
                    state.shutdown(Duration::from_secs(1)).await;
                    std::fs::remove_dir_all(dir).unwrap();
                }
            }
        }

        #[tokio::test]
        async fn missing_or_failed_source_stops_before_comment_lookups() {
            for (object_type, response) in [
                (None, json!({"result": {}})),
                (None, json!({"result": {"source": "  "}})),
                (None, json!({"error": {"message": "source denied"}})),
                (Some(ObjectSourceKind::View), json!({"error": {"message": "source denied"}})),
            ] {
                let (state, dir) = scripted_oracle_driver(response, column_response(), comment_response()).await;
                let result = crate::schema::get_table_display_ddl_core(
                    &state,
                    "oracle-ddl",
                    "demo",
                    "hr",
                    "ORDERS",
                    object_type,
                )
                .await;
                assert!(result.is_err());
                assert!(driver_calls(&dir).iter().all(|call| call["method"] == "getObjectSource"));
                state.shutdown(Duration::from_secs(1)).await;
                std::fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[test]
    fn only_a_missing_object_ddl_error_triggers_the_oracle_synonym_lookup() {
        assert!(crate::schema::oracle_ddl_error_is_missing_object("object not found: HR.ORDERS_SYN"));
        assert!(crate::schema::oracle_ddl_error_is_missing_object(
            "ORA-31603: object \"ORDERS_SYN\" of type TABLE not found"
        ));
        assert!(!crate::schema::oracle_ddl_error_is_missing_object("source denied"));
        assert!(!crate::schema::oracle_ddl_error_is_missing_object("ORA-01031: insufficient privileges"));
    }

    #[test]
    fn should_append_oracle_style_comment_ddl_for_oracle_family() {
        assert!(should_append_oracle_style_comment_ddl(Some(&test_connection_config(DatabaseType::Oracle))));
        assert!(should_append_oracle_style_comment_ddl(Some(&test_connection_config(DatabaseType::OceanbaseOracle))));
        assert!(should_append_oracle_style_comment_ddl(Some(&test_connection_config(DatabaseType::Dameng))));
        assert!(!should_append_oracle_style_comment_ddl(Some(&test_connection_config(DatabaseType::Mysql))));
        assert!(!should_append_oracle_style_comment_ddl(None));

        let mut jdbc_oracle = test_connection_config(DatabaseType::Jdbc);
        jdbc_oracle.connection_string = Some("jdbc:oracle:thin:@localhost:1521/ORCL".to_string());
        assert!(should_append_oracle_style_comment_ddl(Some(&jdbc_oracle)));
    }

    #[test]
    fn external_driver_generic_ddl_applies_to_unmatched_jdbc_connections() {
        // JDBCX-style wrappers match no vendor DDL dialect and fall back to the
        // plugin's generic DatabaseMetaData renderer.
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some("jdbcx:wrap-jdbc:jdbc:mysql://127.0.0.1:3306/demo".to_string());
        config.jdbc_driver_class = Some("io.github.jdbcx.WrappedDriver".to_string());
        assert!(external_driver_uses_generic_ddl(&config));
        assert!(!external_driver_uses_mysql_ddl(&config));
        assert!(!is_oracle_external_driver_config(&config));

        // Vendor dialects keep their dedicated SQL paths.
        config.connection_string = Some("jdbc:mysql://127.0.0.1:3306/demo".to_string());
        config.jdbc_driver_class = None;
        assert!(!external_driver_uses_generic_ddl(&config));

        config.connection_string = Some("jdbc:oracle:thin:@//127.0.0.1:1521/ORCL".to_string());
        assert!(!external_driver_uses_generic_ddl(&config));

        // Vendor-typed database never routes through the generic renderer.
        let oracle = test_connection_config(DatabaseType::Oracle);
        assert!(!external_driver_uses_generic_ddl(&oracle));
    }

    #[test]
    fn external_driver_statistics_dialect_matches_jdbc_url_vendor() {
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some(" JDBC:OceanBase:Oracle://localhost:2881/test ".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), Some(ExternalDriverStatisticsDialect::OceanbaseOracle));
        config.connection_string = Some("jdbc:oceanbase:mysql://localhost:2881/test".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), None);
        config.connection_string = Some("jdbc:oceanbase://localhost:2881/test".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), None);
        config.connection_string = Some(" JDBC:Oracle:thin:@127.0.0.1:1521:XE ".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), Some(ExternalDriverStatisticsDialect::Oracle));

        config.connection_string = Some("jdbc:dm://127.0.0.1:5236".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), Some(ExternalDriverStatisticsDialect::Dameng));

        config.connection_string = Some("jdbc:kingbase8://127.0.0.1:54321/app".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), Some(ExternalDriverStatisticsDialect::Kingbase));

        assert!(external_driver_uses_generic_ddl(&config));
        config.connection_string = Some("jdbc:kingbaseother://localhost/app".into());
        assert_eq!(external_driver_statistics_dialect(&config), None);

        // Vendors without statistics SQL keep the previous "no statistics" behaviour.
        config.connection_string = Some("jdbc:hive2://127.0.0.1:10000/default".to_string());
        assert_eq!(external_driver_statistics_dialect(&config), None);

        config.connection_string = None;
        assert_eq!(external_driver_statistics_dialect(&config), None);

        // A vendor-typed connection routed through an external driver keeps its dialect.
        let oracle = test_connection_config(DatabaseType::Oracle);
        assert_eq!(external_driver_statistics_dialect(&oracle), Some(ExternalDriverStatisticsDialect::Oracle));
    }

    #[test]
    fn external_driver_statistics_query_plan_reuses_vendor_sql() {
        let oracle = external_driver_statistics_query_plan(ExternalDriverStatisticsDialect::Oracle, "dbx_test", false);
        assert_eq!(
            oracle.iter().map(|(source, ..)| *source).collect::<Vec<_>>(),
            vec!["dba-segments", "user-segments", "rows-and-timestamps", "rows-only"]
        );
        assert_eq!(oracle[0].1, oracle_object_statistics_dba_segments_sql("dbx_test", false));
        assert!(oracle[0].1.contains("t.OWNER = 'DBX_TEST'"));
        // Oracle has no ALL_SEGMENTS view, so no attempt may reference one.
        assert!(oracle.iter().all(|(_, sql, _)| !sql.contains("ALL_SEGMENTS")));

        let dameng = external_driver_statistics_query_plan(ExternalDriverStatisticsDialect::Dameng, "dbx_test", false);
        assert_eq!(
            dameng.iter().map(|(source, ..)| *source).collect::<Vec<_>>(),
            vec!["table-used-pages", "rows-only", "catalog-with-size", "catalog-only"]
        );
        assert_eq!(dameng, dameng_object_statistics_query_plan("dbx_test"));
        assert!(dameng.iter().all(|(_, _, accept_empty)| *accept_empty));

        let kingbase =
            external_driver_statistics_query_plan(ExternalDriverStatisticsDialect::Kingbase, "public", false);
        assert_eq!(
            kingbase.iter().map(|(source, ..)| *source).collect::<Vec<_>>(),
            vec!["catalog", "estimated-pages", "live-tuples"]
        );
        assert!(kingbase[0].1.contains("sys_catalog.sys_class"));
        assert!(kingbase[1].1.contains("current_setting('block_size')"));
        assert!(kingbase[2].1.contains("sys_catalog.sys_stat_get_live_tuples(c.oid)"));
    }

    #[test]
    fn gaussdb_m_external_driver_uses_mysql_style_ddl() {
        let mut config = test_connection_config(DatabaseType::Gaussdb);
        config.driver_profile = Some("gaussdb-m".to_string());
        config.jdbc_driver_class = Some("com.huawei.gaussdb.jdbc.Driver".to_string());

        assert!(external_driver_uses_mysql_ddl(&config));
        assert_eq!(
            mysql_external_driver_ddl_sql("app", "app_schema", "order"),
            "SHOW CREATE TABLE `app_schema`.`order`"
        );

        config.driver_profile = Some("gaussdb".to_string());
        assert!(!external_driver_uses_mysql_ddl(&config));
    }

    #[test]
    fn gaussdb_m_view_object_source_sql_is_qualified_and_gated() {
        let mut config = test_connection_config(DatabaseType::Gaussdb);
        config.driver_profile = Some("gaussdb-m".to_string());

        assert_eq!(
            gaussdb_m_view_object_source_sql(
                &config,
                "connection_db",
                "tenant`schema",
                "active`users",
                &db::ObjectSourceKind::View,
            )
            .as_deref(),
            Some("SHOW CREATE VIEW `tenant``schema`.`active``users`")
        );
        assert_eq!(
            gaussdb_m_view_object_source_sql(&config, "connection_db", "", "active`users", &db::ObjectSourceKind::View)
                .as_deref(),
            Some("SHOW CREATE VIEW `active``users`")
        );
        assert_eq!(
            gaussdb_m_view_object_source_sql(
                &config,
                "connection_db",
                "tenant_schema",
                "refresh_users",
                &db::ObjectSourceKind::Function,
            ),
            None
        );

        config.driver_profile = Some("gaussdb".to_string());
        assert_eq!(
            gaussdb_m_view_object_source_sql(
                &config,
                "connection_db",
                "tenant_schema",
                "active_users",
                &db::ObjectSourceKind::View,
            ),
            None
        );
    }

    #[test]
    fn gaussdb_m_indexes_sql_excludes_system_attributes() {
        let sql = gaussdb_m_indexes_sql("sec_acct", "main_sec_acct_info");
        assert!(sql.contains("FROM information_schema.STATISTICS s"), "{sql}");
        assert!(sql.contains("JOIN pg_catalog.pg_attribute a"), "{sql}");
        assert!(sql.contains("a.attnum > 0"), "{sql}");
        assert!(sql.contains("NOT a.attisdropped"), "{sql}");
        assert!(sql.contains("s.TABLE_SCHEMA = 'sec_acct'"), "{sql}");
        assert!(sql.contains("s.TABLE_NAME = 'main_sec_acct_info'"), "{sql}");
        assert!(sql.contains("ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX"), "{sql}");
        // Escaping still goes through `sql_string`.
        assert!(gaussdb_m_indexes_sql("a'b", "c'd").contains("s.TABLE_SCHEMA = 'a''b'"));
    }

    #[test]
    fn mysql_external_driver_ddl_sql_uses_catalog_and_escaped_identifiers() {
        assert_eq!(
            mysql_external_driver_ddl_sql("app_db", "tenant`db", "user`events"),
            "SHOW CREATE TABLE `tenant``db`.`user``events`"
        );
        assert_eq!(
            mysql_external_driver_ddl_sql("app`db", "", "user`events"),
            "SHOW CREATE TABLE `app``db`.`user``events`"
        );
    }

    #[test]
    fn mysql_external_driver_ddl_reads_named_column_case_insensitively() {
        let result = db::QueryResult {
            columns: vec!["Table".to_string(), "Extra".to_string(), "CREATE TABLE".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![
                serde_json::json!("users"),
                serde_json::json!("ignored"),
                serde_json::json!("CREATE TABLE `users` (`id` bigint)"),
            ]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(
            mysql_external_driver_ddl_from_query_result(result, "Create Table", true).unwrap(),
            "CREATE TABLE `users` (`id` bigint);"
        );
    }

    #[test]
    fn mysql_external_driver_ddl_repairs_double_encoded_comments() {
        let result = db::QueryResult {
            columns: vec!["Table".to_string(), "Create Table".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![
                serde_json::json!("orders"),
                serde_json::json!("CREATE TABLE `orders` (`id` bigint COMMENT 'è®¢åID')"),
            ]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let exact = format!("{};", result.rows[0][1].as_str().unwrap());
        assert_eq!(mysql_external_driver_ddl_from_query_result(result.clone(), "Create Table", false).unwrap(), exact);
        assert_eq!(
            mysql_external_driver_ddl_from_query_result(result, "Create Table", true).unwrap(),
            "CREATE TABLE `orders` (`id` bigint COMMENT '订单ID');"
        );
    }

    #[test]
    fn mysql_external_driver_ddl_falls_back_to_second_column() {
        let result = db::QueryResult {
            columns: vec!["name".to_string(), "definition".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("users"), serde_json::json!("CREATE TABLE `users` (`id` bigint);\n")]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(
            mysql_external_driver_ddl_from_query_result(result, "Create Table", true).unwrap(),
            "CREATE TABLE `users` (`id` bigint);\n"
        );
    }

    #[test]
    fn mysql_external_driver_view_ddl_reads_named_column_case_insensitively() {
        let result = db::QueryResult {
            columns: vec!["View".to_string(), "Extra".to_string(), "CREATE VIEW".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![
                serde_json::json!("active_users"),
                serde_json::json!("ignored"),
                serde_json::json!("CREATE VIEW `active_users` AS SELECT 1"),
            ]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(
            mysql_external_driver_ddl_from_query_result(result, "Create View", true).unwrap(),
            "CREATE VIEW `active_users` AS SELECT 1;"
        );
    }

    #[test]
    fn mysql_external_driver_view_ddl_falls_back_to_second_column() {
        let result = db::QueryResult {
            columns: vec!["name".to_string(), "definition".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![
                serde_json::json!("active_users"),
                serde_json::json!("CREATE VIEW `active_users` AS SELECT 1;\n"),
            ]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(
            mysql_external_driver_ddl_from_query_result(result, "Create View", true).unwrap(),
            "CREATE VIEW `active_users` AS SELECT 1;\n"
        );
    }

    #[test]
    fn mysql_object_source_sql_qualifies_cross_database_objects() {
        assert_eq!(
            mysql_object_source_sql("tenant_db", "users_view", &db::ObjectSourceKind::View),
            "SHOW CREATE VIEW `tenant_db`.`users_view`"
        );
        assert_eq!(
            mysql_object_source_sql("tenant_db", "sync_users", &db::ObjectSourceKind::Procedure),
            "SHOW CREATE PROCEDURE `tenant_db`.`sync_users`"
        );
        assert_eq!(
            mysql_object_source_sql("tenant_db", "calc_score", &db::ObjectSourceKind::Function),
            "SHOW CREATE FUNCTION `tenant_db`.`calc_score`"
        );
        assert_eq!(
            mysql_object_source_sql("", "users_view", &db::ObjectSourceKind::View),
            "SHOW CREATE VIEW `users_view`"
        );
    }

    #[test]
    fn mysql_object_source_sql_emits_show_create_trigger() {
        assert_eq!(
            mysql_object_source_sql("tenant_db", "before_insert", &db::ObjectSourceKind::Trigger),
            "SHOW CREATE TRIGGER `tenant_db`.`before_insert`"
        );
    }

    #[test]
    fn mysql_trigger_source_sql_reads_the_information_schema_row() {
        assert_eq!(
            mysql_trigger_source_sql("tenant_db", "before_insert"),
            "SELECT TRIGGER_NAME, DEFINER, ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT \
             FROM information_schema.TRIGGERS \
             WHERE TRIGGER_SCHEMA = BINARY 'tenant_db' AND TRIGGER_NAME = BINARY 'before_insert'"
        );
    }

    #[test]
    fn mysql_trigger_source_sql_escapes_quotes_in_identifiers() {
        let sql = mysql_trigger_source_sql("tenant'db", "o'brien");
        assert!(sql.contains("TRIGGER_SCHEMA = BINARY 'tenant''db'"));
        assert!(sql.contains("TRIGGER_NAME = BINARY 'o''brien'"));
    }

    #[test]
    fn mysql_trigger_fallback_rebuilds_the_definition_from_the_row() {
        let cells = [
            Some("before_insert".to_string()),
            Some("root@localhost".to_string()),
            Some("BEFORE".to_string()),
            Some("INSERT".to_string()),
            Some("orders".to_string()),
            Some("BEGIN SET NEW.total = 0; END".to_string()),
        ];
        assert_eq!(
            mysql_trigger_source_ddl_from_cells(&cells, "tenant_db").unwrap(),
            "CREATE DEFINER=`root`@`localhost` TRIGGER `before_insert` BEFORE INSERT ON `tenant_db`.`orders` FOR EACH ROW BEGIN SET NEW.total = 0; END"
        );
    }

    #[test]
    fn mysql_trigger_fallback_splits_a_definer_at_the_last_at_sign() {
        let cells = [
            Some("touch_row".to_string()),
            Some("a@b@localhost".to_string()),
            Some("AFTER".to_string()),
            Some("UPDATE".to_string()),
            Some("orders".to_string()),
            Some("BEGIN SET NEW.total = 0; END".to_string()),
        ];
        assert_eq!(
            mysql_trigger_source_ddl_from_cells(&cells, "tenant_db").unwrap(),
            "CREATE DEFINER=`a@b`@`localhost` TRIGGER `touch_row` AFTER UPDATE ON `tenant_db`.`orders` FOR EACH ROW BEGIN SET NEW.total = 0; END"
        );
    }

    #[test]
    fn mysql_trigger_fallback_rejects_an_incomplete_row() {
        let cells = [
            Some("before_insert".to_string()),
            None,
            Some("BEFORE".to_string()),
            None,
            Some("orders".to_string()),
            Some("BEGIN SET NEW.total = 0; END".to_string()),
        ];
        let error = mysql_trigger_source_ddl_from_cells(&cells, "tenant_db").unwrap_err();
        assert!(error.contains("EVENT_MANIPULATION"), "{error}");
    }

    #[test]
    fn mysql_trigger_fallback_omits_a_missing_definer() {
        let cells = [
            Some("touch_row".to_string()),
            None,
            Some("AFTER".to_string()),
            Some("UPDATE".to_string()),
            Some("orders".to_string()),
            Some("BEGIN SET NEW.total = 0; END".to_string()),
        ];
        assert_eq!(
            mysql_trigger_source_ddl_from_cells(&cells, "tenant_db").unwrap(),
            "CREATE TRIGGER `touch_row` AFTER UPDATE ON `tenant_db`.`orders` FOR EACH ROW BEGIN SET NEW.total = 0; END"
        );
    }

    #[test]
    fn mysql_show_create_trigger_fallback_only_fires_on_a_syntax_error() {
        assert!(mysql_show_create_trigger_is_unsupported(
            "Server error: ERROR 1064 (42000): You have an error in your SQL syntax; check the manual near 'TRIGGER `shop`.`taiuc_pos_bill_header`' at line 1"
        ));
        assert!(!mysql_show_create_trigger_is_unsupported("ERROR 1360 (HY000): Trigger does not exist"));
        assert!(!mysql_show_create_trigger_is_unsupported("ERROR 1360 (HY000): Trigger 'db.t1064' does not exist"));
        assert!(!mysql_show_create_trigger_is_unsupported("Access denied for user 'app'@'%'"));
        assert!(!mysql_show_create_trigger_is_unsupported("Lost connection to MySQL server during query"));
    }

    #[test]
    fn mysql_object_source_sql_emits_show_create_event() {
        assert_eq!(
            mysql_object_source_sql("tenant_db", "event_daily_sync", &db::ObjectSourceKind::Event),
            "SHOW CREATE EVENT `tenant_db`.`event_daily_sync`"
        );
    }

    #[test]
    fn mysql_event_object_source_is_read_only() {
        let source = finalize_object_source(
            db::ObjectSource {
                name: "event_daily_sync".to_string(),
                object_type: db::ObjectSourceKind::Event,
                schema: None,
                source: "CREATE EVENT event_daily_sync ON SCHEDULE EVERY 1 DAY DO SELECT 1".to_string(),
                editable: None,
                routine_parameters: None,
                trigger: None,
            },
            None,
        );

        assert_eq!(source.editable, Some(false));
    }

    #[test]
    fn oracle_family_type_sources_are_editable_without_changing_xugu_or_routines() {
        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Dameng, DatabaseType::Xugu] {
            let config = test_connection_config(db_type);
            for kind in [db::ObjectSourceKind::Type, db::ObjectSourceKind::TypeBody, db::ObjectSourceKind::Function] {
                let source = finalize_object_source(
                    db::ObjectSource {
                        name: "Mixed Type".to_string(),
                        object_type: kind.clone(),
                        schema: Some("Exact Owner".to_string()),
                        source: "CREATE TYPE ...".to_string(),
                        editable: Some(true),
                        routine_parameters: None,
                        trigger: None,
                    },
                    Some(&config),
                );
                let newly_editable = db_type != DatabaseType::Xugu
                    && matches!(kind, db::ObjectSourceKind::Type | db::ObjectSourceKind::TypeBody);
                assert_eq!(
                    source.editable,
                    Some(
                        db_type == DatabaseType::Xugu
                            || newly_editable
                            || !matches!(kind, db::ObjectSourceKind::Type | db::ObjectSourceKind::TypeBody)
                    ),
                    "{db_type:?} {kind:?}"
                );
            }
        }
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.connection_string = Some("jdbc:oceanbase:oracle://localhost:2881/APP".into());
        config.jdbc_driver_class = Some("com.oceanbase.jdbc.Driver".into());
        for kind in [db::ObjectSourceKind::Type, db::ObjectSourceKind::TypeBody] {
            let source = finalize_object_source(
                db::ObjectSource {
                    name: "Mixed Type".into(),
                    object_type: kind,
                    schema: Some("Exact Owner".into()),
                    source: "CREATE TYPE ...".into(),
                    editable: Some(true),
                    routine_parameters: None,
                    trigger: None,
                },
                Some(&config),
            );
            assert_eq!(source.editable, Some(true));
        }
    }

    #[test]
    fn mysql_object_source_sql_emits_show_create_materialized_view() {
        // Regression for the review comment: Doris / StarRocks ride on the MySQL
        // protocol, so the MV branch of mysql_object_source_sql must produce a
        // real statement (used at crates/dbx-core/src/schema/mod.rs:5395-5404 by
        // get_table_ddl_core). Returning an empty string silently broke the UI.
        assert_eq!(
            mysql_object_source_sql("shop", "daily_sales_mv", &db::ObjectSourceKind::MaterializedView),
            "SHOW CREATE MATERIALIZED VIEW `shop`.`daily_sales_mv`"
        );
        assert_eq!(
            mysql_object_source_sql("", "daily_sales_mv", &db::ObjectSourceKind::MaterializedView),
            "SHOW CREATE MATERIALIZED VIEW `daily_sales_mv`"
        );
    }

    #[test]
    fn mysql_object_source_ddl_column_index_matches_dialect_layout() {
        // VIEW and Doris/StarRocks MaterializedView return (Name, DDL).
        // PROCEDURE / FUNCTION return (Name, sql_mode, DDL, …).
        // Reading the wrong index returns the empty/no-op and surfaces as
        // "Failed to read object source" — regression-guarded here so we
        // don't have to spin up a real StarRocks to catch it.
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::View), 1);
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::MaterializedView), 1);
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::Procedure), 2);
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::Function), 2);
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::Trigger), 2);
        // SHOW CREATE EVENT returns (Event, sql_mode, time_zone, Create Event, …) —
        // one extra time_zone column before the DDL, verified against a real MySQL
        // 8.0 instance (`SHOW CREATE EVENT` for a live event).
        assert_eq!(mysql_object_source_ddl_column_index(&db::ObjectSourceKind::Event), 3);
    }

    #[test]
    fn mysql_browser_interactive_budget_follows_session_query_timeout() {
        let mut config = test_connection_config(DatabaseType::Mysql);

        // Configured query timeout: enumeration follows it (plus the protocol margin)
        // instead of the driver's historical 5s constant.
        config.query_timeout_secs = 120;
        assert_eq!(mysql_browser_interactive_budget(Some(&config)), Duration::from_secs(125));

        // A short query timeout cannot shrink enumeration below the browsing floor:
        // `mysql_browser_explicit_budget` clamps to 15s and the interactive floor keeps
        // at least the historical 5s, so a small setting never strangles browsing.
        for short in [1, 5, 9] {
            config.query_timeout_secs = short;
            let budget = mysql_browser_interactive_budget(Some(&config));
            assert_eq!(budget, Duration::from_secs(15), "query_timeout_secs={short} must not shrink to the raw value");
            assert!(budget >= Duration::from_secs(5), "query_timeout_secs={short} must keep the browsing floor");
        }

        // UI "no limit" (0) stays bounded instead of reverting to the 5s constant.
        config.query_timeout_secs = 0;
        assert_eq!(mysql_browser_interactive_budget(Some(&config)), Duration::from_secs(60));

        // Default 60s session timeout: a comfortable browse budget, still bounded.
        config.query_timeout_secs = crate::models::connection::default_query_timeout_secs();
        assert_eq!(mysql_browser_interactive_budget(Some(&config)), Duration::from_secs(65));

        // Unknown config (pool only) keeps the historical driver default.
        assert_eq!(mysql_browser_interactive_budget(None), Duration::from_secs(5));
    }

    #[test]
    fn mysql_object_statistics_budget_follows_the_native_browser_timeout() {
        let mut config = test_connection_config(DatabaseType::Mysql);
        for (timeout, expected) in [(300, 305), (1, 15), (0, 60)] {
            config.query_timeout_secs = timeout;
            assert_eq!(super::mysql_object_statistics_budget(Some(&config)), Some(Duration::from_secs(expected)));
        }

        config.driver_profile = Some("tidb".to_string());
        assert_eq!(super::mysql_object_statistics_budget(Some(&config)), None);
        assert_eq!(super::mysql_object_statistics_budget(None), None);
    }

    #[test]
    fn metadata_retry_excludes_pool_saturation_from_reconnects() {
        assert!(!is_retryable_metadata_error("Pool not found"));
        assert!(!is_retryable_metadata_error(crate::query::METADATA_POOL_BUSY_ERROR));
        assert!(is_retryable_metadata_error("connection reset by peer"));
        assert!(is_retryable_metadata_error("Agent RPC error (-1): dm.jdbc.driver.DMException: 网络通信异常"));
        assert!(is_retryable_metadata_error(
            "Agent RPC error (-1): connection lost\nDBX_AGENT_ERROR_DATA:{\"category\":\"connection\",\"sessionDisposition\":\"quarantine\"}"
        ));
        assert!(!is_retryable_metadata_error(
            "Agent RPC error (-1): connection text in SQL error\nDBX_AGENT_ERROR_DATA:{\"category\":\"sql\",\"sessionDisposition\":\"keep\"}"
        ));
        assert!(!is_retryable_metadata_error(
            "Agent RPC error (-1): connection kept\nDBX_AGENT_ERROR_DATA:{\"category\":\"connection\",\"sessionDisposition\":\"keep\"}"
        ));
        assert!(!is_retryable_metadata_error(
            "Agent RPC error (-1): runtime saturated\nDBX_AGENT_ERROR_DATA:{\"category\":\"resource\",\"sessionDisposition\":\"replace_runtime\"}"
        ));
        assert!(!is_retryable_metadata_error("Unknown column 'email' in 'field list'"));
        assert!(!is_retryable_metadata_error("Access denied for user"));
    }

    #[tokio::test]
    async fn mysql_browser_metadata_timeout_returns_once_without_reconnecting() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        // An in-memory pool makes an accidental reconnect observable without a live server.
        let mut config = test_connection_config(DatabaseType::Sqlite);
        config.id = "conn".to_string();
        config.host = ":memory:".to_string();
        config.password.clear();
        config.database = None;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        pool.with_connection(|conn| {
            conn.execute_batch("CREATE TEMP TABLE metadata_timeout_marker (id INTEGER)").map_err(|e| e.to_string())
        })
        .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), super::PoolKind::Sqlite(pool.clone()));
            })
            .await;

        for error in [
            "MySQL browser metadata timed out after 5s; query cancelled",
            "MySQL browser metadata timed out after 5s; cancellation failed: connection reset by peer",
        ] {
            assert!(!is_retryable_metadata_error(error));
            assert_eq!(
                metadata_error_action(Some(DatabaseType::Mysql), error, false),
                super::MetadataErrorAction::Return
            );
            let mut attempts = 0;
            let result = super::retry_metadata_connection_for_session(&state, "conn", None, None, || {
                attempts += 1;
                async { Err::<(), _>(error.to_string()) }
            })
            .await;

            assert_eq!(result.unwrap_err(), error);
            assert_eq!(attempts, 1);
            let Some(super::PoolKind::Sqlite(retained)) = state.pool_handle("conn").await else {
                panic!("metadata timeout must retain the pool");
            };
            retained
                .with_connection(|conn| {
                    conn.query_row("SELECT COUNT(*) FROM metadata_timeout_marker", [], |row| row.get::<_, i64>(0))
                        .map_err(|e| e.to_string())
                })
                .unwrap();
        }
        assert_eq!(
            metadata_error_action(Some(DatabaseType::Mysql), "connection reset by peer", false),
            super::MetadataErrorAction::Retry
        );
    }

    #[tokio::test]
    async fn metadata_pool_races_retry_once_and_saturation_returns_busy() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-metadata-pool-race-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        state.configs.write().await.insert("conn".to_string(), test_connection_config(DatabaseType::Mysql));

        let mut recovered_attempts = 0;
        let recovered = super::retry_metadata_connection_for_session(&state, "conn", Some("app"), None, || {
            recovered_attempts += 1;
            let attempt = recovered_attempts;
            async move {
                if attempt == 1 {
                    Err("Pool not found".to_string())
                } else {
                    Ok("loaded")
                }
            }
        })
        .await;
        assert_eq!(recovered, Ok("loaded"));
        assert_eq!(recovered_attempts, 2);

        let mut missing_attempts = 0;
        let missing = super::retry_metadata_connection_for_session(&state, "conn", Some("app"), None, || {
            missing_attempts += 1;
            async { Err::<(), _>("Pool not found".to_string()) }
        })
        .await;
        assert_eq!(missing.err().as_deref(), Some(crate::query::METADATA_POOL_BUSY_ERROR));
        assert_eq!(missing_attempts, 2);

        let mut saturation_attempts = 0;
        let saturated = super::retry_metadata_connection_for_session(&state, "conn", Some("app"), None, || {
            saturation_attempts += 1;
            async { Err::<(), _>("MySQL connection pool checkout timed out [stage=wait, timeout_ms=500]".to_string()) }
        })
        .await;
        assert_eq!(saturated.err().as_deref(), Some(crate::query::METADATA_POOL_BUSY_ERROR));
        assert_eq!(saturation_attempts, 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sqlserver_metadata_mutex_contention_returns_busy_after_timeout() {
        let client = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        let _held = client.lock().await;
        let result = super::lock_metadata_mutex_with_timeout(&client, Duration::from_millis(1)).await;
        assert_eq!(result.err().as_deref(), Some(crate::query::METADATA_POOL_BUSY_ERROR));
    }

    #[tokio::test]
    async fn metadata_pool_snapshot_releases_global_connections_lock() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-metadata-snapshot-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), super::PoolKind::Sqlite(pool));
            })
            .await;

        let snapshot = super::clone_metadata_pool(&state, "conn").await.expect("metadata pool snapshot");
        tokio::time::timeout(std::time::Duration::from_millis(100), state.update_connection_pools(|_| ()))
            .await
            .expect("snapshot must not retain the global pool-map lock");

        assert!(matches!(snapshot, super::PoolKind::Sqlite(_)));
        drop(snapshot);
        drop(state);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn metadata_error_action_applies_fail_stop_to_every_attempt() {
        let quarantine = "Agent RPC error (-1): connection lost\nDBX_AGENT_ERROR_DATA:{\"category\":\"connection\",\"sessionDisposition\":\"quarantine\"}";
        let replace_runtime = "Agent RPC error (-1): runtime saturated\nDBX_AGENT_ERROR_DATA:{\"category\":\"resource\",\"sessionDisposition\":\"replace_runtime\"}";
        let sql = "Agent RPC error (-1): syntax error\nDBX_AGENT_ERROR_DATA:{\"category\":\"sql\",\"sessionDisposition\":\"keep\"}";
        let db_type = Some(DatabaseType::Dameng);

        assert_eq!(metadata_error_action(db_type, quarantine, false), MetadataErrorAction::Retry);
        assert_eq!(metadata_error_action(db_type, quarantine, true), MetadataErrorAction::Discard);
        assert_eq!(
            metadata_error_action(db_type, "Agent RPC call timed out (30s)", false),
            MetadataErrorAction::Discard
        );
        assert_eq!(metadata_error_action(db_type, replace_runtime, false), MetadataErrorAction::ReplaceRuntime);
        assert_eq!(metadata_error_action(db_type, replace_runtime, true), MetadataErrorAction::ReplaceRuntime);
        assert_eq!(metadata_error_action(db_type, sql, false), MetadataErrorAction::Return);
    }

    #[tokio::test]
    async fn metadata_fail_stop_detaches_base_pool_without_client_session() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-metadata-fail-stop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Dameng);
        config.id = "conn".to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    "conn:analytics:role:metadata".to_string(),
                    super::PoolKind::agent(crate::db::agent_driver::AgentDriverClient::test_stub()),
                );
            })
            .await;

        replace_metadata_runtime(&state, "conn", Some("analytics"), None).await;

        assert!(state.pool_handle("conn:analytics:role:metadata").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn metadata_timeout_detaches_pool_without_replaying_operation() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-metadata-timeout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Dameng);
        config.id = "conn".to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert("conn:role:metadata".to_string(), super::PoolKind::Sqlite(pool));
            })
            .await;
        let mut attempts = 0;

        let result = super::retry_metadata_connection_for_session(&state, "conn", None, None, || {
            attempts += 1;
            async { Err::<(), _>("Agent RPC call timed out (30s)".to_string()) }
        })
        .await;

        assert_eq!(result.unwrap_err(), "Agent RPC call timed out (30s)");
        assert_eq!(attempts, 1);
        assert!(state.pool_handle("conn:role:metadata").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn metadata_second_quarantine_detaches_replacement_pool() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-metadata-quarantine-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Sqlite);
        config.id = "conn".to_string();
        config.host = ":memory:".to_string();
        config.password.clear();
        config.database = None;
        state.configs.write().await.insert(config.id.clone(), config);
        let pool = crate::db::sqlite::connect_path(":memory:").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert("conn".to_string(), super::PoolKind::Sqlite(pool));
            })
            .await;
        let mut attempts = 0;
        let quarantine = "Agent RPC error (-1): connection lost\nDBX_AGENT_ERROR_DATA:{\"category\":\"connection\",\"sessionDisposition\":\"quarantine\"}";

        let result = super::retry_metadata_connection_for_session(&state, "conn", None, None, || {
            attempts += 1;
            async { Err::<(), _>(quarantine.to_string()) }
        })
        .await;

        assert_eq!(result.unwrap_err(), quarantine);
        assert_eq!(attempts, 2);
        assert!(state.pool_handle("conn").await.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn table_ddl_timeout_detaches_metadata_pool_without_replay() {
        let dir = std::env::temp_dir().join(format!("dbx-schema-table-ddl-timeout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script_path = dir.join("table-ddl-timeout-agent.py");
        let call_count_path = dir.join("table-ddl-call-count");
        let call_count = serde_json::to_string(&call_count_path.to_string_lossy()).unwrap();
        std::fs::write(
            &script_path,
            format!(
                r#"import json, pathlib, sys
call_count = pathlib.Path({call_count})
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
        response = {{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}
    elif req['method'] in ('validate_session', 'validate_connection'):
        response = {{'jsonrpc': '2.0', 'id': req['id'], 'result': {{}}}}
    else:
        previous = int(call_count.read_text()) if call_count.exists() else 0
        call_count.write_text(str(previous + 1))
        response = {{
            'jsonrpc': '2.0',
            'id': req['id'],
            'error': {{
                'code': -1,
                'message': 'metadata timed out',
                'data': {{
                    'category': 'timeout',
                    'retryable': False,
                    'sessionDisposition': 'quarantine',
                    'stage': 'execute'
                }}
            }}
        }}
    print(json.dumps(response), flush=True)
"#
            ),
        )
        .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new(python)
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let client =
            crate::db::agent_driver::AgentDriverClient::shared_session(runtime.clone(), "metadata-session".to_string());
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = crate::connection::AppState::new(storage);
        let mut config = test_connection_config(DatabaseType::Dameng);
        config.id = "conn".to_string();
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = "conn:analytics:role:metadata";
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.to_string(), super::PoolKind::agent(client));
            })
            .await;

        let error = super::get_table_ddl_core(&state, "conn", "analytics", "APP", "EVENTS", None).await.unwrap_err();

        assert_eq!(
            crate::db::agent_driver::try_agent_error_from_legacy(&error).and_then(|error| error.category()),
            Some(crate::db::agent_driver::AgentErrorCategory::Timeout)
        );
        assert_eq!(std::fs::read_to_string(call_count_path).unwrap(), "1");
        assert!(state.pool_handle(pool_key).await.is_none());
        runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn visible_schema_filter_only_applies_when_requested() {
        let mut config = test_connection_config(DatabaseType::Oracle);
        config.visible_schemas =
            Some(HashMap::from([("ORCLPDB1".to_string(), vec!["APP".to_string(), "REPORTING".to_string()])]));

        assert_eq!(visible_schema_filter(Some(&config), "ORCLPDB1", false), None);
        assert_eq!(
            visible_schema_filter(Some(&config), "ORCLPDB1", true),
            Some(vec!["APP".to_string(), "REPORTING".to_string()])
        );
        assert_eq!(visible_schema_filter(Some(&config), "OTHER", true), None);
    }

    #[test]
    fn default_oracle_agent_config_excludes_legacy_profiles() {
        let mut config = test_connection_config(DatabaseType::Oracle);
        assert!(super::is_default_oracle_agent_config(&config));

        config.driver_profile = Some("oracle".to_string());
        assert!(super::is_default_oracle_agent_config(&config));

        config.driver_profile = Some("oracle-legacy".to_string());
        assert!(!super::is_default_oracle_agent_config(&config));

        config.driver_profile = Some("oracle-10g".to_string());
        assert!(!super::is_default_oracle_agent_config(&config));
    }

    #[test]
    fn oracle_metadata_object_source_is_limited_to_supported_kinds() {
        let oracle = test_connection_config(DatabaseType::Oracle);
        let postgres = test_connection_config(DatabaseType::Postgres);

        for object_type in
            [db::ObjectSourceKind::Sequence, db::ObjectSourceKind::Package, db::ObjectSourceKind::PackageBody]
        {
            assert!(super::uses_oracle_metadata_object_source(Some(&oracle), &object_type));
        }
        assert!(!super::uses_oracle_metadata_object_source(Some(&postgres), &db::ObjectSourceKind::Sequence,));
        assert!(!super::uses_oracle_metadata_object_source(Some(&oracle), &db::ObjectSourceKind::View,));
    }

    #[test]
    fn agent_table_paging_supports_cache_tdengine_and_default_oracle() {
        let mut cache = test_connection_config(DatabaseType::Iris);
        assert!(!super::supports_agent_table_paging(&cache));
        cache.driver_profile = Some("cache".to_string());
        assert!(super::supports_agent_table_paging(&cache));
        cache.driver_profile = Some("CACHE".to_string());
        assert!(super::supports_agent_table_paging(&cache));
        assert!(super::supports_agent_table_paging(&test_connection_config(DatabaseType::Tdengine)));
        assert!(super::supports_agent_table_paging(&test_connection_config(DatabaseType::Oracle)));
        assert!(!super::supports_agent_table_paging(&test_connection_config(DatabaseType::Dameng)));

        let mut legacy_oracle = test_connection_config(DatabaseType::Oracle);
        legacy_oracle.driver_profile = Some("oracle-legacy".to_string());
        assert!(!super::supports_agent_table_paging(&legacy_oracle));
    }

    #[test]
    fn detects_opengauss_constraint_profiles_without_gaussdb() {
        assert!(super::is_opengauss_constraint_config(&test_connection_config(DatabaseType::OpenGauss)));
        assert!(!super::is_opengauss_constraint_config(&test_connection_config(DatabaseType::Gaussdb)));
        assert!(!super::is_opengauss_constraint_config(&test_connection_config(DatabaseType::Postgres)));

        let mut profiled_postgres = test_connection_config(DatabaseType::Postgres);
        profiled_postgres.driver_profile = Some("opengauss".to_string());
        assert!(super::is_opengauss_constraint_config(&profiled_postgres));

        profiled_postgres.driver_profile = Some("gaussdb".to_string());
        assert!(!super::is_opengauss_constraint_config(&profiled_postgres));
    }

    #[test]
    fn detects_opengauss_sequence_compatibility_profiles() {
        assert!(super::is_opengauss_family_config(&test_connection_config(DatabaseType::OpenGauss)));
        assert!(super::is_opengauss_family_config(&test_connection_config(DatabaseType::Gaussdb)));
        assert!(!super::is_opengauss_family_config(&test_connection_config(DatabaseType::Postgres)));

        let mut profiled_postgres = test_connection_config(DatabaseType::Postgres);
        profiled_postgres.driver_profile = Some("opengauss".to_string());
        assert!(super::is_opengauss_family_config(&profiled_postgres));

        profiled_postgres.driver_profile = Some("gaussdb".to_string());
        assert!(super::is_opengauss_family_config(&profiled_postgres));
    }

    #[test]
    fn hologres_ddl_only_routes_identified_servers_and_display_requests() {
        let mut config = test_connection_config(DatabaseType::Postgres);
        let display = super::TableDdlOptions::DISPLAY;
        assert!(!super::use_hologres_display_ddl(&config, &display));
        for (name, version, expected) in [
            ("PostgreSQL", "PostgreSQL 16.4", false),
            ("Hologres", "11.3", true),
            ("PostgreSQL", "PostgreSQL 11.3 (Hologres 2.1.18)", true),
        ] {
            config.database_info = Some(DatabaseConnectionInfo {
                product_name: Some(name.to_string()),
                product_version: Some(version.to_string()),
                ..Default::default()
            });
            assert_eq!(super::use_hologres_display_ddl(&config, &display), expected);
            assert!(!super::use_hologres_display_ddl(&config, &super::TableDdlOptions::EXPORT));
            assert!(!super::use_hologres_display_ddl(&config, &super::TableDdlOptions::TRANSFER));
            assert!(!super::use_hologres_display_ddl(&config, &super::TableDdlOptions::SINGLE_RELATION));
        }
        config.db_type = DatabaseType::Redshift;
        assert!(!super::use_hologres_display_ddl(&config, &display));
    }

    #[test]
    fn hologres_display_explains_unavailable_or_empty_scripts_without_hiding_the_cause() {
        for (result, reason) in [
            (Err("function does not exist".to_string()), "function does not exist"),
            (Ok(None), "empty definition"),
            (Ok(Some("  ".to_string())), "empty definition"),
        ] {
            let error = super::hologres_display_definition(result).unwrap_err();
            assert!(error.contains(reason) && error.contains("hg_toolkit"));
        }
        let ddl = "CREATE TABLE t (n int);";
        assert_eq!(super::hologres_display_definition(Ok(Some(ddl.to_string()))).unwrap(), ddl);
    }

    #[test]
    fn hologres_display_preserves_generic_ddl_and_reports_native_failure() {
        let cause =
            super::hologres_display_definition(Err("permission denied\r\nfor hg_dump_script".to_string())).unwrap_err();
        let generic = "CREATE TABLE t (n int);";
        let ddl = super::hologres_display_fallback(&cause, Ok(generic.to_string())).unwrap();
        assert!(ddl.starts_with("-- ") && ddl.ends_with(generic));
        assert!(ddl.contains("permission denied  for hg_dump_script") && ddl.contains("hg_toolkit"));
        assert!(ddl.contains("may omit Hologres physical table properties"));
        let error =
            super::hologres_display_fallback(&cause, Err("table metadata unavailable".to_string())).unwrap_err();
        assert!(error.contains("permission denied") && error.contains("table metadata unavailable"));
    }

    #[test]
    fn hologres_ddl_encodes_a_single_qualified_relation_argument() {
        assert_eq!(super::hologres_ddl_target("sales", "Orders"), r#""sales"."Orders""#);
        assert_eq!(super::hologres_ddl_target("a.b", "O'Brien"), r#""a.b"."O'Brien""#);
        assert_eq!(super::hologres_ddl_target("", "a\"b"), r#""a""b""#);
    }

    #[test]
    fn native_postgres_ddl_includes_polardb_but_not_other_protocol_variants() {
        let mut config = test_connection_config(DatabaseType::Postgres);
        for profile in [None, Some("postgres"), Some("polardb-postgres")] {
            config.driver_profile = profile.map(str::to_string);
            assert!(super::is_native_postgres_config(&config), "{profile:?}");
        }
        for profile in ["cloudberry", "cockroachdb", "greenplum", "redshift", "polardb", "unknown"] {
            config.driver_profile = Some(profile.into());
            assert!(!super::is_native_postgres_config(&config), "{profile}");
        }
        config.db_type = DatabaseType::Mysql;
        config.driver_profile = Some("polardb-postgres".into());
        assert!(!super::is_native_postgres_config(&config));
    }

    #[test]
    fn database_metadata_limits_shared_comments_to_verified_postgres_families() {
        for (db_type, profile, expected) in [
            (DatabaseType::Postgres, None, true),
            (DatabaseType::Postgres, Some("postgres"), true),
            (DatabaseType::Postgres, Some("polardb-postgres"), true),
            (DatabaseType::Postgres, Some("opengauss"), true),
            (DatabaseType::Postgres, Some("gaussdb"), true),
            (DatabaseType::OpenGauss, None, true),
            (DatabaseType::OpenGauss, Some("opengauss"), true),
            (DatabaseType::Gaussdb, None, true),
            (DatabaseType::Gaussdb, Some("gaussdb"), true),
            (DatabaseType::Postgres, Some("cockroachdb"), false),
            (DatabaseType::Postgres, Some("redshift"), false),
            (DatabaseType::Postgres, Some("questdb"), false),
            (DatabaseType::Postgres, Some("cloudberry"), false),
            (DatabaseType::Postgres, Some("kwdb"), false),
            (DatabaseType::Postgres, Some("unknown"), false),
            (DatabaseType::Redshift, None, false),
            (DatabaseType::Questdb, None, false),
            (DatabaseType::Kwdb, None, false),
            (DatabaseType::Mysql, None, false),
        ] {
            let mut config = test_connection_config(db_type);
            config.driver_profile = profile.map(str::to_string);
            assert_eq!(
                super::uses_shared_database_comments(&config),
                expected,
                "unexpected shared comment support for {db_type:?} / {profile:?}"
            );
        }
    }

    #[test]
    fn agent_paging_detection_avoids_double_offset_only_when_page_sized() {
        assert!(super::agent_paging_likely_applied(true, Some(500), 500));
        assert!(super::agent_paging_likely_applied(true, Some(500), 120));
        assert!(!super::agent_paging_likely_applied(true, Some(500), 501));
        assert!(!super::agent_paging_likely_applied(false, Some(500), 120));
        assert!(!super::agent_paging_likely_applied(true, None, 120));
    }

    #[test]
    fn external_driver_paging_detection_avoids_double_offset_for_jdbc_only() {
        assert!(super::external_driver_paging_likely_applied("jdbc", Some(500), 500));
        assert!(super::external_driver_paging_likely_applied("jdbc", Some(500), 120));
        assert!(!super::external_driver_paging_likely_applied("jdbc", Some(500), 501));
        assert!(!super::external_driver_paging_likely_applied("jdbc", None, 120));
        assert!(!super::external_driver_paging_likely_applied("other", Some(500), 120));
    }

    #[test]
    fn filter_visible_schema_names_preserves_database_order() {
        let schemas = vec!["APP".to_string(), "SYS".to_string(), "REPORTING".to_string()];
        let visible = vec!["REPORTING".to_string(), "APP".to_string()];

        assert_eq!(filter_visible_schema_names(schemas, Some(&visible)), vec!["APP", "REPORTING"]);
    }

    fn test_table_info(name: &str) -> super::db::TableInfo {
        super::db::TableInfo {
            name: name.to_string(),
            table_type: "BASE TABLE".to_string(),
            valid: None,
            comment: None,
            parent_schema: None,
            parent_name: None,
        }
    }

    #[cfg(feature = "mq-admin")]
    #[test]
    fn message_queue_topics_are_exposed_as_table_metadata() {
        let tables = super::message_queue_topic_tables(vec![crate::mq::TopicInfo {
            name: "orders".to_string(),
            short_name: "orders".to_string(),
            partitioned: true,
            partitions: Some(3),
            persistent: true,
            internal: false,
            message_type: None,
            namespace: Some("default".to_string()),
            message_count: None,
            messages_ready: None,
            messages_unacked: None,
            ..Default::default()
        }]);

        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].name, "orders");
        assert_eq!(tables[0].table_type, "TOPIC");
        assert_eq!(tables[0].parent_schema.as_deref(), Some("default"));
    }

    fn test_object_info(name: &str, object_type: &str) -> super::db::ObjectInfo {
        super::db::ObjectInfo {
            name: name.to_string(),
            object_type: object_type.to_string(),
            schema: Some("app".to_string()),
            valid: None,
            signature: None,
            custom_type_kind: None,
            has_members: None,
            comment: None,
            created_at: None,
            updated_at: None,
            parent_schema: None,
            parent_name: None,
            trigger: None,
            xugu_type_members_expandable: None,
        }
    }

    fn test_database_info(name: &str) -> super::db::DatabaseInfo {
        super::db::DatabaseInfo { name: name.to_string(), ..Default::default() }
    }

    #[test]
    fn manticoresearch_database_list_filters_mysql_system_databases() {
        let databases = vec![
            test_database_info("Manticore"),
            test_database_info("information_schema"),
            test_database_info("mysql"),
            test_database_info("performance_schema"),
            test_database_info("sys"),
        ];
        let config = test_connection_config(DatabaseType::ManticoreSearch);

        let filtered = filter_mysql_system_databases_for_config(databases, Some(&config));

        assert_eq!(filtered.into_iter().map(|database| database.name).collect::<Vec<_>>(), vec!["Manticore"]);
    }

    #[test]
    fn manticoresearch_show_metadata_uses_unqualified_table_names() {
        let config = test_connection_config(DatabaseType::ManticoreSearch);

        assert_eq!(super::mysql_show_metadata_database_for_config(Some(&config), "Manticore"), "");
    }

    #[test]
    fn doris_show_metadata_keeps_database_qualifier() {
        let config = test_connection_config(DatabaseType::Doris);

        assert_eq!(super::mysql_show_metadata_database_for_config(Some(&config), "analytics"), "analytics");
    }

    #[test]
    fn doris_show_metadata_resolves_effective_database_like_plain_mysql() {
        // A qualified `db.table` reference in a MySQL-family dialect puts the
        // database in the `schema` parameter (two-part names), so the
        // Doris/StarRocks show-metadata column branch must resolve its
        // effective database with `mysql_table_metadata_catalog` — schema
        // first, database fallback — exactly like the plain MySQL branch.
        // Otherwise an empty (or different) tab/execution database sends the
        // column lookup to the wrong namespace and column comments are lost
        // (fixes #6590).
        assert_eq!(super::mysql_table_metadata_catalog("", "analytics"), "analytics");
        assert_eq!(super::mysql_table_metadata_catalog("default_db", "analytics"), "analytics");
        assert_eq!(super::mysql_table_metadata_catalog("analytics", ""), "analytics");
        assert_eq!(super::mysql_table_metadata_catalog("", ""), "");
    }

    #[test]
    fn doris_database_list_keeps_system_databases() {
        let databases = vec![test_database_info("information_schema"), test_database_info("analytics")];
        let config = test_connection_config(DatabaseType::Doris);

        let filtered = filter_mysql_system_databases_for_config(databases, Some(&config));

        assert_eq!(
            filtered.into_iter().map(|database| database.name).collect::<Vec<_>>(),
            vec!["information_schema", "analytics"]
        );
    }

    #[test]
    fn filter_table_infos_applies_filter_offset_and_limit() {
        let tables = vec![
            test_table_info("alpha"),
            test_table_info("audit_log"),
            test_table_info("audit_record"),
            test_table_info("users"),
        ];

        let filtered = filter_table_infos(tables, Some("audit"), Some(1), Some(1), None, None);

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "audit_record");
    }

    #[test]
    fn shardingsphere_proxy_marker_is_ascii_case_insensitive_and_exact() {
        assert!(super::is_shardingsphere_proxy_version("5.7.22-ShardingSphere-Proxy 5.5.2"));
        assert!(super::is_shardingsphere_proxy_version("8.0.27-ShardingSphere-Proxy 5.5.2"));
        assert!(super::is_shardingsphere_proxy_version("8.0.36-SHARDINGSPHERE-PROXY 5.5.2"));
        assert!(!super::is_shardingsphere_proxy_version("8.0.36-ShardingSphere Proxy 5.5.2"));
        assert!(!super::is_shardingsphere_proxy_version("8.0.36-MySQL Community Server"));
    }

    #[test]
    fn mycat_marker_is_ascii_case_insensitive_and_exact() {
        assert!(super::is_mycat_version("5.6.29-mycat-1.6-RELEASE-20161028204710"));
        assert!(super::is_mycat_version("5.6.29-mycat-1.6.7.6"));
        assert!(super::is_mycat_version("5.7.22-MYCAT-1.6-RELEASE"));
        assert!(!super::is_mycat_version("8.0.36-MySQL Community Server"));
    }

    #[test]
    fn mysql_table_list_source_uses_only_saved_shardingsphere_version() {
        let mut config = test_connection_config(DatabaseType::Mysql);
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::InformationSchema);

        config.database_info = Some(DatabaseConnectionInfo {
            product_version: Some("5.7.22-ShardingSphere-Proxy 5.5.2".to_string()),
            ..DatabaseConnectionInfo::default()
        });
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::ShowFullTables);

        config.database_info.as_mut().unwrap().product_version = Some("8.0.36-MySQL Community Server".to_string());
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::InformationSchema);
        assert_eq!(mysql_table_list_source_for_config(None), MysqlTableListSource::InformationSchema);
    }

    #[test]
    fn mysql_table_list_source_uses_mycat_version() {
        let mut config = test_connection_config(DatabaseType::Mysql);
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::InformationSchema);

        config.database_info = Some(DatabaseConnectionInfo {
            product_version: Some("5.6.29-mycat-1.6-RELEASE-20161028204710".to_string()),
            ..DatabaseConnectionInfo::default()
        });
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::ShowFullTables);
        assert!(super::is_mycat_config(&config));

        config.database_info = Some(DatabaseConnectionInfo {
            product_version: None,
            server_comment: Some("MyCat Server 1.6".to_string()),
            ..DatabaseConnectionInfo::default()
        });
        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::ShowFullTables);
        assert!(super::is_mycat_config(&config));
    }

    #[test]
    fn render_postgres_type_name_keeps_reserved_words_quoted() {
        // #14536 review follow-up: a type literally named `order` must not be
        // emitted bare even though it is a simple lowercase identifier.
        assert_eq!(super::render_postgres_type_name("public", "hstore", true), "hstore");
        assert_eq!(super::render_postgres_type_name("public", "mood", true), "mood");
        // %I/quote semantics: simple lowercase names stay unquoted — schema
        // qualification alone already bypasses the search path.
        assert_eq!(super::render_postgres_type_name("dbx_custom", "mood", false), "dbx_custom.mood");
        assert_eq!(super::render_postgres_type_name("dbx_custom", "Mood", false), "dbx_custom.\"Mood\"");
        assert_eq!(super::render_postgres_type_name("public", "order", true), "public.\"order\"");
        assert!(!crate::sql_dialect::is_simple_lower_identifier("with space"));
    }

    #[test]
    fn mysql_lightweight_comment_support_follows_the_data_dictionary() {
        // MySQL 8+ resolves TABLE_COMMENT in the data dictionary: cheap in the light list.
        for version in ["8.0.43", "8.0.36-MySQL Community Server", " 8.0.40", "8.0.11-TiDB-v7.5.1"] {
            assert!(super::mysql_lightweight_comment_supported(Some(version)), "{version} must keep comments");
        }
        // 5.x-era servers open every table for the comment, and MariaDB/proxy forks
        // inherit that cost: comments stay lazy there.
        for version in [
            "5.5.40-36.1-log",
            "5.7.42",
            "10.11.6-MariaDB",
            "5.6.29-mycat-1.6",
            "8.0.36-MySQL Community Server - ShardingSphere-Proxy 5.5.2",
        ] {
            assert!(!super::mysql_lightweight_comment_supported(Some(version)), "{version} must stay lazy");
        }
        // Unknown or malformed versions fail closed to the lazy comment.
        for version in [None, Some(""), Some("garbage"), Some(".5")] {
            assert!(!super::mysql_lightweight_comment_supported(version), "{version:?} must stay lazy");
        }
    }

    #[test]
    fn tdsql_profile_uses_logical_show_full_tables_source() {
        let mut config = test_connection_config(DatabaseType::Mysql);
        config.driver_profile = Some("TDSQL".to_string());

        assert_eq!(mysql_table_list_source_for_config(Some(&config)), MysqlTableListSource::ShowFullTables);
    }

    #[test]
    fn shardingsphere_logical_tables_keep_local_constraints() {
        let tables = vec![
            test_table_info("normal_table"),
            test_table_info("t_order"),
            test_table_info("t_order_archive"),
            super::db::TableInfo {
                name: "t_order_view".to_string(),
                table_type: "VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            test_table_info("t_user"),
        ];
        let table_types = vec!["TABLE".to_string()];
        let name_filter =
            TableNameFilter { include_patterns: vec!["t_%".to_string()], exclude_patterns: vec!["%user%".to_string()] };

        let filtered =
            filter_table_infos(tables, Some("order"), Some(1), Some(1), Some(&table_types), Some(&name_filter));

        assert_eq!(filtered.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["t_order_archive"]);
    }

    #[test]
    fn mongodb_agent_collection_listing_only_applies_to_mongodb() {
        let mongodb = test_connection_config(DatabaseType::MongoDb);
        let postgres = test_connection_config(DatabaseType::Postgres);

        assert!(uses_mongodb_agent_collection_listing(Some(&mongodb)));
        assert!(!uses_mongodb_agent_collection_listing(Some(&postgres)));
        assert!(!uses_mongodb_agent_collection_listing(None));
    }

    #[test]
    fn mongodb_agent_collections_preserve_table_list_constraints() {
        let collection_types = vec!["COLLECTION".to_string()];
        let names = vec!["audit_log".to_string(), "users".to_string(), "audit_record".to_string()];

        let filtered = filter_mongodb_agent_collections(
            names.clone(),
            Some("audit"),
            Some(1),
            Some(1),
            Some(&collection_types),
            None,
        );

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "audit_record");
        assert_eq!(filtered[0].table_type, "COLLECTION");

        let table_types = vec!["TABLE".to_string()];
        let filtered = filter_mongodb_agent_collections(names, None, None, None, Some(&table_types), None);

        assert!(filtered.is_empty());
    }

    #[test]
    fn filter_table_infos_matches_fuzzy_subsequences() {
        let tables = vec![test_table_info("system_user"), test_table_info("user_order"), test_table_info("alpha")];

        let system_user = filter_table_infos(tables.clone(), Some("sysu"), None, None, None, None);
        assert_eq!(system_user.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["system_user"]);

        let user_order = filter_table_infos(tables, Some("uo"), None, None, None, None);
        assert_eq!(user_order.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["user_order"]);
    }

    #[test]
    fn filter_table_infos_matches_comments() {
        let mut orders = test_table_info("orders");
        orders.comment = Some("sales archive".to_string());
        let mut profile = test_table_info("profile");
        profile.comment = Some("customer account data".to_string());
        let tables = vec![orders, profile, test_table_info("logs")];

        let filtered = filter_table_infos(tables, Some("account"), None, None, None, None);

        assert_eq!(filtered.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["profile"]);
    }

    #[test]
    fn filter_table_infos_skips_fuzzy_for_single_character_filters() {
        let tables = vec![test_table_info("orders"), test_table_info("user_order")];

        let filtered = filter_table_infos(tables, Some("u"), None, None, None, None);

        assert_eq!(filtered.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["user_order"]);
    }

    #[test]
    fn filter_table_infos_keeps_special_filter_characters_literal() {
        let tables = vec![test_table_info("user_%"), test_table_info("user_account"), test_table_info("userXpercent")];

        let filtered = filter_table_infos(tables, Some("user_%"), None, None, None, None);

        assert_eq!(filtered.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["user_%"]);
    }

    #[test]
    fn table_name_filter_uses_sql_like_without_fuzzy_subsequence() {
        let filter = TableNameFilter {
            include_patterns: vec!["ads_cp%".to_string()],
            exclude_patterns: vec!["%_bak".to_string()],
        };

        assert!(table_name_filter_matches("ads_cp_report", Some(&filter)));
        assert!(!table_name_filter_matches("ads_180d_creator_detail_report_di", Some(&filter)));
        assert!(!table_name_filter_matches("ads_cp_report_bak", Some(&filter)));
    }

    #[test]
    fn table_name_filter_supports_escaped_like_wildcards() {
        let filter = TableNameFilter { include_patterns: vec![r"order\_%".to_string()], exclude_patterns: vec![] };

        assert!(table_name_filter_matches("order_items", Some(&filter)));
        assert!(!table_name_filter_matches("orderXitems", Some(&filter)));
    }

    #[test]
    fn table_name_filter_handles_adversarial_failing_like_pattern() {
        let filter = TableNameFilter { include_patterns: vec!["%a".repeat(128)], exclude_patterns: vec![] };

        assert!(!table_name_filter_matches(&"a".repeat(127), Some(&filter)));
    }

    #[test]
    fn filter_table_infos_filters_object_type_before_offset_and_limit() {
        let tables = vec![
            test_table_info("orders"),
            super::db::TableInfo {
                name: "active_orders".to_string(),
                table_type: "VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            test_table_info("users"),
            super::db::TableInfo {
                name: "active_users".to_string(),
                table_type: "VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
        ];
        let object_types = vec!["VIEW".to_string()];

        let filtered = filter_table_infos(tables, None, Some(1), Some(1), Some(&object_types), None);

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "active_users");
    }

    #[test]
    fn filter_table_infos_pages_starrocks_materialized_views_independently() {
        let tables = vec![
            test_table_info("orders"),
            super::db::TableInfo {
                name: "orders_view".to_string(),
                table_type: "VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            super::db::TableInfo {
                name: "daily_orders_mv".to_string(),
                table_type: "MATERIALIZED_VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            super::db::TableInfo {
                name: "monthly_orders_mv".to_string(),
                table_type: "MATERIALIZED_VIEW".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
        ];
        let object_types = vec!["MATERIALIZED_VIEW".to_string()];

        let filtered = filter_table_infos(tables, Some("orders"), Some(1), Some(1), Some(&object_types), None);

        assert_eq!(filtered.into_iter().map(|table| table.name).collect::<Vec<_>>(), vec!["monthly_orders_mv"]);
    }

    #[test]
    fn mysql_browser_only_retries_the_admin_connection_restriction() {
        assert!(db::mysql::is_admin_database_rejection(
            "Server error: ERROR 1314 (HY000): Only <CREATE DATABASE> or <SHOW DATABASES> are allowed through ADMIN database connection."
        ));
        for error in [
            "ERROR 1314 (HY000): statement is not allowed in stored procedures",
            "ERROR 1044 (42000): Access denied",
            "timed out",
        ] {
            assert!(!db::mysql::is_admin_database_rejection(error));
        }
    }

    #[test]
    fn mysql_browser_loading_policy_excludes_other_dialects_and_proxies() {
        assert!(super::is_native_mysql_browser_config(&test_connection_config(DatabaseType::Mysql)));
        for profile in ["", " ", "mysql", " MYSQL "] {
            let mut config = test_connection_config(DatabaseType::Mysql);
            config.driver_profile = Some(profile.to_string());
            assert!(super::is_native_mysql_browser_config(&config));
        }
        for dialect in [DatabaseType::Postgres, DatabaseType::OceanbaseOracle, DatabaseType::Jdbc] {
            assert!(!super::is_native_mysql_browser_config(&test_connection_config(dialect)));
        }
        for profile in ["mariadb", "tidb", "dolt", "oceanbase-mysql", "starrocks", "doris"] {
            let mut config = test_connection_config(DatabaseType::Mysql);
            config.driver_profile = Some(profile.to_string());
            assert!(!super::is_native_mysql_browser_config(&config));
        }
        let mut proxy = test_connection_config(DatabaseType::Mysql);
        proxy.database_info = Some(DatabaseConnectionInfo {
            product_version: Some("5.6.29-mycat-1.6".to_string()),
            ..Default::default()
        });
        assert!(!super::is_native_mysql_browser_config(&proxy));
    }

    #[test]
    fn mysql_table_partitions_policy_allows_native_mysql_mariadb_and_tdsql() {
        assert!(super::supports_mysql_table_partitions(&test_connection_config(DatabaseType::Mysql)));
        for profile in ["", " ", "mysql", " MYSQL ", "tdsql", "TDSQL", " tdsql "] {
            let mut config = test_connection_config(DatabaseType::Mysql);
            config.driver_profile = Some(profile.to_string());
            assert!(super::supports_mysql_table_partitions(&config), "expected partition support for {profile:?}");
        }
        for profile in ["mariadb", " MariaDB "] {
            let mut maria = test_connection_config(DatabaseType::Mysql);
            maria.driver_profile = Some(profile.to_string());
            assert!(super::supports_mysql_table_partitions(&maria));
            assert!(!super::is_native_mysql_browser_config(&maria));
            maria.db_type = DatabaseType::Jdbc;
            assert!(!super::supports_mysql_table_partitions(&maria));
        }

        // TDSQL must remain outside the lightweight browser loading path.
        let mut tdsql = test_connection_config(DatabaseType::Mysql);
        tdsql.driver_profile = Some("tdsql".to_string());
        assert!(!super::is_native_mysql_browser_config(&tdsql));

        for dialect in [DatabaseType::Postgres, DatabaseType::OceanbaseOracle, DatabaseType::Jdbc] {
            assert!(!super::supports_mysql_table_partitions(&test_connection_config(dialect)));
        }
        for profile in ["tidb", "dolt", "oceanbase-mysql", "starrocks", "doris", "selectdb"] {
            let mut config = test_connection_config(DatabaseType::Mysql);
            config.driver_profile = Some(profile.to_string());
            assert!(!super::supports_mysql_table_partitions(&config), "unexpected partition support for {profile:?}");
        }
        for (profile, version) in [
            (None, "5.6.29-mycat-1.6"),
            (None, "8.0.36-MySQL Community Server - ShardingSphere-Proxy 5.5.2"),
            (Some("mariadb"), "5.6.29-mycat-1.6"),
            (Some("mariadb"), "5.7-ShardingSphere-Proxy"),
            (Some("tdsql"), "5.6.29-mycat-1.6"),
            (Some("tdsql"), "5.7-ShardingSphere-Proxy"),
        ] {
            let mut proxy = test_connection_config(DatabaseType::Mysql);
            proxy.driver_profile = profile.map(str::to_string);
            proxy.database_info =
                Some(DatabaseConnectionInfo { product_version: Some(version.to_string()), ..Default::default() });
            assert!(!super::supports_mysql_table_partitions(&proxy), "proxy must stay excluded: {version}");
        }
    }

    #[test]
    fn filter_object_infos_applies_sql_like_name_filter() {
        let objects = vec![
            test_object_info("fn_get_user", "FUNCTION"),
            test_object_info("fn_get_role", "FUNCTION"),
            test_object_info("fn_get_role_bak", "FUNCTION"),
            test_object_info("internal_hash", "FUNCTION"),
        ];
        let object_types = vec!["FUNCTION".to_string()];
        let name_filter =
            TableNameFilter { include_patterns: vec!["FN_%".to_string()], exclude_patterns: vec!["%_BAK".to_string()] };

        let filtered = filter_object_infos(objects, None, None, None, Some(&object_types), Some(&name_filter));

        assert_eq!(
            filtered.into_iter().map(|object| object.name).collect::<Vec<_>>(),
            vec!["fn_get_user", "fn_get_role"]
        );
    }

    #[test]
    fn filter_object_infos_filters_object_type_before_offset_and_limit() {
        let objects = vec![
            test_object_info("sync_user", "PROCEDURE"),
            test_object_info("find_user", "FUNCTION"),
            test_object_info("fetch_name", "FUNCTION"),
            test_object_info("orders", "TABLE"),
        ];
        let object_types = vec!["FUNCTION".to_string()];

        let filtered = filter_object_infos(objects, Some("fn"), Some(1), Some(1), Some(&object_types), None);

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "fetch_name");
    }

    #[test]
    fn filter_object_infos_pages_starrocks_materialized_views_independently() {
        let objects = vec![
            test_object_info("orders", "TABLE"),
            test_object_info("orders_view", "VIEW"),
            test_object_info("daily_orders_mv", "MATERIALIZED_VIEW"),
            test_object_info("monthly_orders_mv", "MATERIALIZED_VIEW"),
        ];
        let object_types = vec!["MATERIALIZED_VIEW".to_string()];

        let filtered = filter_object_infos(objects, Some("orders"), Some(1), Some(1), Some(&object_types), None);

        assert_eq!(filtered.into_iter().map(|object| object.name).collect::<Vec<_>>(), vec!["monthly_orders_mv"]);
    }

    #[test]
    fn filter_object_infos_matches_comments() {
        let mut order_view = test_object_info("order_view", "VIEW");
        order_view.comment = Some("monthly revenue summary".to_string());
        let mut sync_user = test_object_info("sync_user", "PROCEDURE");
        sync_user.comment = Some("sync account records".to_string());
        let objects = vec![order_view, sync_user, test_object_info("audit_log", "TABLE")];

        let object_types = vec!["VIEW".to_string()];
        let filtered = filter_object_infos(objects, Some("revenue"), None, None, Some(&object_types), None);

        assert_eq!(filtered.into_iter().map(|object| object.name).collect::<Vec<_>>(), vec!["order_view"]);
    }

    #[test]
    fn presto_like_information_schema_sql_uses_catalog_and_schema_without_system_jdbc() {
        let sql = presto_like_information_schema_tables_sql("hive", "sales_analytics", None, None);

        assert_eq!(
            sql,
            "SELECT table_name, CASE table_type WHEN 'BASE TABLE' THEN 'TABLE' ELSE table_type END AS table_type FROM \"hive\".information_schema.tables WHERE table_schema = 'sales_analytics' AND table_type IN ('BASE TABLE', 'VIEW') ORDER BY table_type, table_name"
        );
        assert!(!sql.contains("system.jdbc.tables"));
    }

    #[test]
    fn presto_like_information_schema_sql_escapes_identifiers_and_literals() {
        let sql = presto_like_information_schema_tables_sql("hi\"ve", "sales'analytics", None, None);

        assert!(sql.contains("\"hi\"\"ve\".information_schema.tables"));
        assert!(sql.contains("table_schema = 'sales''analytics'"));
    }

    #[test]
    fn presto_like_information_schema_sql_pushes_table_filter_and_limit() {
        let sql = presto_like_information_schema_tables_sql("hive", "sales_analytics", Some("Daily_%\\"), Some(20));

        assert!(sql.contains("AND lower(table_name) LIKE 'daily\\_\\%\\\\%' ESCAPE '\\'"));
        assert!(sql.ends_with("ORDER BY table_type, table_name LIMIT 20"));
    }

    #[test]
    fn presto_like_information_schema_columns_sql_uses_catalog_information_schema() {
        let sql = presto_like_information_schema_columns_sql("hive", "sales_analytics", "daily_revenue");

        assert_eq!(
            sql,
            "SELECT column_name, data_type, is_nullable, column_default, comment FROM \"hive\".information_schema.columns WHERE table_schema = 'sales_analytics' AND table_name = 'daily_revenue' ORDER BY ordinal_position"
        );
        assert!(!sql.contains("system.jdbc.columns"));
    }

    #[test]
    fn presto_like_information_schema_columns_sql_escapes_identifiers_and_literals() {
        let sql = presto_like_information_schema_columns_sql("hi\"ve", "sales'analytics", "daily'revenue");

        assert!(sql.contains("\"hi\"\"ve\".information_schema.columns"));
        assert!(sql.contains("table_schema = 'sales''analytics'"));
        assert!(sql.contains("table_name = 'daily''revenue'"));
    }

    #[test]
    fn presto_like_tables_from_query_result_normalizes_base_table_type() {
        let result = super::db::QueryResult {
            columns: vec!["table_name".to_string(), "table_type".to_string()],
            column_types: vec![],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![serde_json::json!("daily_revenue"), serde_json::json!("BASE TABLE")],
                vec![serde_json::json!("revenue_view"), serde_json::json!("VIEW")],
            ],
            affected_rows: 0,
            execution_time_ms: 1,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let tables = presto_like_tables_from_query_result(&result);

        assert_eq!(tables[0].name, "daily_revenue");
        assert_eq!(tables[0].table_type, "TABLE");
        assert_eq!(tables[1].name, "revenue_view");
        assert_eq!(tables[1].table_type, "VIEW");
        assert_eq!(normalize_information_schema_table_type("MATERIALIZED VIEW"), "MATERIALIZED_VIEW");
    }

    #[test]
    fn presto_like_columns_from_query_result_maps_column_metadata() {
        let result = super::db::QueryResult {
            columns: vec![
                "column_name".to_string(),
                "data_type".to_string(),
                "is_nullable".to_string(),
                "column_default".to_string(),
                "comment".to_string(),
            ],
            column_types: vec![],
            deferred_large_value_cells: Vec::new(),
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![
                    serde_json::json!("amount"),
                    serde_json::json!("decimal(12,2)"),
                    serde_json::json!("NO"),
                    serde_json::Value::Null,
                    serde_json::json!("daily amount"),
                ],
                vec![
                    serde_json::json!("code"),
                    serde_json::json!("varchar(64)"),
                    serde_json::json!("YES"),
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                ],
            ],
            affected_rows: 0,
            execution_time_ms: 1,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let columns = presto_like_columns_from_query_result(&result);

        assert_eq!(columns[0].name, "amount");
        assert_eq!(columns[0].data_type, "decimal(12,2)");
        assert!(!columns[0].is_nullable);
        assert_eq!(columns[0].comment.as_deref(), Some("daily amount"));
        assert_eq!(columns[0].numeric_precision, Some(12));
        assert_eq!(columns[0].numeric_scale, Some(2));
        assert_eq!(columns[0].character_maximum_length, None);
        assert!(!columns[0].is_primary_key);
        assert_eq!(columns[1].name, "code");
        assert!(columns[1].is_nullable);
        assert_eq!(columns[1].numeric_precision, None);
        assert_eq!(columns[1].numeric_scale, None);
        assert_eq!(columns[1].character_maximum_length, Some(64));
    }

    #[test]
    fn routine_completion_wire_distinguishes_legacy_agents_from_empty_searches() {
        let legacy: super::AgentCompletionAssistantResponse = serde_json::from_value(serde_json::json!({
            "candidates": [], "incomplete": false, "fallback_used": false
        }))
        .unwrap();
        assert!(!legacy.routine_search_supported);
        let current: super::AgentCompletionAssistantResponse = serde_json::from_value(serde_json::json!({
            "candidates": [], "incomplete": false, "fallback_used": false, "routine_search_supported": true
        }))
        .unwrap();
        assert!(current.routine_search_supported);
        assert!(current.response.candidates.is_empty());
        assert!(!current.response.incomplete);
    }

    #[test]
    fn package_completion_wire_preserves_overload_identity_and_unknown_signatures() {
        let wire = serde_json::json!({
            "candidates": [
                {"name":"RUN", "kind":"procedure", "schema":"APP", "parent_schema":"APP", "parent_name":"PKG", "signature":"", "routine_id":"3:APP:101:1"},
                {"name":"RUN", "kind":"function", "schema":"APP", "parent_schema":"APP", "parent_name":"PKG", "signature":null, "routine_id":"3:APP:101:2", "data_type":"NUMBER"}
            ], "incomplete":false, "fallback_used":false, "routine_search_supported":true
        });
        let response: super::AgentCompletionAssistantResponse = serde_json::from_value(wire).unwrap();
        let result = serde_json::to_value(response.response).unwrap();
        assert_eq!(result["candidates"][0]["signature"], "");
        assert!(result["candidates"][1]["signature"].is_null());
        assert_eq!(result["candidates"][0]["routine_id"], "3:APP:101:1");
        assert_eq!(result["candidates"][1]["routine_id"], "3:APP:101:2");
        assert_eq!(result["candidates"][1]["data_type"], "NUMBER");
    }

    #[test]
    fn detects_unsupported_agent_completion_assistant_errors() {
        assert!(super::is_agent_completion_assistant_unsupported(
            "Agent RPC error (-1): Unknown method: completion_assistant_search_v1"
        ));
        assert!(super::is_agent_completion_assistant_unsupported(
            "Agent RPC error (-1): unknown method: completion_assistant_search_v1"
        ));
        assert!(super::is_agent_completion_assistant_unsupported(
            "Agent RPC error (-1): Completion assistant search is not supported by this agent"
        ));
        assert!(!super::is_agent_completion_assistant_unsupported("Agent RPC error (-1): Connection failed"));
    }

    #[test]
    fn detects_unsupported_agent_partition_method_errors() {
        assert!(super::is_agent_partition_method_unsupported(
            "Agent RPC error (-1): unknown method: get_table_partitioning",
            "get_table_partitioning",
        ));
        assert!(super::is_agent_partition_method_unsupported(
            "Agent RPC error (-32601): Method not found: get_table_partition_status",
            "get_table_partition_status",
        ));
        // A different method in the same error must not match.
        assert!(!super::is_agent_partition_method_unsupported(
            "Agent RPC error (-1): unknown method: get_table_partitioning",
            "get_table_partition_status",
        ));
        assert!(!super::is_agent_partition_method_unsupported(
            "Agent RPC error (-1): Connection failed",
            "get_table_partitioning",
        ));
    }

    #[test]
    fn clickhouse_metadata_prefers_schema_qualifier() {
        assert_eq!(clickhouse_metadata_database("", "testdb"), "testdb");
        assert_eq!(clickhouse_metadata_database("testdb", ""), "testdb");
        // 查询元数据流程：database 是 tab 当前库，schema 是 SQL 限定的真实库
        assert_eq!(clickhouse_metadata_database("default", "testdb"), "testdb");
    }

    #[test]
    fn deduplicates_columns_and_preserves_later_comment() {
        let columns = deduplicate_column_infos(vec![
            test_column("ID", None, false),
            test_column("ID", Some("源主键"), true),
            test_column("TFBH", Some(""), false),
            test_column("TFBH", Some("台账编号"), false),
        ]);

        assert_eq!(columns.len(), 2);
        assert_eq!(columns[0].name, "ID");
        assert_eq!(columns[0].comment.as_deref(), Some("源主键"));
        assert!(columns[0].is_primary_key);
        assert_eq!(columns[1].name, "TFBH");
        assert_eq!(columns[1].comment.as_deref(), Some("台账编号"));
    }

    #[test]
    fn postgres_like_agent_metadata_fallback_targets_pg_compatible_agents() {
        assert!(!is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Kingbase)));
        assert!(is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Highgo)));
        assert!(is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Vastbase)));
        assert!(!is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Uxdb)));
        assert!(!is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Postgres)));
        assert!(!is_agent_postgres_metadata_fallback_config(&test_connection_config(DatabaseType::Mysql)));
    }

    #[test]
    fn postgres_extension_metadata_fallback_targets_pg_compatible_agents() {
        for db_type in [DatabaseType::Highgo, DatabaseType::Vastbase] {
            assert!(agent_postgres_extension_fallback_config(Some(&test_connection_config(db_type))).is_some());
        }
        for db_type in [DatabaseType::Kingbase, DatabaseType::Uxdb, DatabaseType::Postgres, DatabaseType::Mysql] {
            assert!(agent_postgres_extension_fallback_config(Some(&test_connection_config(db_type))).is_none());
        }
        assert!(agent_postgres_extension_fallback_config(None).is_none());
    }

    #[test]
    fn agent_metadata_timeout_defaults_to_sixty_seconds_and_honors_longer_config() {
        assert_eq!(super::agent_metadata_timeout(None), Some(std::time::Duration::from_secs(60)));

        let mut config = test_connection_config(DatabaseType::Oracle);
        assert_eq!(super::agent_metadata_timeout(Some(&config)), Some(std::time::Duration::from_secs(60)));

        config.query_timeout_secs = 120;
        assert_eq!(super::agent_metadata_timeout(Some(&config)), Some(std::time::Duration::from_secs(120)));

        config.query_timeout_secs = 0;
        assert_eq!(super::agent_metadata_timeout(Some(&config)), None);
    }

    #[test]
    fn oracle_table_comment_sql_targets_single_table_and_escapes_literals() {
        let sql = oracle_table_comment_sql("APP'S", "USER'S");

        assert!(sql.contains("ALL_TAB_COMMENTS"));
        assert!(sql.contains("OWNER = 'APP''S'"));
        assert!(sql.contains("TABLE_NAME = 'USER''S'"));
        assert!(sql.contains("TABLE_TYPE IN ('TABLE', 'VIEW')"));
        assert!(!sql.contains("ALL_OBJECTS"));
    }

    #[test]
    fn tdengine_table_comment_sql_targets_one_name_and_escapes_literals() {
        let sql = tdengine_table_comment_sql("dbx's", "meter's");

        assert!(sql.contains("information_schema.ins_stables"));
        assert!(sql.contains("information_schema.ins_tables"));
        assert!(sql.contains("db_name = 'dbx''s'"));
        assert!(sql.contains("stable_name = 'meter''s'"));
        assert!(sql.contains("table_name = 'meter''s'"));
    }

    #[test]
    fn tdengine_table_comments_sql_only_queries_comments_matching_the_filter() {
        let sql = tdengine_table_comments_sql("dbx's", "s_%\\q");

        assert!(sql.contains("information_schema.ins_stables"));
        assert!(sql.contains("information_schema.ins_tables"));
        assert!(sql.contains("db_name = 'dbx''s'"));
        assert!(sql.contains("table_comment IS NOT NULL"));
        assert!(sql.contains("LOWER(table_comment) LIKE '%s%\\_%\\%%\\\\%q%'"));
        assert!(!sql.contains("LIMIT"));
    }

    #[test]
    fn tdengine_table_comment_pattern_respects_ascii_boundary() {
        let filter_49 = "a".repeat(49);
        let filter_50 = format!("{filter_49}b");
        let pattern_49 = tdengine_table_comment_like_pattern(&filter_49);
        let pattern_50 = tdengine_table_comment_like_pattern(&filter_50);

        assert_eq!(pattern_49.len(), 99);
        assert_eq!(pattern_50, pattern_49);
        assert!(pattern_50.len() <= TDENGINE_LIKE_PATTERN_MAX_BYTES);
        assert!(!metadata_name_or_comment_matches("table", Some(&filter_49), &filter_50));
    }

    #[test]
    fn tdengine_table_comment_pattern_keeps_escaped_fragments_within_limit() {
        assert_eq!(tdengine_table_comment_like_pattern("%_\\"), r"%\%%\_%\\%");

        let pattern_33 = tdengine_table_comment_like_pattern(&"%".repeat(33));
        let pattern_34 = tdengine_table_comment_like_pattern(&"%".repeat(34));
        assert_eq!(pattern_33.len(), TDENGINE_LIKE_PATTERN_MAX_BYTES);
        assert_eq!(pattern_34, pattern_33);
        assert!(pattern_34.ends_with('%'));
    }

    #[test]
    fn tdengine_table_comment_pattern_truncates_only_at_utf8_boundaries() {
        let pattern_24 = tdengine_table_comment_like_pattern(&"你".repeat(24));
        let pattern_25 = tdengine_table_comment_like_pattern(&"你".repeat(25));

        assert_eq!(pattern_24.len(), 97);
        assert_eq!(pattern_25, pattern_24);
        assert!(pattern_25.is_char_boundary(pattern_25.len()));
        assert!(pattern_25.len() <= TDENGINE_LIKE_PATTERN_MAX_BYTES);
    }

    #[test]
    fn tdengine_comment_search_uses_a_short_outer_deadline() {
        assert_eq!(TDENGINE_COMMENT_SEARCH_TIMEOUT, std::time::Duration::from_secs(5));
    }

    #[test]
    fn single_table_comment_from_query_result_returns_optional_non_blank_comment() {
        let result = db::QueryResult {
            columns: vec!["COMMENTS".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("Customer table")]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(single_table_comment_from_query_result(result).unwrap().as_deref(), Some("Customer table"));

        let empty = db::QueryResult {
            columns: vec!["COMMENTS".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("  ")]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        assert_eq!(single_table_comment_from_query_result(empty).unwrap(), None);
    }

    #[test]
    fn mysql_auto_increment_agent_metadata_is_quoted_and_lossless() {
        let sql = mysql_auto_increment_metadata_sql("sales'archive", "order'items");
        assert!(sql.contains("CAST(AUTO_INCREMENT AS CHAR) AS AUTO_INCREMENT"));
        assert!(sql.contains("TABLE_SCHEMA = 'sales''archive'"));
        assert!(sql.contains("TABLE_NAME = 'order''items'"));

        let result = db::QueryResult {
            columns: vec!["AUTO_INCREMENT".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![serde_json::json!("18446744073709551615")]],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };
        assert_eq!(
            mysql_auto_increment_from_query_result(result.clone()).unwrap().as_deref(),
            Some("18446744073709551615")
        );

        let mut null = result.clone();
        null.rows = vec![vec![serde_json::Value::Null]];
        assert_eq!(mysql_auto_increment_from_query_result(null).unwrap(), None);

        let mut out_of_range = result;
        out_of_range.rows = vec![vec![serde_json::json!("18446744073709551616")]];
        assert!(mysql_auto_increment_from_query_result(out_of_range).is_err());
    }

    #[test]
    fn oracle_table_comments_sql_targets_current_page_tables() {
        let sql = oracle_table_comments_sql("dbx_test", &["ORDERS".to_string(), "USER'S".to_string()]).unwrap();

        assert!(sql.contains("ALL_TAB_COMMENTS"));
        assert!(sql.contains("OWNER = 'DBX_TEST'"));
        assert!(sql.contains("TABLE_NAME IN ('ORDERS', 'USER''S')"));
        assert!(sql.contains("TABLE_TYPE IN ('TABLE', 'VIEW')"));
        assert!(sql.contains("COMMENTS IS NOT NULL"));
        assert_eq!(oracle_table_comments_sql("DBX_TEST", &[]), None);
    }

    #[test]
    fn table_comments_from_query_result_maps_non_blank_comments() {
        let result = db::QueryResult {
            columns: vec!["TABLE_NAME".to_string(), "COMMENTS".to_string()],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![serde_json::json!("ORDERS"), serde_json::json!("Orders table")],
                vec![serde_json::json!("PRODUCTS"), serde_json::json!(" ")],
            ],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let comments = table_comments_from_query_result(result);
        assert_eq!(comments.get("ORDERS").map(String::as_str), Some("Orders table"));
        assert!(!comments.contains_key("PRODUCTS"));
    }

    #[test]
    fn oracle_columns_sql_uses_exact_table_name_for_quoted_lowercase_tables() {
        let sql = oracle_columns_sql("DBX_TEST", "test").unwrap();

        assert!(sql.contains("ALL_TAB_COLUMNS"));
        assert!(sql.contains("ALL_COL_COMMENTS"));
        assert!(!sql.contains("SYS_CONTEXT"));
        assert!(!sql.contains("ALL_SYNONYMS"));
        assert!(!sql.contains("CONNECT BY"));
        assert!(sql.contains("c.OWNER = 'DBX_TEST'"));
        assert!(sql.contains("c.TABLE_NAME = 'test'"));
        assert!(sql.contains("cols.OWNER = c.OWNER"));
        assert!(sql.contains("cols.TABLE_NAME = c.TABLE_NAME"));
        assert!(sql.contains("cm.OWNER = c.OWNER"));
    }

    #[test]
    fn oracle_synonym_sql_resolves_private_before_public_without_hierarchical_queries() {
        let sql = oracle_synonym_target_sql("Dbx'Owner", "ORDERS_ALIAS", None, true).unwrap();

        assert!(!sql.contains("SYS_CONTEXT"));
        assert!(sql.contains("FROM ALL_SYNONYMS s"));
        assert!(sql.contains("s.OWNER IN ('Dbx''Owner', 'PUBLIC')"));
        assert!(sql.contains("CASE WHEN s.OWNER = 'Dbx''Owner' THEN 0 ELSE 1 END"));
        assert!(!sql.contains("CONNECT BY"));

        let nested_sql = oracle_synonym_target_sql("OTHER_OWNER", "ORDERS_ALIAS_2", None, false).unwrap();
        assert!(nested_sql.contains("s.OWNER = 'OTHER_OWNER'"));
        assert!(!nested_sql.contains("s.OWNER IN"));
    }

    #[test]
    fn oracle_blank_schema_requires_a_resolved_current_schema_literal() {
        assert_eq!(
            ORACLE_CURRENT_SCHEMA_SQL,
            "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS CURRENT_SCHEMA FROM DUAL"
        );
        assert!(oracle_columns_sql("", "ORDERS_ALIAS").is_err());

        let current_schema = oracle_current_schema_from_query_result(oracle_current_schema_result(
            &["current_schema"],
            vec![vec![serde_json::json!("  Mixed'Case  ")]],
        ))
        .unwrap();
        assert_eq!(current_schema, "Mixed'Case");
        let sql = oracle_columns_sql_for_resolved_owner(&current_schema, "ORDERS_ALIAS", None).unwrap();
        let synonym_sql = oracle_synonym_target_sql(&current_schema, "ORDERS_ALIAS", None, true).unwrap();

        assert!(sql.contains("c.OWNER = 'Mixed''Case'"));
        assert!(synonym_sql.contains("s.OWNER IN ('Mixed''Case', 'PUBLIC')"));
        assert!(!sql.contains("SYS_CONTEXT"));
    }

    #[test]
    fn oracle_current_schema_result_rejects_missing_empty_and_non_string_values() {
        assert!(oracle_current_schema_from_query_result(oracle_current_schema_result(
            &["OTHER"],
            vec![vec![serde_json::json!("DBX_TEST")]],
        ))
        .is_err());
        let missing_rows = oracle_current_schema_result(&["CURRENT_SCHEMA"], Vec::new());
        assert!(oracle_current_schema_from_query_result(missing_rows).is_err());
        assert!(oracle_current_schema_from_query_result(oracle_current_schema_result(
            &["CURRENT_SCHEMA"],
            vec![vec![serde_json::json!("   ")]],
        ))
        .is_err());
        assert!(oracle_current_schema_from_query_result(oracle_current_schema_result(
            &["CURRENT_SCHEMA"],
            vec![vec![serde_json::json!(11)]],
        ))
        .is_err());
    }

    #[test]
    fn oracle_synonym_resolver_follows_two_levels_and_rejects_cycles() {
        let initial =
            OracleObjectRef { owner: "DBX_TEST".to_string(), name: "ORDERS_ALIAS".to_string(), db_link: None };
        let mut resolver = OracleSynonymResolver::new(initial.owner.clone(), initial.name.clone());

        assert_eq!(resolver.current(), &initial);
        assert!(resolver.include_public_synonym());
        assert!(resolver.follow(OracleObjectRef {
            owner: "APP".to_string(),
            name: "ORDERS_ALIAS_2".to_string(),
            db_link: None
        }));
        assert!(!resolver.include_public_synonym());
        assert!(resolver.follow(OracleObjectRef {
            owner: "DATA".to_string(),
            name: "ORDERS".to_string(),
            db_link: None
        }));
        assert_eq!(resolver.current().owner, "DATA");
        assert_eq!(resolver.current().name, "ORDERS");
        assert!(!resolver.follow(initial));
    }

    #[test]
    fn oracle_columns_sql_preserves_quoted_case_synonym_names() {
        let sql = oracle_synonym_target_sql("DBX_TEST", "Order Alias", None, true).unwrap();

        assert!(sql.contains("s.SYNONYM_NAME = 'Order Alias'"));
        assert!(!sql.contains("ORDER ALIAS"));
    }

    #[test]
    fn oracle_metadata_sql_reads_remote_dictionary_through_database_link() {
        let columns_sql = oracle_columns_sql_for_resolved_owner("APP", "ORDERS", Some("sales.example")).unwrap();
        for view in ["ALL_TAB_COLUMNS", "ALL_CONS_COLUMNS", "ALL_CONSTRAINTS", "ALL_COL_COMMENTS"] {
            assert!(columns_sql.contains(&format!("{view}@SALES.EXAMPLE ")), "{view}: {columns_sql}");
        }
        assert!(columns_sql.contains("c.OWNER = 'APP'"));

        let local_synonym_sql = oracle_synonym_target_sql("APP", "ORDERS", None, true).unwrap();
        assert!(local_synonym_sql.contains("s.DB_LINK"));
        assert!(local_synonym_sql.contains("FROM ALL_SYNONYMS s"));
        assert!(!local_synonym_sql.contains("DB_LINK IS NULL"));

        let remote_synonym_sql = oracle_synonym_target_sql("APP", "ORDERS", Some("SALES"), true).unwrap();
        assert!(remote_synonym_sql.contains("FROM ALL_SYNONYMS@SALES s"));
        assert!(remote_synonym_sql.contains("s.DB_LINK IS NULL"));

        assert_eq!(oracle_database_link_user_sql("sales").unwrap(), "SELECT USERNAME FROM USER_USERS@SALES");
    }

    #[test]
    fn oracle_database_link_names_reject_sql_outside_the_link_identifier() {
        assert_eq!(oracle_database_link_name(" sales.example.com "), Some("SALES.EXAMPLE.COM".to_string()));
        assert_eq!(oracle_database_link_name("LINK_1$#"), Some("LINK_1$#".to_string()));
        for invalid in ["", "1LINK", "LINK X", "LINK;DROP", "LINK--", "\"LINK\"", "LINK.", ".LINK", "LINK@OTHER"] {
            assert_eq!(oracle_database_link_name(invalid), None, "{invalid}");
            assert!(oracle_columns_sql_for_resolved_owner("APP", "ORDERS", Some(invalid)).is_err(), "{invalid}");
        }
        assert_eq!(split_oracle_database_link("ORDERS@SALES"), Some(("ORDERS".to_string(), "SALES".to_string())));
        assert_eq!(split_oracle_database_link("ORDERS"), None);
        assert_eq!(split_oracle_database_link("@SALES"), None);
        assert_eq!(split_oracle_database_link("ORDERS@SALES X"), None);
    }

    #[test]
    fn oracle_resolver_reads_editor_database_link_names_after_the_literal_name() {
        let literal =
            OracleObjectRef { owner: "LOCAL_TAB".to_string(), name: "ORDERS@SALES".to_string(), db_link: None };
        let mut resolver = OracleSynonymResolver::new(literal.owner.clone(), literal.name.clone());
        assert_eq!(resolver.current(), &literal);
        assert!(resolver.uses_login_schema());

        assert!(resolver.retry_next_candidate());
        assert_eq!(
            resolver.current(),
            &OracleObjectRef {
                owner: "LOCAL_TAB".to_string(),
                name: "ORDERS".to_string(),
                db_link: Some("SALES".to_string())
            }
        );
        assert!(resolver.include_public_synonym());
        assert_eq!(resolver.pending_database_link_user(), None);

        assert!(resolver.retry_next_candidate());
        assert_eq!(resolver.pending_database_link_user().as_deref(), Some("SALES"));
        assert!(resolver.resolve_database_link_user("REMOTE_APP".to_string()));
        assert_eq!(resolver.current().owner, "REMOTE_APP");
        assert_eq!(resolver.pending_database_link_user(), None);
        assert!(!resolver.retry_next_candidate());

        // A link user that equals the schema already tried has nothing new to read.
        let mut same_owner = OracleSynonymResolver::new("APP".to_string(), "ORDERS@SALES".to_string());
        assert!(same_owner.retry_next_candidate());
        assert!(same_owner.retry_next_candidate());
        assert!(!same_owner.resolve_database_link_user("APP".to_string()));
        assert!(!same_owner.retry_next_candidate());

        let mut local = OracleSynonymResolver::new("APP".to_string(), "ORDERS".to_string());
        assert!(!local.uses_login_schema());
        assert!(!local.retry_next_candidate());
        assert!(local.follow(OracleObjectRef {
            owner: "APP".to_string(),
            name: "ORDERS".to_string(),
            db_link: Some("SALES".to_string())
        }));
        assert!(local.uses_login_schema());
    }

    #[test]
    fn oracle_synonym_target_follows_database_links() {
        let local = OracleObjectRef { owner: "APP".to_string(), name: "ORDERS_ALIAS".to_string(), db_link: None };
        let result = |owner: serde_json::Value, link: serde_json::Value| {
            oracle_current_schema_result(
                &["TABLE_OWNER", "TABLE_NAME", "DB_LINK"],
                vec![vec![owner, serde_json::json!("ORDERS"), link]],
            )
        };

        let remote = oracle_synonym_target_from_query_result(
            result(serde_json::json!("REMOTE_APP"), serde_json::json!("sales.example")),
            &local,
        )
        .unwrap();
        assert_eq!(remote.owner, "REMOTE_APP");
        assert_eq!(remote.db_link.as_deref(), Some("SALES.EXAMPLE"));

        // `CREATE SYNONYM s FOR t@link` leaves TABLE_OWNER empty: the link user owns the target.
        let unqualified = oracle_synonym_target_from_query_result(
            result(serde_json::Value::Null, serde_json::json!("SALES")),
            &local,
        )
        .unwrap();
        assert_eq!(unqualified.owner, "");
        assert_eq!(unqualified.db_link.as_deref(), Some("SALES"));

        assert!(oracle_synonym_target_from_query_result(
            result(serde_json::Value::Null, serde_json::Value::Null),
            &local
        )
        .is_none());
        assert!(oracle_synonym_target_from_query_result(
            result(serde_json::json!("APP"), serde_json::json!("BAD LINK")),
            &local
        )
        .is_none());

        // Synonyms read through a link stay on that link.
        let on_link = OracleObjectRef { db_link: Some("SALES".to_string()), ..local };
        let nested = oracle_synonym_target_from_query_result(
            result(serde_json::json!("DATA"), serde_json::Value::Null),
            &on_link,
        )
        .unwrap();
        assert_eq!(nested.db_link.as_deref(), Some("SALES"));

        assert_eq!(
            oracle_identifier_from_query_result(
                oracle_current_schema_result(&["username"], vec![vec![serde_json::json!(" REMOTE_APP ")]]),
                "USERNAME"
            ),
            Some("REMOTE_APP".to_string())
        );
        assert_eq!(
            oracle_identifier_from_query_result(oracle_current_schema_result(&["USERNAME"], Vec::new()), "USERNAME"),
            None
        );
    }

    #[test]
    fn oracle_synonym_target_preserves_dictionary_identifier_values() {
        let source = OracleObjectRef { owner: "DBX_TEST".to_string(), name: "ORDER_ALIAS".to_string(), db_link: None };
        let target = oracle_synonym_target_from_query_result(
            oracle_current_schema_result(
                &["table_name", "table_owner"],
                vec![vec![serde_json::json!("Order Detail"), serde_json::json!("Mixed Owner")]],
            ),
            &source,
        )
        .unwrap();

        assert_eq!(target.owner, "Mixed Owner");
        assert_eq!(target.name, "Order Detail");
    }

    #[test]
    fn oracle_synonym_resolver_enforces_maximum_depth() {
        let mut resolver = OracleSynonymResolver::new("DBX_TEST".to_string(), "ALIAS_0".to_string());
        for depth in 1..=ORACLE_SYNONYM_MAX_DEPTH {
            assert!(resolver.follow(OracleObjectRef {
                owner: "DBX_TEST".to_string(),
                name: format!("ALIAS_{depth}"),
                db_link: None
            }));
        }

        assert!(!resolver.can_follow());
        assert!(!resolver.follow(OracleObjectRef {
            owner: "DBX_TEST".to_string(),
            name: "ALIAS_TOO_DEEP".to_string(),
            db_link: None
        }));
    }

    #[test]
    fn oracle_synonym_resolver_reports_only_followed_local_targets() {
        let mut resolver = OracleSynonymResolver::new("APP".to_string(), "ORDERS".to_string());
        assert!(resolver.followed_local_target().is_none(), "a directly readable object needs no write identity");

        let base = OracleObjectRef { owner: "OWNER".to_string(), name: "ORDERS_BASE".to_string(), db_link: None };
        assert!(resolver.follow(base.clone()));
        assert_eq!(resolver.followed_local_target(), Some(&base));

        let mut remote = OracleSynonymResolver::new("APP".to_string(), "ORDERS".to_string());
        assert!(remote.follow(OracleObjectRef {
            owner: "REMOTE_APP".to_string(),
            name: "ORDERS".to_string(),
            db_link: Some("SALES".to_string()),
        }));
        assert!(remote.followed_local_target().is_none(), "a remote target is only addressable through the synonym");
    }

    #[test]
    fn oracle_object_type_prefers_materialized_view_and_view_over_table() {
        let types = |rows: &[&str]| {
            oracle_object_type_from_query_result(oracle_current_schema_result(
                &["OBJECT_TYPE"],
                rows.iter().map(|value| vec![serde_json::json!(value)]).collect(),
            ))
        };
        assert_eq!(types(&["TABLE"]).as_deref(), Some("TABLE"));
        assert_eq!(types(&["VIEW"]).as_deref(), Some("VIEW"));
        assert_eq!(types(&["TABLE", "MATERIALIZED VIEW"]).as_deref(), Some("MATERIALIZED VIEW"));
        assert_eq!(types(&[]), None);
        assert!(oracle_object_type_sql("OWNER", "O'NAME").contains("OBJECT_NAME = 'O''NAME'"));
    }

    #[test]
    fn oracle_columns_sql_first_handles_current_schema_editor_sessions() {
        assert!(should_query_oracle_columns_via_sql_first(&DatabaseType::Oracle, Some("tab-1")));
    }

    #[test]
    fn oracle_column_lookup_table_candidates_try_exact_then_uppercase_fallback() {
        assert_eq!(super::oracle_column_lookup_table_candidates("EMP"), vec!["EMP"]);
        assert_eq!(super::oracle_column_lookup_table_candidates("emp"), vec!["emp", "EMP"]);
        assert_eq!(super::oracle_column_lookup_table_candidates("MixedCase"), vec!["MixedCase", "MIXEDCASE"]);
    }

    #[test]
    fn oracle_columns_sql_first_handles_explicit_schema_editor_sessions() {
        assert!(should_query_oracle_columns_via_sql_first(&DatabaseType::Oracle, Some("tab-1")));
        assert!(!should_query_oracle_columns_via_sql_first(&DatabaseType::Oracle, None));
        assert!(!should_query_oracle_columns_via_sql_first(&DatabaseType::Oracle, Some("  ")));
        assert!(!should_query_oracle_columns_via_sql_first(&DatabaseType::Postgres, Some("tab-1")));
    }

    #[test]
    fn oracle_columns_from_query_result_maps_types_comments_and_primary_key() {
        let result = db::QueryResult {
            columns: vec![
                "COLUMN_NAME".to_string(),
                "DATA_TYPE".to_string(),
                "NULLABLE".to_string(),
                "DATA_DEFAULT".to_string(),
                "DATA_LENGTH".to_string(),
                "DATA_PRECISION".to_string(),
                "DATA_SCALE".to_string(),
                "COLUMN_ID".to_string(),
                "IS_PK".to_string(),
                "COMMENTS".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![
                    serde_json::json!("id"),
                    serde_json::json!("VARCHAR2"),
                    serde_json::json!("N"),
                    serde_json::Value::Null,
                    serde_json::json!("255"),
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                    serde_json::json!("1"),
                    serde_json::json!("1"),
                    serde_json::json!("identifier"),
                ],
                vec![
                    serde_json::json!("data"),
                    serde_json::json!("TIMESTAMP"),
                    serde_json::json!("Y"),
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                    serde_json::json!("2"),
                    serde_json::json!("0"),
                    serde_json::Value::Null,
                ],
            ],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let columns = oracle_columns_from_query_result(result);

        assert_eq!(columns.len(), 2);
        assert_eq!(columns[0].name, "id");
        assert_eq!(columns[0].data_type, "VARCHAR2(255)");
        assert!(!columns[0].is_nullable);
        assert!(columns[0].is_primary_key);
        assert_eq!(columns[0].comment.as_deref(), Some("identifier"));
        assert_eq!(columns[1].name, "data");
        assert_eq!(columns[1].data_type, "TIMESTAMP");
        assert!(columns[1].is_nullable);
    }

    /// Dictionary answers shared by the native agent and JDBC mocks below. The login user
    /// `APP` owns a quoted local table `"ORDERS@NOLINK"` and a private link `SALES`, whose user
    /// `REMOTE_APP` owns `ORDERS`. `BROKEN` fails like an unreachable listener, any other link
    /// is unknown, and a private link only resolves while `APP` is the session schema.
    #[cfg(unix)]
    const ORACLE_DATABASE_LINK_DICTIONARY_PY: &str = r#"
import json, re, sys

COLUMNS = ['COLUMN_NAME', 'DATA_TYPE', 'NULLABLE', 'DATA_DEFAULT', 'DATA_LENGTH',
           'DATA_PRECISION', 'DATA_SCALE', 'COLUMN_ID', 'IS_PK', 'COMMENTS']
TABLES = {
    (None, 'APP', 'ORDERS@NOLINK'): [['LOCAL_ID', 'NUMBER', 'N', None, '22', '10', '0', '1', '0', 'quoted local']],
    ('SALES', 'REMOTE_APP', 'ORDERS'): [['REMOTE_ID', 'NUMBER', 'N', None, '22', '10', '0', '1', '1', 'remote']],
}

def handle(sql, schema):
    if 'SESSION_USER' in sql:
        return {'columns': ['SESSION_USER'], 'rows': [['APP']]}
    if 'CURRENT_SCHEMA' in sql:
        return {'columns': ['CURRENT_SCHEMA'], 'rows': [['APP']]}
    view, link = re.search(r'(ALL_TAB_COLUMNS|USER_USERS|ALL_SYNONYMS)(?:@([A-Z0-9_$#.]+))?', sql).groups()
    if link == 'BROKEN':
        raise RuntimeError('ORA-12541: Cannot connect. No listener at host 10.0.0.9 port 1521.')
    if link is not None and (link != 'SALES' or schema not in (None, '', 'APP')):
        raise RuntimeError('ORA-02019: connection description for remote database not found')
    if view == 'USER_USERS':
        return {'columns': ['USERNAME'], 'rows': [['REMOTE_APP']]}
    if view == 'ALL_SYNONYMS':
        return {'columns': ['TABLE_OWNER', 'TABLE_NAME', 'DB_LINK'], 'rows': []}
    owner, table = re.search(r"c\.OWNER = '([^']*)' AND c\.TABLE_NAME = '([^']*)'", sql).groups()
    return {'columns': COLUMNS, 'rows': TABLES.get((link, owner, table), [])}

def answer(calls_path, params):
    with open(calls_path, 'a') as calls:
        calls.write(json.dumps({'sql': params.get('sql'), 'schema': params.get('schema')}) + '\n')
    result = handle(params['sql'], params.get('schema'))
    result.update({'affected_rows': 0, 'execution_time_ms': 1})
    return result
"#;

    #[cfg(unix)]
    fn take_oracle_mock_calls(path: &std::path::Path) -> String {
        let calls = std::fs::read_to_string(path).unwrap_or_default();
        std::fs::write(path, "").unwrap();
        calls
    }

    /// Runs the database link candidates against one metadata transport and checks them
    /// call by call, so a remote failure cannot hide the local candidate.
    #[cfg(unix)]
    async fn assert_oracle_database_link_candidates<F, Fut>(calls: &std::path::Path, mut columns: F)
    where
        F: FnMut(&'static str, &'static str) -> Fut,
        Fut: std::future::Future<Output = Result<Vec<db::ColumnInfo>, String>>,
    {
        // A quoted local name that contains `@` is read locally before any link lookup.
        let local = columns("APP", "ORDERS@NOLINK").await.unwrap();
        assert_eq!(local.iter().map(|column| column.name.as_str()).collect::<Vec<_>>(), ["LOCAL_ID"]);
        let log = take_oracle_mock_calls(calls);
        assert!(!log.contains("@NOLINK "), "{log}");

        // An unknown link is not an error: the name just has no columns.
        assert!(columns("APP", "INVOICES@NOLINK").await.unwrap().is_empty());
        let log = take_oracle_mock_calls(calls);
        assert!(log.contains("ALL_TAB_COLUMNS@NOLINK "), "{log}");

        // `APP` has no remote `ORDERS`, so the link user's schema is read next. `REMOTE_APP`
        // names the remote owner directly; it does not exist locally, so every read in this
        // resolution keeps the login schema.
        for schema in ["APP", "REMOTE_APP"] {
            let remote = columns(schema, "ORDERS@SALES").await.unwrap();
            assert_eq!(remote.len(), 1, "{schema}");
            assert_eq!(remote[0].name, "REMOTE_ID");
            assert!(remote[0].is_primary_key);
            assert_eq!(remote[0].comment.as_deref(), Some("remote"));
            let log = take_oracle_mock_calls(calls);
            assert_eq!(log.contains("USER_USERS@SALES"), schema == "APP", "{log}");
            assert!(!log.contains(r#""schema": "REMOTE_APP""#), "{log}");
        }

        // Any other remote failure still reaches the caller.
        let error = columns("APP", "ORDERS@BROKEN").await.unwrap_err();
        assert!(error.contains("ORA-12541"), "{error}");
        take_oracle_mock_calls(calls);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn oracle_agent_columns_resolve_database_link_candidates() {
        let dir = std::env::temp_dir().join(format!("dbx-oracle-link-agent-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let calls = dir.join("calls.log");
        let script_path = dir.join("oracle-link-agent.py");
        std::fs::write(
            &script_path,
            format!(
                r#"{ORACLE_DATABASE_LINK_DICTIONARY_PY}
calls_path = {calls_path}
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
    elif req['method'] != 'execute_query':
        result = {{}}
    else:
        try:
            result = answer(calls_path, req.get('params') or {{}})
        except RuntimeError as error:
            print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'error': {{'code': -1, 'message': str(error)}}}}), flush=True)
            continue
    print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}), flush=True)
"#,
                calls_path = serde_json::to_string(&calls.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();
        let runtime = crate::db::agent_driver::AgentRuntimeClient::spawn(
            crate::db::agent_driver::AgentLaunchSpec::new("python3")
                .with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let client = tokio::sync::Mutex::new(crate::db::agent_driver::AgentDriverClient::shared_session(
            runtime.clone(),
            "metadata-session".to_string(),
        ));

        assert_oracle_database_link_candidates(&calls, |schema, table| {
            let client = &client;
            async move {
                let mut client = client.lock().await;
                super::oracle_columns_via_sql("FREEPDB1", schema, table, &mut client, None).await
            }
        })
        .await;

        runtime.kill();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdbc_oracle_columns_resolve_database_link_candidates() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-oracle-link-jdbc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let calls = dir.join("calls.log");
        let executable = dir.join("plugin.py");
        std::fs::write(
            &executable,
            format!(
                r#"#!/usr/bin/env python3
{ORACLE_DATABASE_LINK_DICTIONARY_PY}
calls_path = {calls_path}
for line in sys.stdin:
    req = json.loads(line)
    if req.get('method') != 'executeQuery':
        continue
    try:
        response = {{'id': req['id'], 'result': answer(calls_path, req.get('params') or {{}})}}
    except RuntimeError as error:
        response = {{'id': req['id'], 'error': {{'message': str(error)}}}}
    print(json.dumps(response), flush=True)
"#,
                calls_path = serde_json::to_string(&calls.to_string_lossy()).unwrap(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.py".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(executable.clone()),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let config = test_connection_config(DatabaseType::Jdbc);

        assert_oracle_database_link_candidates(&calls, |schema, table| {
            super::external_driver_oracle_columns_via_sql(session.clone(), &config, "FREEPDB1", schema, table)
        })
        .await;

        let _ = std::fs::remove_dir_all(dir);
    }

    /// A `jdbc:oracle:` connection answers `getColumns` from the object it was asked for,
    /// so a synonym (or PUBLIC synonym) comes back empty. The core layer must resolve the
    /// synonym through the driver, like the native Oracle agent does, instead of handing
    /// the schema tree an empty column list (issue #8534).
    #[cfg(unix)]
    #[tokio::test]
    async fn jdbc_oracle_columns_fall_back_to_the_resolved_synonym_target() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-jdbc-oracle-columns-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let calls = dir.join("calls.log");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  case "$line" in
    *'"method":"getColumns"'*)
      case "$line" in
        *'"table":"ORDERS_ALIAS"'*)
          printf '{{"id":%s,"result":[]}}\n' "$id"
          ;;
        *)
          printf '{{"id":%s,"result":[{{"name":"ID","data_type":"NUMBER","is_nullable":false,"column_default":null,"is_primary_key":true,"extra":null,"comment":"direct column","numeric_precision":10,"numeric_scale":0,"character_maximum_length":0}}]}}\n' "$id"
          ;;
      esac
      ;;
    *'"method":"executeQuery"'*)
      case "$line" in
        *'FROM ALL_SYNONYMS s'*)
          printf '{{"id":%s,"result":{{"columns":["TABLE_OWNER","TABLE_NAME"],"rows":[["SYSTEM","ORDERS"]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
        *"c.OWNER = 'SYSTEM' AND c.TABLE_NAME = 'ORDERS'"*)
          printf '{{"id":%s,"result":{{"columns":["COLUMN_NAME","DATA_TYPE","NULLABLE","DATA_DEFAULT","DATA_LENGTH","DATA_PRECISION","DATA_SCALE","COLUMN_ID","IS_PK","COMMENTS"],"rows":[["ID","NUMBER","N",null,"22","10","0","1","1","target id"]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
        *)
          printf '{{"id":%s,"result":{{"columns":[],"rows":[],"affected_rows":0,"execution_time_ms":0}}}}\n' "$id"
          ;;
      esac
      ;;
  esac
done
"#,
                calls.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.sh".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(dir.join("plugin.sh")),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let state = AppState::new(crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap());
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.id = "jdbc-oracle-columns".to_string();
        config.database = Some("demo".to_string());
        config.connection_string = Some("jdbc:oracle:thin:@127.0.0.1:1521/demo".to_string());
        config.jdbc_driver_class = Some("oracle.jdbc.OracleDriver".to_string());
        state.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    config.id.clone(),
                    PoolKind::ExternalDriver {
                        driver_id: "jdbc".to_string(),
                        config: std::sync::Arc::new(config),
                        session,
                    },
                );
            })
            .await;

        let synonym_columns =
            super::get_columns_core(&state, "jdbc-oracle-columns", "demo", "DBX_TEST", "ORDERS_ALIAS").await.unwrap();
        assert_eq!(synonym_columns.len(), 1);
        assert_eq!(synonym_columns[0].data_type, "NUMBER(10)");
        assert_eq!(synonym_columns[0].comment.as_deref(), Some("target id"));
        assert!(synonym_columns[0].is_primary_key);

        // A plain table keeps the driver answer and never runs the Oracle metadata SQL.
        let table_columns =
            super::get_columns_core(&state, "jdbc-oracle-columns", "demo", "DBX_TEST", "ORDERS").await.unwrap();
        assert_eq!(table_columns.len(), 1);
        assert_eq!(table_columns[0].comment.as_deref(), Some("direct column"));

        let calls = std::fs::read_to_string(&calls).unwrap();
        assert!(calls.contains("FROM ALL_SYNONYMS s"), "{calls}");
        assert!(calls.contains("c.OWNER = 'DBX_TEST' AND c.TABLE_NAME = 'ORDERS_ALIAS'"), "{calls}");
        assert!(calls.contains("c.OWNER = 'SYSTEM' AND c.TABLE_NAME = 'ORDERS'"), "{calls}");
        // One probe for the alias, one for the resolved target: the plain table must not
        // reach the Oracle metadata SQL at all.
        assert_eq!(calls.matches("ALL_TAB_COLUMNS").count(), 2, "{calls}");

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// `DBMS_METADATA` has no table DDL for a synonym, so the table DDL of a synonym comes
    /// from the object the column reader resolved it to (t8y2/dbx#14733). A synonym whose
    /// target cannot be resolved keeps the driver error.
    #[cfg(unix)]
    #[tokio::test]
    async fn jdbc_oracle_table_ddl_of_a_synonym_renders_the_resolved_target() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-jdbc-oracle-synonym-ddl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let calls = dir.join("calls.log");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  case "$line" in
    *'"method":"getObjectSource"'*)
      case "$line" in
        *'"name":"ORDERS"'*'"schema":"SYSTEM"'*|*'"schema":"SYSTEM"'*'"name":"ORDERS"'*)
          printf '{{"id":%s,"result":{{"schema":"SYSTEM","source":"CREATE TABLE \\"SYSTEM\\".\\"ORDERS\\" (\\"ID\\" NUMBER(10,0))"}}}}\n' "$id"
          ;;
        *)
          printf '{{"id":%s,"error":{{"message":"object not found"}}}}\n' "$id"
          ;;
      esac
      ;;
    *'"method":"getColumns"'*)
      printf '{{"id":%s,"result":[]}}\n' "$id"
      ;;
    *'"method":"executeQuery"'*)
      case "$line" in
        *'FROM ALL_SYNONYMS s'*'ORDERS_ALIAS'*)
          printf '{{"id":%s,"result":{{"columns":["TABLE_OWNER","TABLE_NAME"],"rows":[["SYSTEM","ORDERS"]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
        *"c.OWNER = 'SYSTEM' AND c.TABLE_NAME = 'ORDERS'"*)
          printf '{{"id":%s,"result":{{"columns":["COLUMN_NAME","DATA_TYPE","NULLABLE","DATA_DEFAULT","DATA_LENGTH","DATA_PRECISION","DATA_SCALE","COLUMN_ID","IS_PK","COMMENTS"],"rows":[["ID","NUMBER","N",null,"22","10","0","1","1",null]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
        *'FROM ALL_OBJECTS'*)
          printf '{{"id":%s,"result":{{"columns":["OBJECT_TYPE"],"rows":[["TABLE"]],"affected_rows":1,"execution_time_ms":1}}}}\n' "$id"
          ;;
        *)
          printf '{{"id":%s,"result":{{"columns":[],"rows":[],"affected_rows":0,"execution_time_ms":0}}}}\n' "$id"
          ;;
      esac
      ;;
    *)
      printf '{{"id":%s,"result":{{}}}}\n' "$id"
      ;;
  esac
done
"#,
                calls.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.sh".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(dir.join("plugin.sh")),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let state = AppState::new(crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap());
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.id = "jdbc-oracle-synonym-ddl".to_string();
        config.database = Some("demo".to_string());
        config.connection_string = Some("jdbc:oracle:thin:@127.0.0.1:1521/demo".to_string());
        config.jdbc_driver_class = Some("oracle.jdbc.OracleDriver".to_string());
        state.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    config.id.clone(),
                    PoolKind::ExternalDriver {
                        driver_id: "jdbc".to_string(),
                        config: std::sync::Arc::new(config),
                        session,
                    },
                );
            })
            .await;

        let ddl =
            super::get_table_ddl_core(&state, "jdbc-oracle-synonym-ddl", "demo", "DBX_TEST", "ORDERS_ALIAS", None)
                .await
                .unwrap();
        assert!(ddl.contains(r#"CREATE TABLE "SYSTEM"."ORDERS""#), "{ddl}");

        let missing =
            super::get_table_ddl_core(&state, "jdbc-oracle-synonym-ddl", "demo", "DBX_TEST", "MISSING_ALIAS", None)
                .await
                .unwrap_err();
        assert!(missing.contains("object not found"), "{missing}");

        let calls = std::fs::read_to_string(&calls).unwrap();
        assert!(calls.contains(r#""name":"ORDERS_ALIAS""#), "{calls}");
        assert!(calls.contains("FROM ALL_SYNONYMS s"), "{calls}");

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The Oracle synonym fallback is keyed on the JDBC Oracle signals, so another JDBC
    /// vendor must keep answering from the driver even when it reports no columns.
    #[cfg(unix)]
    #[tokio::test]
    async fn jdbc_mysql_columns_do_not_use_the_oracle_synonym_fallback() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-jdbc-mysql-columns-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let calls = dir.join("calls.log");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\1/')
  case "$line" in
    *'"method":"getColumns"'*)
      printf '{{"id":%s,"result":[]}}\n' "$id"
      ;;
    *'"method":"executeQuery"'*)
      printf '{{"id":%s,"error":{{"message":"unexpected statement"}}}}\n' "$id"
      ;;
  esac
done
"#,
                calls.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();

        let plugin = InstalledPlugin {
            manifest: PluginManifest {
                id: "jdbc".to_string(),
                name: "JDBC".to_string(),
                version: "test".to_string(),
                protocol_version: 1,
                description: String::new(),
                executable: Some("plugin.sh".to_string()),
                drivers: vec![PluginDriverManifest {
                    id: "jdbc".to_string(),
                    label: "JDBC".to_string(),
                    kind: "external".to_string(),
                    database_type: Some("jdbc".to_string()),
                }],
                ..PluginManifest::default()
            },
            path: dir.clone(),
            compatibility: crate::plugins::PluginCompatibility {
                compatible: true,
                backend_executable: Some(dir.join("plugin.sh")),
                ..Default::default()
            },
            provenance: None,
        };
        let session = std::sync::Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default()).await.unwrap(),
        );
        let state = AppState::new(crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap());
        let mut config = test_connection_config(DatabaseType::Jdbc);
        config.id = "jdbc-mysql-columns".to_string();
        config.database = Some("demo".to_string());
        config.connection_string = Some("jdbc:mysql://127.0.0.1:3306/demo".to_string());
        config.jdbc_driver_class = Some("com.mysql.cj.jdbc.Driver".to_string());
        state.configs.write().await.insert(config.id.clone(), config.clone());
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    config.id.clone(),
                    PoolKind::ExternalDriver {
                        driver_id: "jdbc".to_string(),
                        config: std::sync::Arc::new(config),
                        session,
                    },
                );
            })
            .await;

        let columns = super::get_columns_core(&state, "jdbc-mysql-columns", "demo", "demo", "ORDERS").await.unwrap();
        assert!(columns.is_empty());
        let calls = std::fs::read_to_string(&calls).unwrap();
        assert!(!calls.contains("ALL_TAB_COLUMNS"), "{calls}");

        state.shutdown(Duration::from_secs(1)).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn oracle_object_statistics_sql_reads_rows_and_segment_bytes() {
        let dba_sql = oracle_object_statistics_dba_segments_sql("app's", false);

        assert!(dba_sql.contains("ALL_TABLES"));
        assert!(dba_sql.contains("ALL_OBJECTS"));
        assert!(dba_sql.contains("TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT"));
        assert!(dba_sql.contains("TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT"));
        assert!(dba_sql.contains("o.OWNER = 'APP''S'"));
        assert!(dba_sql.contains("o.SUBOBJECT_NAME IS NULL"));
        assert!(dba_sql.contains("DBA_SEGMENTS"));
        assert!(dba_sql.contains("ALL_INDEXES"));
        assert!(dba_sql.contains("ALL_LOBS"));
        assert!(dba_sql.contains("t.NUM_ROWS"));
        assert!(dba_sql.contains("OWNER = 'APP''S'"));
        assert!(dba_sql.contains("t.NESTED = 'NO'"));
        assert!(!dba_sql.contains("ALL_SEGMENTS"));

        let user_sql = oracle_object_statistics_user_segments_sql("app's", false);
        assert!(user_sql.contains("USER_SEGMENTS"));
        assert!(user_sql.contains("USER_OBJECTS"));
        assert!(user_sql.contains("OWNER = 'APP''S'"));
        assert!(user_sql.contains("t.OWNER = USER"));
        assert!(!user_sql.contains("CURRENT_SCHEMA"));

        let rows_and_timestamps_sql = super::oracle_object_statistics_rows_and_timestamps_sql("app's", false);
        assert!(rows_and_timestamps_sql.contains("ALL_TABLES"));
        assert!(rows_and_timestamps_sql.contains("ALL_OBJECTS"));
        assert!(rows_and_timestamps_sql.contains("o.OWNER = 'APP''S'"));
        assert!(rows_and_timestamps_sql.contains("TO_CHAR(o.CREATED, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT"));
        assert!(rows_and_timestamps_sql.contains("TO_CHAR(o.LAST_DDL_TIME, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT"));
        assert!(!rows_and_timestamps_sql.contains("ALL_SEGMENTS"));

        let rows_only_sql = oracle_object_statistics_rows_only_sql("app's", false);
        assert!(rows_only_sql.contains("ALL_TABLES"));
        assert!(rows_only_sql.contains("CAST(NULL AS NUMBER) AS TOTAL_BYTES"));
        assert!(!rows_only_sql.contains("ALL_SEGMENTS"));
        assert!(!rows_only_sql.contains("ALL_OBJECTS"));

        for dialect in [ExternalDriverStatisticsDialect::Oracle, ExternalDriverStatisticsDialect::OceanbaseOracle] {
            for (source, sql, _) in external_driver_statistics_query_plan(dialect, "Mixed'Owner", true) {
                assert!(sql.contains("t.OWNER = 'Mixed''Owner'"));
                assert!(!sql.contains("'MIXED''OWNER'"));
                if matches!(source, "all-segments" | "dba-segments" | "rows-and-timestamps") {
                    assert!(sql.contains("o.OWNER = 'Mixed''Owner'"), "{source}: {sql}");
                }
            }
        }
    }

    #[test]
    fn oceanbase_statistics_sql_requires_complete_unique_tablet_sizes() {
        for (case, mutation, expected) in [
            ("normal", "", Some(10_i64)),
            ("zero", "UPDATE SYS.DBA_OB_TABLET_REPLICAS SET REQUIRED_SIZE=0", Some(0)),
            ("missing-leader", "INSERT INTO SYS.DBA_OB_TABLE_LOCATIONS VALUES ('APP','T',1,'USER TABLE',0,2,1,'host',2882,'FOLLOWER')", None),
            ("multiple-leaders", "INSERT INTO SYS.DBA_OB_TABLE_LOCATIONS VALUES ('APP','T',1,'USER TABLE',0,1,2,'host2',2882,'LEADER')", None),
            ("duplicate-location", "INSERT INTO SYS.DBA_OB_TABLE_LOCATIONS SELECT * FROM SYS.DBA_OB_TABLE_LOCATIONS", Some(10)),
            ("missing-replica", "DELETE FROM SYS.DBA_OB_TABLET_REPLICAS", None),
            ("duplicate-replica", "INSERT INTO SYS.DBA_OB_TABLET_REPLICAS SELECT * FROM SYS.DBA_OB_TABLET_REPLICAS", None),
            ("null-size", "UPDATE SYS.DBA_OB_TABLET_REPLICAS SET REQUIRED_SIZE=NULL", None),
            ("index-and-lob", "INSERT INTO SYS.DBA_OB_TABLE_LOCATIONS VALUES ('APP','I',2,'INDEX',1,2,1,'host',2882,'LEADER'),('APP','L',3,'LOB AUX TABLE',1,3,1,'host',2882,'LEADER'); INSERT INTO SYS.DBA_OB_TABLET_REPLICAS VALUES (2,1,'host',2882,20),(3,1,'host',2882,30)", Some(60)),
        ] {
            let conn = rusqlite::Connection::open_in_memory().unwrap();
            conn.execute_batch(
                "ATTACH DATABASE ':memory:' AS SYS;
                 CREATE TABLE ALL_TABLES(TABLE_NAME TEXT,OWNER TEXT,NUM_ROWS INTEGER,NESTED TEXT);
                 INSERT INTO ALL_TABLES VALUES ('T','APP',31,'NO');
                 CREATE TABLE SYS.DBA_OB_TABLE_LOCATIONS(DATABASE_NAME TEXT,TABLE_NAME TEXT,TABLE_ID INTEGER,TABLE_TYPE TEXT,DATA_TABLE_ID INTEGER,TABLET_ID INTEGER,LS_ID INTEGER,SVR_IP TEXT,SVR_PORT INTEGER,ROLE TEXT);
                 INSERT INTO SYS.DBA_OB_TABLE_LOCATIONS VALUES ('APP','T',1,'USER TABLE',0,1,1,'host',2882,'LEADER');
                 CREATE TABLE SYS.DBA_OB_TABLET_REPLICAS(TABLET_ID INTEGER,LS_ID INTEGER,SVR_IP TEXT,SVR_PORT INTEGER,REQUIRED_SIZE INTEGER);
                 INSERT INTO SYS.DBA_OB_TABLET_REPLICAS VALUES (1,1,'host',2882,10);",
            ).unwrap();
            conn.execute_batch(mutation).unwrap();
            let actual: (i64, Option<i64>) = conn.query_row(
                &super::oceanbase_oracle_object_statistics_sql("APP", false),
                [],
                |row| Ok((row.get(2)?, row.get(3)?)),
            ).unwrap();
            assert_eq!(actual, (31, expected), "{case}");
        }
    }

    #[tokio::test]
    async fn oceanbase_statistics_preserves_rows_when_capacity_is_unavailable() {
        let stats = super::object_statistics_from_query_plan(
            "OceanBase Oracle",
            "APP",
            super::oceanbase_oracle_object_statistics_query_plan("APP", false),
            |sql| async move {
                if sql.contains("DBA_OB_TABLET_REPLICAS") {
                    Err("insufficient privilege".to_string())
                } else {
                    Ok(statistics_query_result(vec![vec![
                        serde_json::json!("T"),
                        serde_json::json!("APP"),
                        serde_json::json!(31),
                        serde_json::Value::Null,
                    ]]))
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].estimated_rows, Some(31));
        assert_eq!(stats[0].total_bytes, None);
    }

    #[test]
    fn dameng_object_statistics_sql_uses_bounded_table_size_function() {
        let plan = dameng_object_statistics_query_plan("app's");
        let sql = &plan[0].1;
        assert!(sql.contains("NVL(NULLIF(TABLE_ROWCOUNT(t.OWNER, t.TABLE_NAME), -1), t.NUM_ROWS)"));
        assert!(plan[1].1.contains("TABLE_ROWCOUNT"));
        assert!(plan[2..].iter().all(|(_, sql, _)| !sql.contains("TABLE_ROWCOUNT")));
        assert!(plan[2].1.contains("TABLE_USED_PAGES"));
        assert!(!plan[3].1.contains("TABLE_USED_PAGES"));
        assert!(sql.contains("TABLE_USED_PAGES(t.OWNER, t.TABLE_NAME) * PAGE"));
        assert!(sql.contains("OWNER = 'APP''S'"));
        assert!(sql.contains("t.NESTED IS NULL OR t.NESTED = 'NO'"));
        assert!(!sql.contains("SEGMENTS"));
        assert!(!sql.contains("ALL_INDEXES"));

        let rows_only_sql = &plan[1].1;
        assert!(rows_only_sql.contains("CAST(NULL AS NUMBER) AS TOTAL_BYTES"));
        assert!(!rows_only_sql.contains("SEGMENTS"));
    }

    fn statistics_query_result(rows: Vec<Vec<serde_json::Value>>) -> db::QueryResult {
        db::QueryResult {
            columns: vec![
                "TABLE_NAME".to_string(),
                "OWNER".to_string(),
                "NUM_ROWS".to_string(),
                "TOTAL_BYTES".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows,
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    }

    #[tokio::test]
    async fn kingbase_object_statistics_falls_back_when_size_function_is_missing() {
        let mut queries = Vec::new();
        let stats = super::object_statistics_from_query_plan(
            "Kingbase",
            "core's",
            super::kingbase::object_statistics_query_plan("core's"),
            |sql| {
                queries.push(sql.clone());
                async move {
                    if sql.contains("sys_total_relation_size") {
                        Err("kb: function sys_total_relation_size(oid) does not exist".to_string())
                    } else {
                        Ok(statistics_query_result(vec![vec![
                            serde_json::json!("ceshi"),
                            serde_json::json!("core's"),
                            serde_json::json!(100),
                            serde_json::json!(630784),
                        ]]))
                    }
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(queries.len(), 2);
        assert!(queries[1].contains("CAST(c.relpages AS BIGINT) * CAST(current_setting('block_size') AS BIGINT)"));
        assert!(queries[1].contains("n.nspname = 'core''s'"));
        assert_eq!(stats[0].name, "ceshi");
        assert_eq!(stats[0].schema.as_deref(), Some("core's"));
        assert_eq!(stats[0].total_bytes, Some(630784));
        assert_eq!(stats[0].estimated_rows, Some(100));
    }

    #[tokio::test]
    async fn kingbase_object_statistics_falls_back_on_sqlserver_cast_errors() {
        let mut queries = Vec::new();
        let stats = super::object_statistics_from_query_plan(
            "Kingbase",
            "dbo",
            super::kingbase::object_statistics_query_plan("dbo"),
            |sql| {
                queries.push(sql.clone());
                async move {
                    if sql.contains("c.reltuples") || sql.contains("c.relpages") {
                        return Err("cannot cast type float4 to bigint".to_string());
                    }
                    Ok(statistics_query_result(vec![vec![
                        serde_json::json!("orders"),
                        serde_json::json!("dbo"),
                        serde_json::json!("362"),
                        serde_json::json!("188416"),
                    ]]))
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(queries.len(), 3);
        assert!(queries[2].contains("sys_catalog.sys_stat_get_live_tuples(c.oid) AS estimated_rows"));
        assert!(queries[2].contains("pg_catalog.pg_total_relation_size(c.oid)"));
        assert_eq!(stats[0].name, "orders");
        assert_eq!(stats[0].estimated_rows, Some(362));
        assert_eq!(stats[0].total_bytes, Some(188416));
    }

    #[tokio::test]
    async fn kingbase_object_statistics_keeps_successful_size_results() {
        for bytes in [None, Some(0), Some(8192)] {
            let mut calls = 0;
            let stats = super::object_statistics_from_query_plan(
                "Kingbase",
                "public",
                super::kingbase::object_statistics_query_plan("public"),
                |_| {
                    calls += 1;
                    let rows = bytes
                        .map(|size| {
                            vec![vec![
                                serde_json::json!("ceshi"),
                                serde_json::json!("public"),
                                serde_json::json!(0),
                                serde_json::json!(size),
                            ]]
                        })
                        .unwrap_or_default();
                    async move { Ok(statistics_query_result(rows)) }
                },
            )
            .await
            .unwrap();
            assert_eq!(calls, 1);
            assert_eq!(stats.first().and_then(|stat| stat.total_bytes), bytes);
        }
    }

    #[tokio::test]
    async fn kingbase_object_statistics_reports_error_when_all_queries_fail() {
        let mut calls = 0;
        let result = super::object_statistics_from_query_plan(
            "Kingbase",
            "public",
            super::kingbase::object_statistics_query_plan("public"),
            |_| {
                calls += 1;
                async { Err("permission denied".to_string()) }
            },
        )
        .await;
        assert_eq!(calls, 3);
        assert_eq!(result.unwrap_err(), "permission denied");
    }

    #[tokio::test]
    async fn dameng_object_statistics_falls_back_to_rows_when_size_lookup_fails() {
        let sqls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_sqls = sqls.clone();

        let stats = super::object_statistics_from_query_plan(
            "Dameng",
            "APP",
            super::dameng_object_statistics_query_plan("APP"),
            move |sql| {
                let recorded_sqls = recorded_sqls.clone();
                async move {
                    recorded_sqls.lock().unwrap().push(sql.clone());
                    if sql.contains("TABLE_USED_PAGES") {
                        Err("insufficient privilege".to_string())
                    } else {
                        Ok(statistics_query_result(vec![vec![
                            serde_json::json!("ORDERS"),
                            serde_json::json!("APP"),
                            serde_json::json!(0),
                            serde_json::Value::Null,
                        ]]))
                    }
                }
            },
        )
        .await
        .unwrap();

        let sqls = sqls.lock().unwrap();
        assert_eq!(sqls.len(), 2);
        assert!(sqls[0].contains("TABLE_USED_PAGES"));
        assert!(sqls[1].contains("CAST(NULL AS NUMBER) AS TOTAL_BYTES"));
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].estimated_rows, Some(0));
        assert_eq!(stats[0].total_bytes, None);
    }

    #[tokio::test]
    async fn dameng_object_statistics_keeps_size_when_table_rowcount_is_unavailable() {
        let stats = super::object_statistics_from_query_plan(
            "Dameng",
            "APP",
            dameng_object_statistics_query_plan("APP"),
            |sql| async move {
                if sql.contains("TABLE_ROWCOUNT") {
                    return Err("insufficient privilege".to_string());
                }
                assert!(sql.contains("TABLE_USED_PAGES"));
                Ok(statistics_query_result(vec![vec![
                    serde_json::json!("ORDERS"),
                    serde_json::json!("APP"),
                    serde_json::Value::Null,
                    serde_json::json!(8192),
                ]]))
            },
        )
        .await
        .unwrap();

        assert_eq!(stats[0].estimated_rows, None);
        assert_eq!(stats[0].total_bytes, Some(8192));
    }

    #[tokio::test]
    async fn dameng_object_statistics_accepts_an_empty_size_result() {
        let sqls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_sqls = sqls.clone();

        let stats = super::object_statistics_from_query_plan(
            "Dameng",
            "EMPTY",
            super::dameng_object_statistics_query_plan("EMPTY"),
            move |sql| {
                let recorded_sqls = recorded_sqls.clone();
                async move {
                    recorded_sqls.lock().unwrap().push(sql);
                    Ok(statistics_query_result(Vec::new()))
                }
            },
        )
        .await
        .unwrap();

        assert!(stats.is_empty());
        assert_eq!(sqls.lock().unwrap().len(), 1);
    }

    #[test]
    fn gbase8a_object_statistics_sql_uses_information_schema() {
        let gbase_sql = gbase8a_object_statistics_sql("shop's");
        assert!(gbase_sql.contains("information_schema.TABLES"));
        assert!(gbase_sql.contains("DATA_LENGTH"));
        assert!(gbase_sql.contains("INDEX_LENGTH"));
        assert!(gbase_sql.contains("TABLE_SCHEMA = 'shop''s'"));
    }

    #[test]
    fn oracle_object_statistics_from_query_result_maps_numbers() {
        let result = db::QueryResult {
            columns: vec![
                "TABLE_NAME".to_string(),
                "OWNER".to_string(),
                "NUM_ROWS".to_string(),
                "TOTAL_BYTES".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![
                    serde_json::json!("ORDERS"),
                    serde_json::json!("APP"),
                    serde_json::json!("1200"),
                    serde_json::json!(65536),
                ],
                vec![
                    serde_json::json!("AUDIT_LOG"),
                    serde_json::json!("APP"),
                    serde_json::Value::Null,
                    serde_json::json!("8192"),
                ],
            ],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let stats = oracle_object_statistics_from_query_result(result);

        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0].name, "ORDERS");
        assert_eq!(stats[0].schema.as_deref(), Some("APP"));
        assert_eq!(stats[0].estimated_rows, Some(1200));
        assert_eq!(stats[0].total_bytes, Some(65536));
        assert_eq!(stats[1].estimated_rows, None);
        assert_eq!(stats[1].total_bytes, Some(8192));
        assert_eq!(stats[0].created_at, None);
        assert_eq!(stats[0].updated_at, None);
    }

    #[test]
    fn oracle_object_statistics_from_query_result_maps_optional_timestamps() {
        let result = db::QueryResult {
            columns: vec![
                "TABLE_NAME".to_string(),
                "OWNER".to_string(),
                "NUM_ROWS".to_string(),
                "TOTAL_BYTES".to_string(),
                "CREATED_AT".to_string(),
                "UPDATED_AT".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![
                vec![
                    serde_json::json!("ORDERS"),
                    serde_json::json!("APP"),
                    serde_json::json!(10),
                    serde_json::json!(4096),
                    serde_json::json!(" 2026-01-01 08:00:00 "),
                    serde_json::json!("2026-01-02 09:30:00"),
                ],
                vec![
                    serde_json::json!("AUDIT_LOG"),
                    serde_json::json!("APP"),
                    serde_json::Value::Null,
                    serde_json::Value::Null,
                    serde_json::json!("   "),
                    serde_json::Value::Null,
                ],
            ],
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        };

        let stats = oracle_object_statistics_from_query_result(result);
        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0].created_at.as_deref(), Some("2026-01-01 08:00:00"));
        assert_eq!(stats[0].updated_at.as_deref(), Some("2026-01-02 09:30:00"));
        assert_eq!(stats[1].created_at, None);
        assert_eq!(stats[1].updated_at, None);
    }

    #[test]
    fn oracle_table_comment_lookup_preserves_exact_names_and_ascii_fallback() {
        let comments = HashMap::from([
            ("Mixed".to_string(), "quoted".to_string()),
            ("MIXED".to_string(), "plain".to_string()),
            ("Ä".to_string(), "non-ascii".to_string()),
        ]);
        let mut lookup = super::table_comment_lookup(&comments);
        for name in ["missing", "mixed", "Mixed", "MIXED", "ä", "Ä", "missing"] {
            let expected = comments.get(name).or_else(|| {
                comments.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, comment)| comment)
            });
            assert_eq!(lookup(name), expected);
        }
    }

    #[test]
    fn apply_table_comments_only_fills_missing_table_comments() {
        let mut tables = vec![
            super::db::TableInfo {
                name: "ORDERS".to_string(),
                table_type: "TABLE".to_string(),
                valid: None,
                comment: None,
                parent_schema: None,
                parent_name: None,
            },
            super::db::TableInfo {
                name: "PRODUCTS".to_string(),
                table_type: "TABLE".to_string(),
                valid: None,
                comment: Some("Existing".to_string()),
                parent_schema: None,
                parent_name: None,
            },
        ];
        let comments = HashMap::from([
            ("ORDERS".to_string(), "Orders table".to_string()),
            ("PRODUCTS".to_string(), "Products table".to_string()),
        ]);

        super::apply_table_comments(&mut tables, &comments);

        assert_eq!(tables[0].comment.as_deref(), Some("Orders table"));
        assert_eq!(tables[1].comment.as_deref(), Some("Existing"));
    }

    #[test]
    fn oracle_missing_object_table_comment_names_only_includes_tables_and_views() {
        let objects = vec![
            super::db::ObjectInfo {
                name: "ORDERS".to_string(),
                object_type: "TABLE".to_string(),
                schema: Some("DBX_TEST".to_string()),
                valid: None,
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: None,
                created_at: None,
                updated_at: None,
                parent_schema: None,
                parent_name: None,
                trigger: None,
                xugu_type_members_expandable: None,
            },
            super::db::ObjectInfo {
                name: "ORDERS_VIEW".to_string(),
                object_type: "VIEW".to_string(),
                schema: Some("DBX_TEST".to_string()),
                valid: None,
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: None,
                created_at: None,
                updated_at: None,
                parent_schema: None,
                parent_name: None,
                trigger: None,
                xugu_type_members_expandable: None,
            },
            super::db::ObjectInfo {
                name: "REFRESH_ORDERS".to_string(),
                object_type: "PROCEDURE".to_string(),
                schema: Some("DBX_TEST".to_string()),
                valid: None,
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: None,
                created_at: None,
                updated_at: None,
                parent_schema: None,
                parent_name: None,
                trigger: None,
                xugu_type_members_expandable: None,
            },
        ];

        assert_eq!(
            super::oracle_missing_object_table_comment_names(&objects),
            vec!["ORDERS".to_string(), "ORDERS_VIEW".to_string()]
        );
    }

    #[test]
    fn unsupported_table_comment_is_not_treated_as_a_connection_error() {
        // StarRocks/Doris editors fetch the table comment alongside indexes; a
        // misclassified error rebuilt the shared metadata pool and emptied the
        // concurrent index lookup (t8y2/dbx#14067).
        assert!(!crate::query::is_connection_error(TABLE_COMMENT_UNSUPPORTED_ERROR));
        for retried in [false, true] {
            assert_eq!(
                metadata_error_action(Some(DatabaseType::StarRocks), TABLE_COMMENT_UNSUPPORTED_ERROR, retried),
                MetadataErrorAction::Return
            );
        }
    }

    #[test]
    fn mysql_auth_and_host_blocked_errors_never_trigger_metadata_reconnect_retry() {
        for error in [
            "MySQL connection failed: Server error: ERROR 1045 (28000): Access denied for user 'root'@'10.0.0.1' (using password: YES)",
            "MySQL connection failed: Server error: ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'prod'",
            "MySQL connection failed: Server error: ERROR 1129 (HY000): Host '10.0.0.1' is blocked because of many connection errors",
            "MySQL connection failed: Server error: ERROR 1040 (08004): Too many connections",
            "MySQL connection failed: Server error: ERROR 1862 (HY000): Your password has expired",
            "MySQL connection failed: invalid peer certificate: UnknownIssuer",
        ] {
            assert_eq!(
                metadata_error_action(Some(DatabaseType::Mysql), error, false),
                MetadataErrorAction::Return,
                "non-retryable error must not trigger metadata reconnect retry: {error}"
            );
        }
    }

    #[test]
    fn doris_family_catalog_capable_matches_doris_and_starrocks_only() {
        // Doris and StarRocks expose multi-catalog federation.
        assert!(db::mysql_compatible::supports_external_catalogs(&test_connection_config(DatabaseType::Doris)));
        assert!(db::mysql_compatible::supports_external_catalogs(&test_connection_config(DatabaseType::StarRocks)));

        // Driver profiles for Doris/SelectDB/StarRocks also qualify.
        let mut doris = test_connection_config(DatabaseType::Mysql);
        doris.driver_profile = Some("doris".to_string());
        assert!(db::mysql_compatible::supports_external_catalogs(&doris));

        let mut selectdb = test_connection_config(DatabaseType::Mysql);
        selectdb.driver_profile = Some("selectdb".to_string());
        assert!(db::mysql_compatible::supports_external_catalogs(&selectdb));

        let mut starrocks = test_connection_config(DatabaseType::Mysql);
        starrocks.driver_profile = Some("starrocks".to_string());
        assert!(db::mysql_compatible::supports_external_catalogs(&starrocks));

        // ManticoreSearch shares the MySQL code path but has no catalog concept.
        assert!(!db::mysql_compatible::supports_external_catalogs(&test_connection_config(
            DatabaseType::ManticoreSearch
        )));

        let mut manticore = test_connection_config(DatabaseType::Mysql);
        manticore.driver_profile = Some("manticoresearch".to_string());
        assert!(!db::mysql_compatible::supports_external_catalogs(&manticore));

        // Plain MySQL / Postgres are not catalog-capable.
        assert!(!db::mysql_compatible::supports_external_catalogs(&test_connection_config(DatabaseType::Mysql)));
        assert!(!db::mysql_compatible::supports_external_catalogs(&test_connection_config(DatabaseType::Postgres)));
    }
}

pub async fn list_objects_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
) -> Result<Vec<db::ObjectInfo>, String> {
    list_objects_core_with_options(
        state,
        connection_id,
        database,
        schema,
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
        &Default::default(),
    )
    .await
}

/// Mirrors the frontend `metadataLoadBudgetMs`: explicit user-initiated metadata reads
/// (details / storage) follow the session query timeout instead of the snappy 5s
/// browsing budget, and stay bounded even when server timeouts are disabled (0).
fn mysql_browser_explicit_budget(config: &ConnectionConfig) -> Duration {
    let timeout_secs = config.effective_query_timeout_secs();
    if timeout_secs == 0 {
        Duration::from_secs(60)
    } else {
        Duration::from_secs((timeout_secs + 5).max(15))
    }
}

/// Budget for interactive MySQL browser enumeration (`lightweight` listing and the
/// object list it feeds).
///
/// The driver's historical `BROWSER_METADATA_TIMEOUT` (5s) is a floor, not a ceiling:
/// enumeration follows the session query timeout, the only timeout users can already
/// tune for metadata-heavy catalogs, and stays bounded when the server timeout is
/// disabled (0) instead of falling back to the hard-coded 5s. With default/unset
/// settings this resolves to the historical 5s, so fast links keep the snappy
/// behavior and #14139's budget contract is unchanged.
fn mysql_browser_interactive_budget(config: Option<&ConnectionConfig>) -> Duration {
    let Some(config) = config else {
        return Duration::from_secs(5);
    };
    mysql_browser_explicit_budget(config).max(Duration::from_secs(5))
}

async fn read_mysql_browser<T, F: Future<Output = Result<T, String>> + Send>(
    state: &AppState,
    connection_id: &str,
    database: &str,
    pool_key: &str,
    pool: &db::mysql::MySqlPool,
    read: impl Fn(db::mysql::MySqlPool) -> F,
) -> Result<T, String> {
    let error = match read(pool.clone()).await {
        Err(error) if pool_key == connection_id && !database.is_empty() && pool.record_admin_rejection(&error) => error,
        result => return result,
    };
    // 首次展开可能早于版本信息写回，只对明确拒绝 ADMIN 会话的元数据读取换库重试一次。
    if !connection_config(state, connection_id)
        .await
        .is_some_and(|config| is_native_mysql_browser_config(&config) && config.mysql_connection_limit == 0)
    {
        return Err(error);
    }
    let key = Box::pin(state.get_or_create_pool(connection_id, Some(database))).await?;
    let Some(PoolKind::Mysql(scoped, MysqlMode::Normal | MysqlMode::Bare)) = clone_metadata_pool(state, &key).await
    else {
        return Err(error);
    };
    read(scoped).await
}

fn mysql_object_statistics_budget(config: Option<&ConnectionConfig>) -> Option<Duration> {
    config.filter(|config| is_native_mysql_browser_config(config)).map(mysql_browser_explicit_budget)
}

pub(crate) fn is_native_mysql_browser_config(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Mysql
        && config
            .driver_profile
            .as_deref()
            .is_none_or(|profile| profile.trim().is_empty() || profile.trim().eq_ignore_ascii_case("mysql"))
        && !db::mysql_compatible::uses_show_metadata(config)
        && !is_mycat_config(config)
        && mysql_table_list_source_for_config(Some(config)) != MysqlTableListSource::ShowFullTables
}

pub(crate) fn mysql_browser_can_share_database_list_pool(config: &ConnectionConfig) -> bool {
    // mysql-ads 的无库连接是 ADMIN 会话，只能列库或建库，读取表时需要在握手阶段选库。
    let version = config.database_info.as_ref().and_then(|info| info.product_version.as_deref());
    is_native_mysql_browser_config(config)
        && (config.mysql_connection_limit > 0
            || !version.is_some_and(|value| value.trim().to_ascii_lowercase().ends_with("-mysql-ads")))
}

/// Keep in sync with frontend `supportsMysqlTablePartitions`.
/// TDSQL uses `SHOW FULL TABLES` for logical table listing (so it stays off
/// `is_native_mysql_browser_config`), but still exposes MySQL-compatible
/// `information_schema.PARTITIONS` metadata.
fn supports_mysql_table_partitions(config: &ConnectionConfig) -> bool {
    // MariaDB 档案沿用 MySQL 分区目录，不改变其他元数据的加载策略。
    let mariadb = config.db_type == DatabaseType::Mysql
        && config.driver_profile.as_deref().is_some_and(|profile| profile.trim().eq_ignore_ascii_case("mariadb"));
    is_native_mysql_browser_config(config)
        || ((db::tdsql_mysql::is_config(config) || mariadb)
            && !db::mysql_compatible::uses_show_metadata(config)
            && !is_mycat_config(config)
            && !is_shardingsphere_proxy_config(config))
}

/// Optional browser loading policy; omission retains the existing metadata contract.
#[allow(clippy::too_many_arguments)]
pub async fn list_objects_core_with_loading_options(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    options: &MetadataReadOptions,
    lightweight: Option<bool>,
) -> Result<Vec<db::ObjectInfo>, String> {
    let config = connection_config(state, connection_id).await;
    if let Some(lightweight) = lightweight.filter(|_| config.as_ref().is_some_and(is_native_mysql_browser_config)) {
        let lightweight_comment = mysql_lightweight_comment_for_config(config.as_ref());
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        if matches!(
            clone_metadata_pool(state, &pool_key).await,
            Some(PoolKind::Mysql(_, MysqlMode::Normal | MysqlMode::Bare))
        ) {
            // `lightweight` selects the cheaper query shape, not a separate wall clock:
            // both paths follow the session query timeout.
            let budget = mysql_browser_interactive_budget(config.as_ref());
            return retry_metadata_connection(state, connection_id, Some(database), || async {
                let pool_key =
                    state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
                let Some(PoolKind::Mysql(pool, MysqlMode::Normal | MysqlMode::Bare)) =
                    clone_metadata_pool(state, &pool_key).await
                else {
                    return Err("MySQL metadata pool unavailable".to_string());
                };
                let can_page = filter.is_none_or(|value| value.trim().is_empty())
                    && table_name_filter.is_none_or(|filter| filter.is_empty());
                let result = read_mysql_browser(state, connection_id, database, &pool_key, &pool, |pool| async move {
                    db::mysql::list_objects_for_browser(
                        &pool,
                        database,
                        object_types,
                        if can_page { limit } else { None },
                        if can_page { offset } else { None },
                        lightweight,
                        lightweight_comment,
                        budget,
                    )
                    .await
                })
                .await?;
                Ok(filter_object_infos(
                    result.objects,
                    filter,
                    limit,
                    if result.paging_applied { Some(0) } else { offset },
                    object_types,
                    table_name_filter,
                ))
            })
            .await;
        }
    }
    list_objects_core_with_options(
        state,
        connection_id,
        database,
        schema,
        filter,
        limit,
        offset,
        object_types,
        table_name_filter,
        options,
    )
    .await
}

pub async fn list_objects_core_with_options(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    options: &MetadataReadOptions,
) -> Result<Vec<db::ObjectInfo>, String> {
    let db_config = connection_config(state, connection_id).await;
    if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle) {
        validate_oceanbase_metadata_page(limit, offset)?;
        if limit == Some(0) {
            return Ok(vec![]);
        }
    }
    let metadata_session = EphemeralAgentMetadataSession::open(state, connection_id, Some(database), "objects").await;
    let result = retry_metadata_connection_for_session(
        state,
        connection_id,
        Some(database),
        metadata_session.client_session_id(),
        || async {
            let objects = list_objects_once(
                state,
                connection_id,
                database,
                schema,
                filter,
                limit,
                offset,
                object_types,
                table_name_filter,
                metadata_session.client_session_id(),
                options,
            )
            .await
            .map(|outcome| {
                let final_offset = if outcome.paging_applied { Some(0) } else { offset };
                filter_object_infos(outcome.objects, filter, limit, final_offset, object_types, table_name_filter)
            })?;
            Ok(objects)
        },
    )
    .await;
    metadata_session.finish(state, connection_id, Some(database)).await;
    result
}

pub async fn list_object_statistics_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::ObjectStatistics>, String> {
    list_object_statistics_core_with_identity(state, connection_id, database, schema, false).await
}

pub async fn list_object_statistics_core_with_identity(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    exact_identity: bool,
) -> Result<Vec<db::ObjectStatistics>, String> {
    let metadata_session =
        EphemeralAgentMetadataSession::open(state, connection_id, Some(database), "object-statistics").await;
    let result = retry_metadata_connection_for_session(
        state,
        connection_id,
        Some(database),
        metadata_session.client_session_id(),
        || {
            list_object_statistics_once(
                state,
                connection_id,
                database,
                schema,
                exact_identity,
                metadata_session.client_session_id(),
            )
        },
    )
    .await;
    metadata_session.finish(state, connection_id, Some(database)).await;
    result
}

pub async fn list_completion_objects_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::ObjectInfo>, String> {
    let metadata_session =
        EphemeralAgentMetadataSession::open(state, connection_id, Some(database), "completion-objects").await;
    let result = retry_metadata_connection_for_session(
        state,
        connection_id,
        Some(database),
        metadata_session.client_session_id(),
        || list_completion_objects_once(state, connection_id, database, schema, metadata_session.client_session_id()),
    )
    .await;
    metadata_session.finish(state, connection_id, Some(database)).await;
    result
}

fn ephemeral_agent_metadata_session_id(config: Option<&ConnectionConfig>, task_kind: &str) -> Option<String> {
    config
        .filter(|config| crate::database_capabilities::is_agent_type(&config.db_type))
        .map(|_| task_client_session_id(task_kind, &uuid::Uuid::new_v4().to_string()))
}

async fn close_ephemeral_agent_metadata_session(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    client_session_id: Option<&str>,
) -> bool {
    let Some(client_session_id) = client_session_id else {
        return true;
    };
    match state.close_metadata_session_pool(connection_id, database, client_session_id).await {
        Ok(_) => true,
        Err(error) => {
            log::warn!(
                "Failed to close ephemeral Agent metadata session '{client_session_id}' for '{connection_id}': {error}"
            );
            false
        }
    }
}

#[derive(serde::Deserialize)]
struct AgentCompletionAssistantResponse {
    #[serde(flatten)]
    response: db::CompletionAssistantResponse,
    #[serde(default)]
    routine_search_supported: bool,
}

pub async fn completion_assistant_search_core(
    state: &AppState,
    request: db::CompletionAssistantRequest,
) -> Result<db::CompletionAssistantResponse, String> {
    let started_at = Instant::now();
    let request_summary = format!(
        "connection_id={} database={} schema={:?} kinds={:?} mask={} limit={:?}",
        request.connection_id,
        request.database,
        request.schema,
        request.object_kinds,
        request.mask,
        request.max_results
    );
    retry_metadata_connection(state, &request.connection_id, Some(&request.database), || async {
        let pool_key = state
            .get_or_create_metadata_pool_for_session(&request.connection_id, Some(&request.database), None)
            .await?;
        log::debug!("[schema][completion_assistant:start] {request_summary}");
        {
            let pool_handle = state.pool_handle(&pool_key).await;
            try_sqlserver!(pool_handle, completion_assistant_search, &request);
        }

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(pool) = pool_handle.as_ref().and_then(|pool| match pool {
                PoolKind::Sqlite(pool) => Some(pool.clone()),
                _ => None,
            }) {
                return db::sqlite::completion_assistant_search(&pool, &request).await;
            }
        }

        #[cfg(feature = "duckdb-sidecar")]
        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client) = extract_pool!(pool_handle.as_ref(), DuckDbWorker) {
                return client.completion_assistant(request.clone()).await;
            }
        }

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(pool) = pool_handle.as_ref().and_then(|pool| match pool {
                PoolKind::Postgres(pool) => Some(pool.clone()),
                _ => None,
            }) {
                let db_config = connection_config(state, &request.connection_id).await;
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss)
                    && request.parent_name.as_deref().is_some_and(|name| !name.trim().is_empty())
                    && request.object_kinds.iter().any(db::CompletionAssistantObjectKind::is_routine_like)
                {
                    let response = db::postgres::opengauss_package_members(&pool, &request).await?;
                    // fallback_used marks "parent is not a package": continue with
                    // the ordinary routine completion instead of returning nothing.
                    if !response.fallback_used {
                        return Ok(response);
                    }
                }
                return if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss) {
                    // openGauss variant excludes package/private members from the
                    // ordinary routine lookup, so the fallback stays consistent
                    // with the package-aware path above.
                    db::postgres::opengauss_completion_assistant_search(&pool, &request).await
                } else {
                    db::postgres::completion_assistant_search(&pool, &request).await
                };
            }
        }

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(pool) = pool_handle.as_ref().and_then(|pool| match pool {
                PoolKind::Mysql(pool, mode) if *mode != MysqlMode::OceanBaseOracle => Some(pool.clone()),
                _ => None,
            }) {
                let db_config = connection_config(state, &request.connection_id).await;
                if db_config.as_ref().is_some_and(db::doris::is_config) {
                    pool.set_doris_metadata_defaults();
                }
                return db::mysql::completion_assistant_search(&pool, &request).await;
            }
        }

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                let db_config = connection_config(state, &request.connection_id).await;
                let mut client = client.lock().await;
                match client
                    .completion_assistant_search::<AgentCompletionAssistantResponse>(
                        &request,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await
                {
                    Ok(agent_response) => {
                        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle)
                            && request.object_kinds.iter().any(db::CompletionAssistantObjectKind::is_routine_like)
                            && !agent_response.routine_search_supported
                        {
                            // Older JDBC agents return a successful empty list for routine requests.
                            // Let the frontend retain its existing schema-list fallback only there.
                            return Err(
                                "OceanBase agent does not support filtered routine completion; update the agent"
                                    .to_string(),
                            );
                        }
                        let mut response = agent_response.response;
                        response.fallback_used = false;
                        return Ok(response);
                    }
                    Err(error) if is_agent_completion_assistant_unsupported(&error) => {
                        log::debug!(
                            "[schema][completion_assistant:agent-fallback] {} reason={}",
                            request_summary,
                            error
                        );
                    }
                    Err(error) => return Err(error),
                }
            }
        }

        let response = completion_assistant_fallback_core(state, &request).await;
        if let Ok(response) = &response {
            log::debug!(
                "[schema][completion_assistant:done] {} elapsed_ms={} candidates={} fallback_used={}",
                request_summary,
                started_at.elapsed().as_millis(),
                response.candidates.len(),
                response.fallback_used
            );
        }
        response
    })
    .await
}

fn is_agent_completion_assistant_unsupported(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("unknown method: completion_assistant_search_v1")
        || error.contains("method not found: completion_assistant_search_v1")
        || error.contains("completion assistant search is not supported")
}

/// True when an agent built against an older protocol does not implement a
/// table-partition RPC. A mixed-version deployment (new core, old agent) must
/// hide the Partitions tab rather than fail every probe, so callers degrade to
/// the default value instead of surfacing the error.
fn is_agent_partition_method_unsupported(error: &str, method: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains(method) && (error.contains("unknown method") || error.contains("method not found"))
}

async fn completion_assistant_fallback_core(
    state: &AppState,
    request: &db::CompletionAssistantRequest,
) -> Result<db::CompletionAssistantResponse, String> {
    let limit = request.max_results.unwrap_or(100).clamp(1, 1000);
    let kinds = if request.object_kinds.is_empty() {
        vec![db::CompletionAssistantObjectKind::Table, db::CompletionAssistantObjectKind::View]
    } else {
        request.object_kinds.clone()
    };
    let mut candidates = Vec::new();
    let schema = request.parent_schema.as_deref().or(request.schema.as_deref()).unwrap_or("");
    let filter = request.mask.trim().trim_matches('%');

    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::Schema)) {
        let schemas = list_schemas_core(state, &request.connection_id, &request.database).await?;
        for schema_name in schemas {
            if completion_name_matches(&schema_name, filter, request.match_mode.as_ref()) {
                candidates.push(db::CompletionAssistantCandidate {
                    name: schema_name.clone(),
                    kind: db::CompletionAssistantCandidateKind::Schema,
                    database: Some(request.database.clone()),
                    schema: Some(schema_name),
                    parent_schema: None,
                    parent_name: None,
                    comment: None,
                    data_type: None,
                    routine_id: None,
                    signature: None,
                });
            }
            if candidates.len() >= limit {
                return Ok(db::CompletionAssistantResponse { candidates, incomplete: true, fallback_used: true });
            }
        }
    }

    if kinds.iter().any(db::CompletionAssistantObjectKind::is_table_like) {
        let object_types = completion_table_object_types(&kinds);
        let tables = list_tables_core(
            state,
            &request.connection_id,
            &request.database,
            schema,
            if filter.is_empty() { None } else { Some(filter) },
            Some(limit),
            None,
            object_types.as_deref(),
            None,
        )
        .await?;
        for table in tables {
            let normalized_table_type = table.table_type.to_ascii_uppercase().replace(' ', "_");
            let kind = if normalized_table_type == "MATERIALIZED_VIEW" {
                db::CompletionAssistantCandidateKind::MaterializedView
            } else if normalized_table_type.contains("VIEW") {
                db::CompletionAssistantCandidateKind::View
            } else {
                db::CompletionAssistantCandidateKind::Table
            };
            candidates.push(db::CompletionAssistantCandidate {
                name: table.name,
                kind,
                database: Some(request.database.clone()),
                schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                parent_schema: table.parent_schema,
                parent_name: table.parent_name,
                comment: table.comment,
                data_type: None,
                routine_id: None,
                signature: None,
            });
            if candidates.len() >= limit {
                return Ok(db::CompletionAssistantResponse { candidates, incomplete: true, fallback_used: true });
            }
        }

        let completion_config = connection_config(state, &request.connection_id).await;
        if completion_config.as_ref().is_some_and(is_oracle_external_driver_config) && candidates.len() < limit {
            let remaining = limit - candidates.len();
            // The agent only keeps synonyms pointing at the object kinds this request asked
            // for, so a view-only completion must not surface table synonyms.
            let synonym_targets = oracle_completion_synonym_target_object_types(&kinds);
            match oracle_external_driver_completion_synonyms(state, request, schema, remaining, &synonym_targets).await {
                Ok(synonyms) => {
                    // `ROWNUM` caps the statement at `remaining` rows, so a full page means
                    // more synonym names were left for the next request.
                    let truncated = synonyms.len() >= remaining;
                    candidates.extend(synonyms);
                    if truncated {
                        return Ok(db::CompletionAssistantResponse {
                            candidates,
                            incomplete: true,
                            fallback_used: true,
                        });
                    }
                }
                Err(error) => log::debug!(
                    "[schema][completion_assistant:oracle-synonyms-failed] connection_id={} database={} schema={} error={}",
                    request.connection_id,
                    request.database,
                    schema,
                    error
                ),
            }
        }
    }

    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::Column)) {
        if let Some(table) = request.parent_name.as_deref().filter(|table| !table.trim().is_empty()) {
            let columns = get_columns_core(state, &request.connection_id, &request.database, schema, table).await?;
            for column in columns {
                if completion_name_matches(&column.name, filter, request.match_mode.as_ref()) {
                    candidates.push(db::CompletionAssistantCandidate {
                        name: column.name,
                        kind: db::CompletionAssistantCandidateKind::Column,
                        database: Some(request.database.clone()),
                        schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                        parent_schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                        parent_name: Some(table.to_string()),
                        comment: column.comment,
                        data_type: Some(column.data_type),
                        routine_id: None,
                        signature: None,
                    });
                }
                if candidates.len() >= limit {
                    return Ok(db::CompletionAssistantResponse { candidates, incomplete: true, fallback_used: true });
                }
            }
        }
    }

    Ok(db::CompletionAssistantResponse { candidates, incomplete: false, fallback_used: true })
}

/// Oracle synonyms for the table-name completion of a generic JDBC connection.
///
/// Native Oracle agents answer table-like completion from
/// `completion_assistant_search_v1`, which resolves `ALL_SYNONYMS` for the requested
/// owner; a `jdbc:oracle:` connection has no such assistant, so the fallback asks the
/// driver for the equivalent rows. A driver that rejects the statement (an older plugin,
/// a read-only account without `ALL_SYNONYMS` visibility, …) must not break completion at
/// all, so the caller keeps the table candidates and only logs the failure.
async fn oracle_external_driver_completion_synonyms(
    state: &AppState,
    request: &db::CompletionAssistantRequest,
    schema: &str,
    limit: usize,
    target_object_types: &[&str],
) -> Result<Vec<db::CompletionAssistantCandidate>, String> {
    if limit == 0 || target_object_types.is_empty() {
        return Ok(Vec::new());
    }
    let pool_key =
        state.get_or_create_metadata_pool_for_session(&request.connection_id, Some(&request.database), None).await?;
    let pool_handle = state.pool_handle(&pool_key).await;
    let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() else {
        return Ok(Vec::new());
    };
    let sql = oracle_completion_synonyms_sql(
        schema,
        &request.mask,
        request.match_mode.as_ref(),
        request.case_sensitive,
        limit,
        target_object_types,
    );
    let result: db::QueryResult = session
        .invoke_with_timeout(
            "executeQuery",
            serde_json::json!({
                "connection": config.as_ref(),
                "database": request.database,
                "schema": schema,
                "sql": sql,
                "maxRows": limit
            }),
            agent_metadata_timeout(Some(config.as_ref())),
        )
        .await?;

    let owner_index = result.columns.iter().position(|column| column.eq_ignore_ascii_case("owner"));
    let name_index = result.columns.iter().position(|column| column.eq_ignore_ascii_case("name"));
    Ok(result
        .rows
        .iter()
        .filter_map(|row| {
            let name = name_index.and_then(|index| row.get(index)).and_then(|value| value.as_str())?.to_string();
            let owner = owner_index
                .and_then(|index| row.get(index))
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .map(str::to_string);
            Some(db::CompletionAssistantCandidate {
                name,
                kind: db::CompletionAssistantCandidateKind::Table,
                database: Some(request.database.clone()),
                schema: owner,
                parent_schema: None,
                parent_name: None,
                comment: None,
                data_type: Some("SYNONYM".to_string()),
                routine_id: None,
                signature: None,
            })
        })
        .collect())
}

/// Object types a synonym may point at for this completion request, mirroring the
/// native agent's `oracleCompletionTableObjectTypes`.
fn oracle_completion_synonym_target_object_types(kinds: &[db::CompletionAssistantObjectKind]) -> Vec<&'static str> {
    let mut object_types = Vec::new();
    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::Table)) {
        object_types.push("TABLE");
    }
    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::View)) {
        object_types.push("VIEW");
    }
    object_types
}

fn completion_table_object_types(kinds: &[db::CompletionAssistantObjectKind]) -> Option<Vec<String>> {
    let mut object_types = Vec::new();
    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::Table)) {
        object_types.push("table".to_string());
    }
    if kinds.iter().any(|kind| matches!(kind, db::CompletionAssistantObjectKind::View)) {
        object_types.push("view".to_string());
    }
    if object_types.is_empty() {
        None
    } else {
        Some(object_types)
    }
}

fn completion_name_matches(name: &str, filter: &str, mode: Option<&db::CompletionAssistantMatchMode>) -> bool {
    if filter.is_empty() {
        return true;
    }
    let name = name.to_lowercase();
    let filter = filter.to_lowercase();
    match mode.unwrap_or(&db::CompletionAssistantMatchMode::Prefix) {
        db::CompletionAssistantMatchMode::Prefix => name.starts_with(&filter),
        db::CompletionAssistantMatchMode::Contains => name.contains(&filter),
    }
}

async fn list_object_statistics_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    exact_identity: bool,
    client_session_id: Option<&str>,
) -> Result<Vec<db::ObjectStatistics>, String> {
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let db_config = connection_config(state, connection_id).await;
    let pool_handle = state.pool_handle(&pool_key).await;
    try_sqlserver!(pool_handle, list_object_statistics, schema);
    if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
        // Generic JDBC connections have no `listObjectStatistics` RPC, so the
        // vendor statistics SQL is issued over the plugin's query channel.
        if let Some(dialect) = external_driver_statistics_dialect(config.as_ref()) {
            let config = config.clone();
            let session = session.clone();
            return external_driver_list_object_statistics(
                session,
                config.as_ref(),
                dialect,
                database,
                schema,
                exact_identity,
            )
            .await;
        }
    }
    if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::MongoDb) {
            return crate::mongo_ops::mongo_agent_list_object_statistics(&client, database).await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle) {
            let timeout_duration = agent_metadata_timeout(db_config.as_ref());
            return object_statistics_from_query_plan(
                "OceanBase Oracle",
                schema,
                oceanbase_oracle_object_statistics_query_plan(schema, exact_identity),
                |sql| {
                    let client = client.clone();
                    async move {
                        let mut client = client.lock().await;
                        agent_object_statistics_query(&mut client, database, schema, &sql, timeout_duration).await
                    }
                },
            )
            .await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle) {
            return oracle_agent_list_object_statistics(
                client,
                database,
                schema,
                exact_identity,
                agent_metadata_timeout(db_config.as_ref()),
            )
            .await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Dameng) {
            return dameng_agent_list_object_statistics(
                client,
                database,
                schema,
                agent_metadata_timeout(db_config.as_ref()),
            )
            .await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
            let timeout_duration = agent_metadata_timeout(db_config.as_ref());
            return object_statistics_from_query_plan(
                "Kingbase",
                schema,
                kingbase::object_statistics_query_plan(schema),
                |sql| {
                    let client = client.clone();
                    async move {
                        let mut client = client.lock().await;
                        agent_object_statistics_query(&mut client, database, schema, &sql, timeout_duration).await
                    }
                },
            )
            .await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Vastbase) {
            return agent_list_object_statistics(
                client,
                database,
                schema,
                vastbase_object_statistics_sql(schema),
                agent_metadata_timeout(db_config.as_ref()),
            )
            .await;
        }
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Gbase) {
            let sql = gbase8a_object_statistics_sql(database);
            return agent_list_object_statistics(
                client,
                database,
                schema,
                sql,
                agent_metadata_timeout(db_config.as_ref()),
            )
            .await;
        }
    }
    if let Some(client) = extract_pool!(pool_handle.as_ref(), VictoriaMetrics) {
        return db::victoriametrics_driver::list_object_statistics(&client).await;
    }
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    match &pool {
        PoolKind::Mysql(p, mode) => {
            if *mode == MysqlMode::OceanBaseOracle {
                object_statistics_from_query_plan(
                    "OceanBase Oracle",
                    schema,
                    oceanbase_oracle_object_statistics_query_plan(schema, exact_identity),
                    |sql| async move { db::mysql::execute_query(p, &sql, true).await },
                )
                .await
            } else if db_config.as_ref().is_some_and(db::manticoresearch::is_config) {
                Ok(vec![])
            } else {
                let include_mysql_details = db_config.as_ref().is_some_and(|config| {
                    config.db_type == DatabaseType::Mysql && !db::mysql_compatible::uses_show_metadata(config)
                });
                db::mysql::list_object_statistics_with_budget(
                    p,
                    database,
                    include_mysql_details,
                    mysql_object_statistics_budget(db_config.as_ref()),
                )
                .await
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => Ok(vec![]),
        PoolKind::Postgres(p) => db::postgres::list_object_statistics(p, schema).await,
        PoolKind::ClickHouse(client) => {
            db::clickhouse_driver::list_object_statistics(client, clickhouse_metadata_database(database, schema)).await
        }
        PoolKind::MongoDb(client) => db::mongo_driver::list_object_statistics(client, database).await,
        _ => Ok(vec![]),
    }
}

struct ObjectListOutcome {
    objects: Vec<db::ObjectInfo>,
    paging_applied: bool,
}

async fn list_native_postgres_objects(
    pool: &deadpool_postgres::Pool,
    config: &ConnectionConfig,
    schema: &str,
) -> Result<Vec<db::ObjectInfo>, String> {
    if config.db_type == DatabaseType::Redshift {
        db::postgres::list_redshift_objects(pool, schema, true, true).await
    } else {
        db::postgres::list_objects(pool, schema, true, true, false).await
    }
}

fn unpaged_object_list(objects: Vec<db::ObjectInfo>) -> ObjectListOutcome {
    ObjectListOutcome { objects, paging_applied: false }
}

#[allow(clippy::too_many_arguments)]
async fn list_objects_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    table_name_filter: Option<&TableNameFilter>,
    client_session_id: Option<&str>,
    options: &MetadataReadOptions,
) -> Result<ObjectListOutcome, String> {
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let db_config = connection_config(state, connection_id).await;
    if options.is_exact() {
        if let Some(result) = oracle_triggers::list_objects(
            state,
            &pool_key,
            db_config.as_ref(),
            database,
            schema,
            filter,
            limit,
            offset,
            object_types,
            table_name_filter,
            options,
        )
        .await?
        {
            return Ok(result);
        }
    }
    let force_local_table_name_filter = table_name_filter.is_some_and(|filter| !filter.is_empty());
    let (mysql_limit, mysql_offset) = if filter.is_none_or(|value| value.trim().is_empty())
        && table_name_filter.is_none_or(|filter| filter.is_empty())
    {
        (limit, offset)
    } else {
        (None, None)
    };

    {
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            if uses_presto_like_information_schema_tables(&config.db_type) {
                return external_driver_presto_like_objects(
                    session,
                    config.as_ref(),
                    database,
                    schema,
                    filter,
                    object_types,
                )
                .await
                .map(unpaged_object_list);
            }
            let mut params =
                serde_json::json!({ "connection": config.as_ref(), "database": database, "schema": schema });
            if let Some(filter) = filter.map(str::trim).filter(|value| !value.is_empty()) {
                params["filter"] = serde_json::json!(filter);
            }
            if let Some(object_types) = object_types {
                params["object_types"] = serde_json::json!(object_types);
            }
            let timeout = agent_metadata_timeout(Some(config.as_ref()));
            let mut objects =
                session.invoke_with_timeout::<Vec<db::ObjectInfo>>("listObjects", params, timeout).await?;
            if crate::connection::sql_database_type(&config) == DatabaseType::Kingbase
                && object_types_include_sequences(object_types)
            {
                // A sequence-only request has no other source of results. For mixed
                // requests keep the relations already returned by the plugin.
                let sequences_only =
                    object_types.is_some_and(|types| types.iter().all(|t| t.eq_ignore_ascii_case("SEQUENCE")));
                let sequences = agent_pg_sequence_objects(
                    pool_handle.as_ref().ok_or("Pool not found")?,
                    database,
                    schema,
                    timeout,
                    sequences_only,
                )
                .await?;
                objects = with_agent_pg_sequence_objects(objects, &sequences);
            }
            return Ok(unpaged_object_list(objects));
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
            let mut client = lock_sqlserver_metadata_client(&client).await?;
            return db::sqlserver::list_objects(&mut client, schema).await.map(unpaged_object_list);
        }
        if let Some(agent_client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let is_oracle = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle);
            let is_oceanbase = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle);
            // Type requests can use the shared Go handler's ROWNUM paging on
            // legacy/OCI profiles too; retain the old fallback for other kinds.
            let use_oracle_agent_paging = db_config.as_ref().is_some_and(is_default_oracle_agent_config)
                || (is_oracle && object_types_only_custom_types(object_types));
            let use_agent_paging = use_oracle_agent_paging || is_oceanbase;
            let filter_locally_after_oracle_comments = is_oracle
                && !object_types_only_custom_types(object_types)
                && !object_types.is_some_and(|types| types.len() == 1 && types[0].eq_ignore_ascii_case("INDEX"))
                && filter.is_some_and(|filter| !filter.trim().is_empty());
            let timeout_duration = agent_metadata_timeout(db_config.as_ref());
            let fallback_config = db_config.clone();
            if is_oracle && !use_oracle_agent_paging {
                return oracle_agent_list_objects(
                    agent_client,
                    database,
                    schema,
                    filter,
                    if force_local_table_name_filter { None } else { limit },
                    if force_local_table_name_filter { None } else { offset },
                    object_types,
                    false,
                    timeout_duration,
                )
                .await
                .map(|mut outcome| {
                    outcome.paging_applied &= !force_local_table_name_filter;
                    outcome
                });
            }
            // KingbaseES/Vastbase agents list relations, routines and types but
            // never sequences, so their pg_class-backed sequence list is merged
            // into whatever the agent returns (t8y2/dbx#9016).
            let sequence_objects = if db_config.as_ref().is_some_and(is_agent_pg_sequence_config)
                && object_types_include_sequences(object_types)
            {
                agent_pg_sequence_objects(
                    pool_handle.as_ref().ok_or("Pool not found")?,
                    database,
                    schema,
                    timeout_duration,
                    false,
                )
                .await?
            } else {
                Vec::new()
            };
            let mut client = agent_client.lock().await;
            let agent_filter = if filter_locally_after_oracle_comments { None } else { filter };
            let agent_limit = if filter_locally_after_oracle_comments || force_local_table_name_filter {
                None
            } else if use_agent_paging {
                limit
            } else {
                None
            };
            let agent_offset = if filter_locally_after_oracle_comments || force_local_table_name_filter {
                None
            } else if use_agent_paging {
                offset
            } else {
                None
            };
            match client
                .list_objects_constrained::<Vec<db::ObjectInfo>>(
                    database,
                    schema,
                    agent_filter,
                    agent_limit,
                    agent_offset,
                    object_types,
                    timeout_duration,
                )
                .await
            {
                Ok(objects) if is_oceanbase => {
                    return Ok(ObjectListOutcome { objects, paging_applied: !force_local_table_name_filter });
                }
                Ok(mut objects) if !objects.is_empty() => {
                    if is_oracle {
                        load_oracle_table_comments_for_objects(
                            &mut client,
                            database,
                            schema,
                            &mut objects,
                            timeout_duration,
                        )
                        .await?;
                    }
                    return Ok(ObjectListOutcome {
                        objects: with_agent_pg_sequence_objects(objects, &sequence_objects),
                        paging_applied: use_agent_paging
                            && !filter_locally_after_oracle_comments
                            && !force_local_table_name_filter,
                    });
                }
                Ok(objects) => {
                    if object_types_only_custom_types(object_types) {
                        // A dedicated type request: the agent is authoritative.
                        // The native fallback never lists types, so running it
                        // would turn a real empty schema or a catalog error into
                        // a misleading empty type group.
                        return Ok(unpaged_object_list(objects));
                    }
                    if let Some(config) = fallback_config.as_ref() {
                        match native_postgres_metadata_pool(state, connection_id, database, config).await {
                            Ok(Some(pool)) => {
                                let objects = list_native_postgres_objects(&pool, config, schema).await?;
                                return Ok(unpaged_object_list(with_agent_pg_sequence_objects(
                                    objects,
                                    &sequence_objects,
                                )));
                            }
                            Ok(None) => {}
                            Err(error) => {
                                log::warn!(
                                    "[schema][agent:list_objects:fallback-failed] connection_id={} database={} schema={} error={}",
                                    connection_id,
                                    database,
                                    schema,
                                    error
                                );
                            }
                        }
                    }
                    return Ok(unpaged_object_list(with_agent_pg_sequence_objects(objects, &sequence_objects)));
                }
                Err(agent_error) => {
                    if object_types_only_custom_types(object_types) {
                        // Preserve the type catalog error instead of masking it
                        // with a relation/function fallback that cannot serve
                        // user-defined types.
                        return Err(agent_error);
                    }
                    if let Some(config) = fallback_config.as_ref() {
                        if let Some(pool) =
                            native_postgres_metadata_pool(state, connection_id, database, config).await?
                        {
                            return list_native_postgres_objects(&pool, config, schema)
                                .await
                                .map(unpaged_object_list)
                                .map_err(|fallback_error| {
                                    crate::db::agent_driver::append_legacy_error_context(
                                        &agent_error,
                                        &format!("Native PostgreSQL metadata fallback failed: {fallback_error}"),
                                    )
                                });
                        }
                    }
                    return Err(agent_error);
                }
            }
        }
    }

    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

    match &pool {
        PoolKind::Mysql(p, mode) => {
            // Note: mysql and ob_oracle take different second args (database vs schema)
            if *mode == MysqlMode::OceanBaseOracle {
                db::ob_oracle::list_objects(p, schema).await.map(unpaged_object_list)
            } else if db_config.as_ref().is_some_and(db::manticoresearch::is_config) {
                db::manticoresearch::list_objects(p, database).await.map(unpaged_object_list)
            } else if db_config.as_ref().is_some_and(db::starrocks::is_config) {
                db::starrocks::list_table_objects(p, database).await.map(unpaged_object_list)
            } else if db_config.as_ref().is_some_and(db::oceanbase_mysql::is_config) {
                let mut objects = db::oceanbase_mysql::list_objects(p, database).await?;
                // The OceanBase MySQL branch only lists tables/materialized views and
                // routines; reuse the generic MySQL trigger/event queries so the object
                // browser counts match SHOW TRIGGERS / information_schema.EVENTS.
                let supplemental_types = vec!["TRIGGER".to_string(), "EVENT".to_string()];
                match db::mysql::list_objects(p, database, Some(&supplemental_types), None, None).await {
                    Ok(supplemental) => objects.extend(supplemental.objects),
                    Err(error) => log::warn!(
                        "Skipping triggers/events for OceanBase database `{database}` in object browser: {error}"
                    ),
                }
                Ok(unpaged_object_list(objects))
            } else if db_config.as_ref().is_some_and(db::mysql_compatible::uses_show_metadata) {
                db::mysql::list_table_objects_show(p, database).await.map(unpaged_object_list)
            } else if mysql_table_list_source_for_config(db_config.as_ref()) == MysqlTableListSource::ShowFullTables {
                db::mysql::list_objects_with_logical_tables(p, database, object_types, mysql_limit, mysql_offset)
                    .await
                    .map(|result| ObjectListOutcome { objects: result.objects, paging_applied: result.paging_applied })
            } else {
                read_mysql_browser(state, connection_id, database, &pool_key, p, |pool| async move {
                    db::mysql::list_objects(&pool, database, object_types, mysql_limit, mysql_offset).await
                })
                .await
                .map(|result| ObjectListOutcome { objects: result.objects, paging_applied: result.paging_applied })
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
            db::questdb::list_objects(p, schema).await.map(unpaged_object_list)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_cloudberry_config) => {
            db::cloudberry::list_objects(p, schema).await.map(unpaged_object_list)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift) => {
            let include_relations = object_types_include_relations(object_types);
            let include_routines = object_types_include_routines(object_types);
            db::postgres::list_redshift_objects(p, schema, include_relations, include_routines)
                .await
                .map(unpaged_object_list)
        }
        PoolKind::Postgres(p) => {
            let include_relations = object_types_include_relations(object_types);
            let include_routines = object_types_include_routines(object_types);
            let include_custom_types = db_config.as_ref().is_some_and(supports_pg_custom_type_objects)
                && object_types_include_custom_types(object_types);
            let mut objects = if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss) {
                // openGauss variant excludes package members (propackage=true)
                // from the top-level routine list; they are surfaced under
                // their PACKAGE nodes below.
                db::postgres::list_opengauss_objects(
                    p,
                    schema,
                    include_relations,
                    include_routines,
                    include_custom_types,
                )
                .await?
            } else if let Some(gp_caps) = state.greenplum_capabilities_for_pool(&pool_key, p, db_config.as_ref()).await
            {
                db::greenplum::list_objects(
                    p,
                    &gp_caps,
                    schema,
                    include_relations,
                    include_routines,
                    include_custom_types,
                )
                .await?
            } else {
                db::postgres::list_objects(p, schema, include_relations, include_routines, include_custom_types).await?
            };
            if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss) {
                let (include_package_spec, include_package_body) = object_types_include_packages(object_types);
                objects.extend(
                    db::postgres::list_opengauss_packages(p, schema, include_package_spec, include_package_body)
                        .await?,
                );
            }
            Ok(unpaged_object_list(objects))
        }
        _ => Ok(unpaged_object_list(
            list_tables_core(state, connection_id, database, schema, None, None, None, None, None)
                .await?
                .into_iter()
                .map(|table| db::ObjectInfo {
                    name: table.name,
                    object_type: table.table_type,
                    schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                    valid: None,
                    signature: None,
                    custom_type_kind: None,
                    has_members: None,
                    comment: table.comment,
                    created_at: None,
                    updated_at: None,
                    parent_schema: table.parent_schema,
                    parent_name: table.parent_name,
                    trigger: None,
                    xugu_type_members_expandable: None,
                })
                .collect(),
        )),
    }
}

async fn list_completion_objects_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    client_session_id: Option<&str>,
) -> Result<Vec<db::ObjectInfo>, String> {
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let db_config = connection_config(state, connection_id).await;

    let pool_handle = state.pool_handle(&pool_key).await;
    if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
        let config = config.clone();
        let session = session.clone();
        return session
            .invoke_with_timeout::<Vec<db::ObjectInfo>>(
                "listObjects",
                serde_json::json!({ "connection": config.as_ref(), "database": database, "schema": schema }),
                agent_metadata_timeout(Some(config.as_ref())),
            )
            .await
            .map(filter_completion_objects);
    }
    if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
        let is_oracle = db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle);
        let fallback_config = db_config.clone();
        let objects = if is_oracle {
            oracle_agent_list_objects(
                client,
                database,
                schema,
                None,
                None,
                None,
                None,
                false,
                agent_metadata_timeout(db_config.as_ref()),
            )
            .await?
            .objects
            .into_iter()
            .filter(|object| object.object_type != "INDEX")
            .collect()
        } else {
            let mut client = client.lock().await;
            match client
                .list_objects::<Vec<db::ObjectInfo>>(database, schema, agent_metadata_timeout(db_config.as_ref()))
                .await
            {
                Ok(objects) if !objects.is_empty() => objects,
                Ok(objects) => {
                    if let Some(config) = fallback_config.as_ref() {
                        match native_postgres_metadata_pool(state, connection_id, database, config).await {
                            Ok(Some(pool)) => {
                                return list_native_postgres_objects(&pool, config, schema)
                                    .await
                                    .map(filter_completion_objects)
                            }
                            Ok(None) => objects,
                            Err(error) => {
                                log::warn!(
                                    "[schema][agent:list_completion_objects:fallback-failed] connection_id={} database={} schema={} error={}",
                                    connection_id,
                                    database,
                                    schema,
                                    error
                                );
                                objects
                            }
                        }
                    } else {
                        objects
                    }
                }
                Err(agent_error) => {
                    if let Some(config) = fallback_config.as_ref() {
                        if let Some(pool) =
                            native_postgres_metadata_pool(state, connection_id, database, config).await?
                        {
                            return list_native_postgres_objects(&pool, config, schema)
                                .await
                                .map(filter_completion_objects)
                                .map_err(|fallback_error| {
                                    crate::db::agent_driver::append_legacy_error_context(
                                        &agent_error,
                                        &format!("Native PostgreSQL metadata fallback failed: {fallback_error}"),
                                    )
                                });
                        }
                    }
                    return Err(agent_error);
                }
            }
        };
        return Ok(filter_completion_objects(objects));
    }

    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    match &pool {
        PoolKind::Mysql(p, mode) if *mode != MysqlMode::OceanBaseOracle => {
            db::mysql::list_completion_objects(p, database).await
        }
        PoolKind::Mysql(p, mode) if *mode == MysqlMode::OceanBaseOracle => {
            db::ob_oracle::list_objects(p, schema).await.map(filter_completion_objects)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
            db::questdb::list_objects(p, schema).await.map(filter_completion_objects)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_cloudberry_config) => {
            db::cloudberry::list_objects(p, schema).await.map(filter_completion_objects)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift) => {
            db::postgres::list_redshift_objects(p, schema, false, true).await.map(filter_completion_objects)
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss) => {
            let mut objects = db::postgres::list_opengauss_objects(p, schema, false, true, false).await?;
            objects.extend(db::postgres::list_opengauss_packages(p, schema, true, true).await?);
            Ok(filter_completion_objects_with_packages(objects))
        }
        PoolKind::Postgres(p) => {
            if let Some(gp_caps) = state.greenplum_capabilities_for_pool(&pool_key, p, db_config.as_ref()).await {
                db::greenplum::list_objects(p, &gp_caps, schema, true, true, false).await.map(filter_completion_objects)
            } else {
                db::postgres::list_objects(p, schema, true, true, false).await.map(filter_completion_objects)
            }
        }
        PoolKind::SqlServer(_) => {
            let outcome = list_objects_once(
                state,
                connection_id,
                database,
                schema,
                None,
                None,
                None,
                None,
                None,
                None,
                &Default::default(),
            )
            .await?;
            Ok(filter_completion_objects(outcome.objects))
        }
        _ => Ok(Vec::new()),
    }
}

fn filter_completion_objects(objects: Vec<db::ObjectInfo>) -> Vec<db::ObjectInfo> {
    objects
        .into_iter()
        .filter(|object| {
            let object_type = object.object_type.to_ascii_uppercase();
            object_type.contains("PROCEDURE")
                || object_type.contains("FUNCTION")
                || object_type.contains("TRIGGER")
                || object_type.contains("PACKAGE")
                || object_type.contains("SEQUENCE")
        })
        .collect()
}

fn filter_completion_objects_with_packages(objects: Vec<db::ObjectInfo>) -> Vec<db::ObjectInfo> {
    filter_completion_objects(objects)
}

fn is_agent_postgres_metadata_fallback_config(config: &ConnectionConfig) -> bool {
    // HighGo and Vastbase can use the native PostgreSQL metadata path when their
    // agent returns no rows. UXDB is JDBC-only; opening a PostgreSQL fallback
    // connection there turns valid empty schemas into misleading DB errors.
    matches!(config.db_type, DatabaseType::Highgo | DatabaseType::Vastbase)
}

fn agent_postgres_extension_fallback_config(config: Option<&ConnectionConfig>) -> Option<&ConnectionConfig> {
    config.filter(|config| is_agent_postgres_metadata_fallback_config(config))
}

async fn native_postgres_metadata_pool(
    state: &AppState,
    connection_id: &str,
    database: &str,
    config: &ConnectionConfig,
) -> Result<Option<deadpool_postgres::Pool>, String> {
    if !is_agent_postgres_metadata_fallback_config(config) {
        return Ok(None);
    }

    let mut postgres_config = database_connection_config(config, Some(database));
    postgres_config.db_type = DatabaseType::Postgres;
    postgres_config.validate_native_url_params()?;
    let (host, port) = state.connection_host_port(connection_id, &postgres_config).await?;
    let url = connection_url_for_endpoint(&postgres_config, &host, port);
    let connect_timeout = Duration::from_secs(postgres_config.effective_connect_timeout_secs());
    db::postgres::connect(&url, connect_timeout).await.map(Some)
}

async fn retry_metadata_connection<T, F, Fut>(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    operation: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    retry_metadata_connection_for_session(state, connection_id, database, None, operation).await
}

pub(crate) async fn retry_metadata_connection_for_session<T, F, Fut>(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    client_session_id: Option<&str>,
    operation: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    Box::pin(run_metadata_connection_for_session(state, connection_id, database, client_session_id, true, operation))
        .await
}

pub(crate) async fn run_metadata_connection_for_session<T, F, Fut>(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    client_session_id: Option<&str>,
    allow_recovery: bool,
    mut operation: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    let db_type = {
        let configs = state.configs.read().await;
        configs.get(connection_id).map(|config| config.db_type)
    };
    let _metadata_permit = match db_type.filter(|db_type| uses_metadata_gate(*db_type)) {
        Some(db_type) => {
            Some(state.acquire_metadata_permit(connection_id, database, db_type, client_session_id).await?)
        }
        None => None,
    };
    if !allow_recovery {
        return operation().await;
    }
    let mut retried = false;
    let mut missing_pool_retry = false;
    loop {
        let result = operation().await;
        if result.as_ref().err().is_some_and(|error| error == "Pool not found") {
            if !missing_pool_retry {
                missing_pool_retry = true;
                log::debug!(
                    "[metadata:pool:missing-retry] connection_id={} database={}",
                    connection_id,
                    database.unwrap_or_default()
                );
                continue;
            }
            log::warn!(
                "[metadata:pool:missing] connection_id={} database={}",
                connection_id,
                database.unwrap_or_default()
            );
            return Err(crate::query::METADATA_POOL_BUSY_ERROR.to_string());
        }
        if result.as_ref().err().is_some_and(|error| crate::query::is_pool_saturation_error(error)) {
            log::warn!(
                "[metadata:pool:saturation] connection_id={} database={} error={}",
                connection_id,
                database.unwrap_or_default(),
                result.as_ref().err().map(String::as_str).unwrap_or_default()
            );
            return Err(crate::query::METADATA_POOL_BUSY_ERROR.to_string());
        }
        let recovery =
            result.as_ref().err().map(|error| metadata_recovery(db_type, error, retried)).unwrap_or_default();
        match recovery.action {
            MetadataErrorAction::ReplaceRuntime => {
                state
                    .detach_metadata_pool_after_recovery(
                        connection_id,
                        database,
                        client_session_id,
                        recovery.agent_session_id.as_deref(),
                        true,
                    )
                    .await;
                return result;
            }
            MetadataErrorAction::Discard => {
                state
                    .detach_metadata_pool_after_recovery(
                        connection_id,
                        database,
                        client_session_id,
                        recovery.agent_session_id.as_deref(),
                        false,
                    )
                    .await;
                return result;
            }
            MetadataErrorAction::Retry => {
                retried = true;
                if let Err(error) =
                    state.reconnect_metadata_pool_for_session(connection_id, database, client_session_id).await
                {
                    let reconnect_recovery = metadata_recovery(db_type, &error, true);
                    match reconnect_recovery.action {
                        MetadataErrorAction::ReplaceRuntime => {
                            state
                                .detach_metadata_pool_after_recovery(
                                    connection_id,
                                    database,
                                    client_session_id,
                                    reconnect_recovery.agent_session_id.as_deref(),
                                    true,
                                )
                                .await;
                        }
                        MetadataErrorAction::Retry | MetadataErrorAction::Discard => {
                            state
                                .detach_metadata_pool_after_recovery(
                                    connection_id,
                                    database,
                                    client_session_id,
                                    reconnect_recovery.agent_session_id.as_deref(),
                                    false,
                                )
                                .await;
                        }
                        MetadataErrorAction::Return => {}
                    }
                    return Err(error);
                }
            }
            MetadataErrorAction::Return => return result,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum MetadataErrorAction {
    Retry,
    Discard,
    ReplaceRuntime,
    #[default]
    Return,
}

#[derive(Debug, Default)]
struct MetadataRecovery {
    action: MetadataErrorAction,
    agent_session_id: Option<String>,
}

#[cfg(test)]
fn metadata_error_action(db_type: Option<DatabaseType>, error: &str, retried: bool) -> MetadataErrorAction {
    metadata_recovery(db_type, error, retried).action
}

fn metadata_recovery(db_type: Option<DatabaseType>, error: &str, retried: bool) -> MetadataRecovery {
    if db_type.is_some_and(|db_type| crate::database_capabilities::is_agent_type(&db_type)) {
        if let Some(error) = crate::db::agent_driver::try_agent_error_from_legacy(error) {
            let agent_session_id = error.session_id().map(str::to_string);
            let action = match RecoveryPolicy::decide(&error, RecoveryScope::ReadOnlyMetadata { retried }) {
                RecoveryDecision::RetryReadOnlyMetadata => MetadataErrorAction::Retry,
                RecoveryDecision::QuarantineSession => MetadataErrorAction::Discard,
                RecoveryDecision::ReplaceRuntime => MetadataErrorAction::ReplaceRuntime,
                RecoveryDecision::KeepSession => MetadataErrorAction::Return,
            };
            return MetadataRecovery { action, agent_session_id };
        }
    }

    let action = if !retried && is_retryable_metadata_error(error) {
        MetadataErrorAction::Retry
    } else if should_discard_pool_after_error(db_type, error) {
        MetadataErrorAction::Discard
    } else {
        MetadataErrorAction::Return
    };
    MetadataRecovery { action, agent_session_id: None }
}

#[cfg(test)]
async fn replace_metadata_runtime(
    state: &AppState,
    connection_id: &str,
    database: Option<&str>,
    client_session_id: Option<&str>,
) {
    state.replace_runtime_for_metadata_pool(connection_id, database, client_session_id).await;
}

fn is_retryable_metadata_error(error: &str) -> bool {
    if let Some(error) = crate::db::agent_driver::try_agent_error_from_legacy(error) {
        return RecoveryPolicy::decide(&error, RecoveryScope::ReadOnlyMetadata { retried: false })
            == RecoveryDecision::RetryReadOnlyMetadata;
    }
    crate::query::is_connection_error(error)
}

pub async fn get_columns_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    get_columns_core_for_session(state, connection_id, database, schema, table, None).await
}

pub async fn get_columns_core_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Result<Vec<db::ColumnInfo>, String> {
    get_columns_core_for_session_in_context(state, connection_id, database, schema, table, client_session_id, None)
        .await
}

/// Keep the selected OceanBase schema separate from an explicitly qualified object schema.
pub async fn get_columns_core_for_session_in_context(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
    current_schema: Option<&str>,
) -> Result<Vec<db::ColumnInfo>, String> {
    if connection_config(state, connection_id).await.is_some_and(|config| config.db_type == DatabaseType::MongoDb) {
        return Box::pin(mongodb_columns::get_columns(state, connection_id, database, table)).await;
    }
    if client_session_id.is_none() {
        let metadata_session = TableReadSession::open(state, connection_id, database, "columns").await?;
        if metadata_session.client_session_id().is_some() {
            let result = get_columns_core_for_session_inner_in_context(
                state,
                connection_id,
                database,
                schema,
                table,
                metadata_session.client_session_id(),
                false,
                current_schema,
            )
            .await;
            metadata_session.finish(state, connection_id, database, result.is_ok()).await;
            return result;
        }
    }
    if current_schema.is_none() {
        return get_columns_core_for_session_inner(
            state,
            connection_id,
            database,
            schema,
            table,
            client_session_id,
            true,
        )
        .await;
    }
    get_columns_core_for_session_inner_in_context(
        state,
        connection_id,
        database,
        schema,
        table,
        client_session_id,
        true,
        current_schema,
    )
    .await
}

async fn get_columns_core_for_session_inner(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
    use_client_session_context: bool,
) -> Result<Vec<db::ColumnInfo>, String> {
    get_columns_core_for_session_inner_in_context(
        state,
        connection_id,
        database,
        schema,
        table,
        client_session_id,
        use_client_session_context,
        None,
    )
    .await
}

async fn get_columns_core_for_session_inner_in_context(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
    use_client_session_context: bool,
    current_schema: Option<&str>,
) -> Result<Vec<db::ColumnInfo>, String> {
    get_columns_core_for_session_inner_with_pool(
        state,
        connection_id,
        database,
        schema,
        table,
        client_session_id,
        use_client_session_context,
        None,
        true,
        current_schema,
    )
    .await
}

async fn get_columns_core_for_existing_pool(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    pool_key: &str,
) -> Result<Vec<db::ColumnInfo>, String> {
    get_columns_core_for_session_inner_with_pool(
        state,
        connection_id,
        database,
        schema,
        table,
        None,
        true,
        Some(pool_key),
        false,
        None,
    )
    .await
}

async fn get_columns_core_for_session_inner_with_pool(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
    use_client_session_context: bool,
    existing_pool_key: Option<&str>,
    allow_recovery: bool,
    current_schema: Option<&str>,
) -> Result<Vec<db::ColumnInfo>, String> {
    let context_session_id = if use_client_session_context { client_session_id } else { None };
    let existing_pool_key = existing_pool_key.map(str::to_owned);
    let operation = || async {
        let pool_key = if let Some(pool_key) = existing_pool_key.as_deref() {
            pool_key.to_string()
        } else {
            Box::pin(state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id))
                .await?
        };
        let db_config = connection_config(state, connection_id).await;

        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::MongoDb) {
            let pool_handle = state.pool_handle(&pool_key).await.ok_or("Pool not found")?;
            return mongodb_columns::get_columns_from_existing_pool(&pool_handle, database, table).await;
        }

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
                let config = config.clone();
                let session = session.clone();
                if uses_presto_like_information_schema_tables(&config.db_type) {
                    return external_driver_presto_like_columns(session, config.as_ref(), database, schema, table)
                        .await;
                }
                let query_oracle_columns_first =
                    should_query_oracle_columns_via_sql_first(&config.db_type, context_session_id);
                // A `jdbc:oracle:` connection has no Oracle agent, and the JDBC driver only
                // reports the object it was asked for: synonyms (including PUBLIC ones) come
                // back without any row, so the schema tree loses the column types, comments
                // and primary keys of the target table (issue #8534). Resolve the synonym
                // through the driver before accepting that empty answer.
                let use_oracle_columns_sql_fallback = !query_oracle_columns_first
                    && (config.db_type == DatabaseType::Oracle || is_oracle_external_driver_config(config.as_ref()));
                if query_oracle_columns_first {
                    match external_driver_oracle_columns_via_sql(
                        session.clone(),
                        config.as_ref(),
                        database,
                        schema,
                        table,
                    )
                    .await
                    {
                        Ok(columns) if !columns.is_empty() => return Ok(columns),
                        Ok(_) => {}
                        Err(error) => {
                            log::warn!(
                                "[schema][external-driver:get_columns:oracle-primary-sql-failed] connection_id={} database={} schema={} table={} error={}",
                                connection_id,
                                database,
                                schema,
                                table,
                                error
                            );
                        }
                    }
                }
                let columns = session
                    .invoke_with_timeout::<Vec<db::ColumnInfo>>(
                        "getColumns",
                        serde_json::json!({
                            "connection": config.as_ref(),
                            "database": database,
                            "schema": schema,
                            "table": table,
                        }),
                        agent_metadata_timeout(Some(config.as_ref())),
                    )
                    .await?;
                if columns.is_empty() && use_oracle_columns_sql_fallback {
                    match external_driver_oracle_columns_via_sql(
                        session.clone(),
                        config.as_ref(),
                        database,
                        schema,
                        table,
                    )
                    .await
                    {
                        Ok(fallback_columns) if !fallback_columns.is_empty() => return Ok(fallback_columns),
                        Ok(_) => {}
                        Err(error) => {
                            log::warn!(
                                "[schema][external-driver:get_columns:oracle-fallback-failed] connection_id={} database={} schema={} table={} error={}",
                                connection_id,
                                database,
                                schema,
                                table,
                                error
                            );
                        }
                    }
                }
                return Ok(deduplicate_column_infos(columns));
            }
            #[cfg(feature = "duckdb-sidecar")]
            if let Some(client) = extract_pool!(pool_handle.as_ref(), DuckDbWorker) {
                let database = database.to_string();
                let schema = schema.to_string();
                let table = table.to_string();
                return client.list_columns(database, schema, table).await;
            }
            if let Some(client) = extract_pool!(pool_handle.as_ref(), ClickHouse) {
                return db::clickhouse_driver::get_columns(
                    &client,
                    clickhouse_metadata_database(database, schema),
                    table,
                )
                .await
                .map(deduplicate_column_infos);
            }
            if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb) {
                return db::influxdb_driver::get_columns(&client, database, table).await.map(deduplicate_column_infos);
            }
            if let Some(client) = extract_pool!(pool_handle.as_ref(), InfluxDb3) {
                return db::influxdb3_driver::get_columns(&client, database, table).await.map(deduplicate_column_infos);
            }
            if let Some(client) = extract_pool!(pool_handle.as_ref(), VictoriaMetrics) {
                return db::victoriametrics_driver::get_columns(&client, table).await.map(deduplicate_column_infos);
            }
            if let Some(linked) = crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema) {
                if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
                    let mut client = lock_sqlserver_metadata_client(&client).await?;
                    return db::sqlserver::get_linked_server_columns(
                        &mut client,
                        &linked.server,
                        &linked.catalog,
                        &linked.schema,
                        table,
                    )
                    .await
                    .map(deduplicate_column_infos);
                }
            }
            try_sqlserver!(pool_handle, get_columns, schema, table);
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                let fallback_config = db_config.clone();
                let mut client = client.lock().await;
                let oracle_sql_config = fallback_config
                    .as_ref()
                    .filter(|config| should_query_oracle_columns_via_sql_first(&config.db_type, context_session_id));
                let query_oracle_columns_first = oracle_sql_config.is_some();
                if let Some(config) = oracle_sql_config {
                    match oracle_columns_via_sql(
                        database,
                        schema,
                        table,
                        &mut client,
                        agent_metadata_timeout(Some(config)),
                    )
                    .await
                    {
                        Ok(columns) if !columns.is_empty() => return Ok(columns),
                        Ok(_) => {}
                        Err(error) => {
                            log::warn!(
                                "[schema][agent:get_columns:oracle-primary-sql-failed] connection_id={} database={} schema={} table={} error={}",
                                connection_id,
                                database,
                                schema,
                                table,
                                error
                            );
                        }
                    }
                }
                match client
                    .get_columns_in_context::<Vec<db::ColumnInfo>>(
                        database,
                        schema,
                        table,
                        current_schema.filter(|_| {
                            db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OceanbaseOracle)
                        }),
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await
                {
                    Ok(columns) if !columns.is_empty() => return Ok(deduplicate_column_infos(columns)),
                    Ok(columns) => {
                        if let Some(config) = fallback_config.as_ref() {
                            if config.db_type == DatabaseType::Oracle && !query_oracle_columns_first {
                                match oracle_columns_via_sql(
                                    database,
                                    schema,
                                    table,
                                    &mut client,
                                    agent_metadata_timeout(Some(config)),
                                )
                                .await
                                {
                                    Ok(fallback_columns) if !fallback_columns.is_empty() => {
                                        return Ok(fallback_columns)
                                    }
                                    Ok(_) => {}
                                    Err(error) => {
                                        log::warn!(
                                            "[schema][agent:get_columns:oracle-fallback-failed] connection_id={} database={} schema={} table={} error={}",
                                            connection_id,
                                            database,
                                            schema,
                                            table,
                                            error
                                        );
                                    }
                                }
                            }
                        }
                        if let Some(config) = fallback_config.as_ref().filter(|_| existing_pool_key.is_none()) {
                            match native_postgres_metadata_pool(state, connection_id, database, config).await {
                                Ok(Some(pool)) => {
                                    return db::postgres::get_columns(&pool, schema, table)
                                        .await
                                        .map(deduplicate_column_infos);
                                }
                                Ok(None) => return Ok(deduplicate_column_infos(columns)),
                                Err(error) => {
                                    log::warn!(
                                        "[schema][agent:get_columns:fallback-failed] connection_id={} database={} schema={} table={} error={}",
                                        connection_id,
                                        database,
                                        schema,
                                        table,
                                        error
                                    );
                                }
                            }
                        }
                        return Ok(deduplicate_column_infos(columns));
                    }
                    Err(agent_error) => {
                        if let Some(config) = fallback_config.as_ref().filter(|_| existing_pool_key.is_none()) {
                            if let Some(pool) =
                                native_postgres_metadata_pool(state, connection_id, database, config).await?
                            {
                                return db::postgres::get_columns(&pool, schema, table)
                                    .await
                                    .map(deduplicate_column_infos)
                                    .map_err(|fallback_error| {
                                        crate::db::agent_driver::append_legacy_error_context(
                                            &agent_error,
                                            &format!("Native PostgreSQL metadata fallback failed: {fallback_error}"),
                                        )
                                    });
                            }
                        }
                        return Err(agent_error);
                    }
                }
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Mysql(p, _) if db_config.as_ref().is_some_and(db::manticoresearch::is_config) => {
                let metadata_database = mysql_show_metadata_database_for_config(db_config.as_ref(), database);
                db::manticoresearch::get_columns(p, metadata_database, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Mysql(p, _) if db_config.as_ref().is_some_and(db::mysql_compatible::uses_show_metadata) => {
                // Resolve the metadata database exactly like the plain MySQL
                // branch below: a qualified `db.table` reference puts the
                // database in `schema` (MySQL-family two-part names), so an
                // empty or different tab/execution database must not send the
                // lookup to the wrong namespace (fixes #6590).
                let effective_db = mysql_table_metadata_catalog(database, schema);
                // Doris/StarRocks previously went straight to `SHOW COLUMNS` for
                // speed (see perf(doris) commit), but `SHOW COLUMNS` reports the
                // `Key` column as `YES`/`NO` rather than MySQL's `PRI`, so primary
                // keys were never detected. `get_columns` queries
                // information_schema.COLUMNS first — where `COLUMN_KEY = 'PRI'`
                // correctly identifies primary keys (and only real primary keys,
                // not duplicate-key sort columns) — and falls back to `SHOW COLUMNS`
                // automatically when information_schema is unavailable.
                db::mysql::get_columns(p, effective_db, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Mysql(p, mode) => {
                let effective_db = mysql_table_metadata_catalog(database, schema);
                dispatch_mysql!(p, mode, db::mysql::get_columns, db::ob_oracle::get_columns, effective_db, table)
                    .map(deduplicate_column_infos)
            }
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
                db::questdb::get_columns(p, schema, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Postgres(p)
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift) =>
            {
                db::postgres::get_redshift_columns(p, schema, table).await.map(deduplicate_column_infos)
            }
            // GaussDB / openGauss kernels cannot run the modern catalog tier, so
            // skip the destined-to-fail probe instead of paying it per relation
            // (issue #12324).
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_family_config) => {
                db::postgres::get_columns_compat_first(p, schema, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Postgres(p) => db::postgres::get_columns(p, schema, table).await.map(deduplicate_column_infos),
            PoolKind::Sqlite(p) => db::sqlite::get_columns(p, schema, table).await.map(deduplicate_column_infos),
            PoolKind::Rqlite(client) => {
                db::rqlite_driver::get_columns(client, schema, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Turso(client) => {
                db::turso_driver::get_columns(client, schema, table).await.map(deduplicate_column_infos)
            }
            PoolKind::CloudflareD1(client) => {
                db::cloudflare_d1_driver::get_columns(client, schema, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Elasticsearch(client) => {
                db::elasticsearch_driver::get_columns(client, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Easysearch(client) => {
                db::easysearch_driver::get_columns(client, table).await.map(deduplicate_column_infos)
            }
            PoolKind::CouchDb(client) => {
                db::couchdb_driver::get_columns(client, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Meilisearch(client) => {
                db::meilisearch_driver::get_columns(client, table).await.map(deduplicate_column_infos)
            }
            PoolKind::Salesforce(client) => {
                db::salesforce_driver::SfClient::get_columns(client, table).await.map(deduplicate_column_infos)
            }
            PoolKind::HBase(client) => {
                db::hbase_driver::get_columns(client, database, table).await.map(deduplicate_column_infos)
            }
            _ => Ok(vec![]),
        }
    };
    Box::pin(run_metadata_connection_for_session(
        state,
        connection_id,
        Some(database),
        client_session_id,
        allow_recovery,
        // 列元数据包含各驱动的异步状态，避免恢复循环在导出调用栈上同时保留多份。
        || Box::pin(operation()),
    ))
    .await
}

pub async fn get_sqlserver_column_metadata_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::sqlserver::SqlServerColumnMetadata>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        try_sqlserver!(pool_handle, get_column_metadata, schema, table);
        Err("SQL Server column metadata requires a native SQL Server connection".to_string())
    })
    .await
}

fn deduplicate_column_infos(columns: Vec<db::ColumnInfo>) -> Vec<db::ColumnInfo> {
    let mut result: Vec<db::ColumnInfo> = Vec::with_capacity(columns.len());
    for column in columns {
        if let Some(existing) = result.iter_mut().find(|existing| existing.name == column.name) {
            existing.is_primary_key |= column.is_primary_key;
            existing.is_unique |= column.is_unique;
            existing.is_nullable &= column.is_nullable;
            merge_optional_string(&mut existing.column_default, column.column_default);
            merge_optional_string(&mut existing.extra, column.extra);
            merge_optional_string(&mut existing.comment, column.comment);
            if existing.numeric_precision.is_none() {
                existing.numeric_precision = column.numeric_precision;
            }
            if existing.numeric_scale.is_none() {
                existing.numeric_scale = column.numeric_scale;
            }
            if existing.character_maximum_length.is_none() {
                existing.character_maximum_length = column.character_maximum_length;
            }
            if existing.data_type.trim().is_empty() && !column.data_type.trim().is_empty() {
                existing.data_type = column.data_type;
            }
            if existing.metadata_capabilities != column.metadata_capabilities {
                existing.metadata_capabilities = None;
            }
        } else {
            result.push(column);
        }
    }
    result
}

pub async fn get_all_columns_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::TableColumnsResult>, String> {
    let tables = list_tables_core(state, connection_id, database, schema, None, None, None, None, None).await?;

    let mut result: Vec<db::TableColumnsResult> = Vec::with_capacity(tables.len());
    for table in tables {
        match get_columns_core(state, connection_id, database, schema, &table.name).await {
            Ok(columns) => {
                result.push(db::TableColumnsResult { table_name: table.name, columns, error: None });
            }
            Err(e) => {
                log::warn!(
                    "[schema][get_all_columns] connection_id={} database={} schema={} table={} error={}",
                    connection_id,
                    database,
                    schema,
                    table.name,
                    e
                );
                result.push(db::TableColumnsResult { table_name: table.name, columns: Vec::new(), error: Some(e) });
            }
        }
    }

    Ok(result)
}

fn merge_optional_string(target: &mut Option<String>, candidate: Option<String>) {
    let Some(candidate) = candidate else {
        return;
    };
    if candidate.trim().is_empty() {
        if target.is_none() {
            *target = Some(candidate);
        }
        return;
    }
    if target.as_ref().is_none_or(|value| value.trim().is_empty()) {
        *target = Some(candidate);
    }
}

pub async fn list_indexes_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::IndexInfo>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Ok(vec![]);
    }
    let metadata_session = TableReadSession::open(state, connection_id, database, "indexes").await?;
    let result = list_indexes_core_for_session(
        state,
        connection_id,
        database,
        schema,
        table,
        metadata_session.client_session_id(),
    )
    .await;
    metadata_session.finish(state, connection_id, database, result.is_ok()).await;
    result
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceKeyInfo {
    pub columns: Vec<String>,
}

pub fn reference_keys_from_indexes(indexes: &[db::IndexInfo]) -> Vec<ReferenceKeyInfo> {
    let mut keys = Vec::new();
    for index in indexes {
        if !index.is_unique
            || index.filter.as_deref().is_some_and(|filter| !filter.trim().is_empty())
            || index.columns.is_empty()
            || index.key_is_expression.iter().any(|is_expression| *is_expression)
        {
            continue;
        }
        let columns = index.columns.iter().map(|column| column.trim().to_string()).collect::<Vec<_>>();
        let mut seen = HashSet::new();
        if columns.iter().any(|column| column.is_empty() || !seen.insert(column.as_str())) {
            continue;
        }
        let key = ReferenceKeyInfo { columns };
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

pub fn reference_key_columns_from_indexes(indexes: &[db::IndexInfo]) -> Vec<String> {
    reference_keys_from_indexes(indexes)
        .into_iter()
        .filter_map(|key| (key.columns.len() == 1).then(|| key.columns[0].clone()))
        .collect()
}

pub async fn list_reference_keys_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ReferenceKeyInfo>, String> {
    let indexes = list_indexes_core(state, connection_id, database, schema, table).await?;
    Ok(reference_keys_from_indexes(&indexes))
}

pub async fn list_reference_key_columns_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    let indexes = list_indexes_core(state, connection_id, database, schema, table).await?;
    Ok(reference_key_columns_from_indexes(&indexes))
}

async fn list_indexes_core_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Result<Vec<db::IndexInfo>, String> {
    retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
        let db_config = connection_config(state, connection_id).await;

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            try_sqlserver!(pool_handle, list_indexes, schema, table);
            if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
                if external_driver_uses_mysql_ddl(config.as_ref()) {
                    let config = config.clone();
                    let session = session.clone();
                    return external_driver_gaussdb_m_indexes(session, config.as_ref(), database, schema, table).await;
                }
                let config = config.clone();
                let session = session.clone();
                return session
                    .invoke_with_timeout::<Vec<db::IndexInfo>>(
                        "listIndexes",
                        serde_json::json!({
                            "connection": config.as_ref(),
                            "database": database,
                            "schema": schema,
                            "table": table,
                        }),
                        agent_metadata_timeout(Some(config.as_ref())),
                    )
                    .await;
            }
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                let mut client = client.lock().await;
                return client.list_indexes(database, schema, table, agent_metadata_timeout(db_config.as_ref())).await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Mysql(p, mode) => {
                if db_config.as_ref().is_some_and(db::manticoresearch::is_config) {
                    return db::manticoresearch::list_indexes(p, table).await;
                }
                if *mode == MysqlMode::OceanBaseOracle {
                    db::ob_oracle::list_indexes(p, schema, table).await
                } else if db_config.as_ref().is_some_and(db::starrocks::is_config) {
                    db::starrocks::list_indexes(p, mysql_table_metadata_catalog(database, schema), table).await
                } else if db_config.as_ref().is_some_and(db::doris::is_config) {
                    db::doris::list_indexes(p, mysql_table_metadata_catalog(database, schema), table).await
                } else {
                    db::mysql::list_indexes(p, mysql_table_metadata_catalog(database, schema), table).await
                }
            }
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
                db::questdb::list_indexes(p, schema, table).await
            }
            PoolKind::Postgres(_)
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift) =>
            {
                Ok(vec![])
            }
            // See `get_columns`: GaussDB / openGauss skip the modern index tier.
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_family_config) => {
                db::postgres::list_indexes_compat_first(p, schema, table).await
            }
            PoolKind::Postgres(p) => db::postgres::list_indexes(p, schema, table).await,
            PoolKind::Sqlite(p) => db::sqlite::list_indexes(p, schema, table).await,
            PoolKind::Rqlite(client) => db::rqlite_driver::list_indexes(client, schema, table).await,
            PoolKind::Turso(client) => db::turso_driver::list_indexes(client, schema, table).await,
            PoolKind::MongoDb(client) => db::mongo_driver::list_indexes(client, database, table).await,
            PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::list_indexes(client, schema, table).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_foreign_keys_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ForeignKeyInfo>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Ok(vec![]);
    }
    let metadata_session =
        EphemeralAgentMetadataSession::open(state, connection_id, Some(database), "foreign-keys").await;
    let result = list_foreign_keys_core_for_session(
        state,
        connection_id,
        database,
        schema,
        table,
        metadata_session.client_session_id(),
    )
    .await;
    metadata_session.finish(state, connection_id, Some(database)).await;
    result
}

pub async fn list_foreign_keys_for_database_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<HashMap<String, Vec<db::ForeignKeyInfo>>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Ok(HashMap::new());
    }
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
        match &pool {
            PoolKind::Mysql(p, mode)
                if *mode != MysqlMode::OceanBaseOracle
                    && !db_config.as_ref().is_some_and(db::mysql_compatible::uses_show_metadata) =>
            {
                db::mysql::list_foreign_keys_for_database(p, mysql_table_metadata_catalog(database, schema)).await
            }
            PoolKind::Mysql(_, _) => {
                Err("Database-wide foreign-key metadata is not supported for this MySQL variant".to_string())
            }
            _ => Err("Database-wide foreign-key metadata requires a native MySQL connection".to_string()),
        }
    })
    .await
}

/// One schema-compare side worth of metadata, keyed by the requested table name.
///
/// Tables without rows in a category simply keep an empty vector, so the
/// frontend can merge the batch onto its per-table detail objects without
/// special-casing missing keys.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDiffTableMetadataBatch {
    pub columns: HashMap<String, Vec<db::ColumnInfo>>,
    pub indexes: HashMap<String, Vec<db::IndexInfo>>,
    pub foreign_keys: HashMap<String, Vec<db::ForeignKeyInfo>>,
    pub triggers: HashMap<String, Vec<db::TriggerInfo>>,
}

/// Reads the columns, indexes, foreign keys and triggers of a whole table list
/// in a handful of schema-wide queries instead of four per table.
///
/// The schema-diff metadata gate admits one in-flight request per
/// (connection, database), so the per-table readers serialize a large compare
/// into thousands of round trips (#14405). All four categories share one pool
/// client lock: the gate is capacity one anyway, and holding it across the four
/// queries keeps a concurrent compare from interleaving its own queue between
/// this compare's categories. Only native SQL Server pools are supported; the
/// frontend routes other engines through the per-table readers.
pub async fn get_schema_diff_metadata_batch_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    tables: &[String],
    client_session_id: Option<&str>,
) -> Result<SchemaDiffTableMetadataBatch, String> {
    if tables.is_empty() {
        return Ok(SchemaDiffTableMetadataBatch::default());
    }
    if schema.trim().is_empty() || crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Err("Batched schema-diff metadata requires an explicit local SQL Server schema".to_string());
    }
    retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
            let mut client = lock_sqlserver_metadata_client(&client).await?;
            let columns = db::sqlserver::get_columns_for_tables(&mut client, schema, tables).await?;
            let indexes = db::sqlserver::list_indexes_for_tables(&mut client, schema, tables).await?;
            let foreign_keys = db::sqlserver::list_foreign_keys_for_tables(&mut client, schema, tables).await?;
            let triggers = db::sqlserver::list_triggers_for_tables(&mut client, schema, tables).await?;
            return Ok(SchemaDiffTableMetadataBatch { columns, indexes, foreign_keys, triggers });
        }
        Err("Batched schema-diff metadata requires a native SQL Server connection".to_string())
    })
    .await
}

pub(crate) async fn list_foreign_keys_core_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Result<Vec<db::ForeignKeyInfo>, String> {
    retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
        let db_config = connection_config(state, connection_id).await;

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            try_sqlserver!(pool_handle, list_foreign_keys, schema, table);
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                let mut client = client.lock().await;
                return client
                    .list_foreign_keys(database, schema, table, agent_metadata_timeout(db_config.as_ref()))
                    .await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Mysql(p, mode) => {
                if *mode == MysqlMode::OceanBaseOracle {
                    db::ob_oracle::list_foreign_keys(p, schema, table).await
                } else {
                    db::mysql::list_foreign_keys(p, mysql_table_metadata_catalog(database, schema), table).await
                }
            }
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_constraint_config) => {
                db::postgres::list_opengauss_foreign_keys(p, schema, table).await
            }
            PoolKind::Postgres(p) => db::postgres::list_foreign_keys(p, schema, table).await,
            PoolKind::Sqlite(p) => db::sqlite::list_foreign_keys(p, schema, table).await,
            PoolKind::Rqlite(client) => db::rqlite_driver::list_foreign_keys(client, schema, table).await,
            PoolKind::Turso(client) => db::turso_driver::list_foreign_keys(client, schema, table).await,
            PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::list_foreign_keys(client, schema, table).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_triggers_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::TriggerInfo>, String> {
    list_triggers_core_with_options(state, connection_id, database, schema, table, &Default::default()).await
}

pub async fn list_triggers_core_with_options(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    options: &MetadataReadOptions,
) -> Result<Vec<db::TriggerInfo>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Ok(vec![]);
    }
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
                let mut params = serde_json::json!({ "connection": config.as_ref(), "database": database, "schema": schema, "table": table });
                options.apply_to(&mut params);
                return match session.invoke_with_timeout("listTriggers", params, agent_metadata_timeout(Some(config.as_ref()))).await {
                    Err(error) if !options.is_exact() && crate::query::is_external_driver_method_unsupported(&error, "listTriggers") => Ok(Vec::new()),
                    result => result,
                };
            }
            try_sqlserver!(pool_handle, list_triggers, schema, table);
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                if options.is_exact() && db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle && !is_default_oracle_agent_config(config)) {
                    let mut reader = oracle_triggers::agent_reader(client, database, schema, agent_metadata_timeout(db_config.as_ref())).await;
                    return reader.list_triggers(schema, table).await;
                }
                let mut client = client.lock().await;
                let triggers = client
                    .list_triggers_with_options(
                        database,
                        schema,
                        table,
                        options,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await?;
                drop(client);
                drop(pool_handle);
                if options.is_exact() {
                    return Ok(triggers);
                }
                return oracle_table_triggers::enrich(state, connection_id, database, schema, table, triggers).await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Mysql(p, mode) => {
                if *mode == MysqlMode::OceanBaseOracle {
                    if options.is_exact() {
                        return oracle_triggers::pool_reader(p.clone()).await.list_triggers(schema, table).await;
                    }
                    db::ob_oracle::list_triggers(p, schema, table).await
                } else {
                    db::mysql::list_triggers(p, mysql_table_metadata_catalog(database, schema), table).await
                }
            }
            PoolKind::Postgres(p) => db::postgres::list_triggers(p, schema, table).await,
            PoolKind::Sqlite(p) => db::sqlite::list_triggers(p, schema, table).await,
            PoolKind::Rqlite(client) => db::rqlite_driver::list_triggers(client, schema, table).await,
            PoolKind::Turso(client) => db::turso_driver::list_triggers(client, schema, table).await,
            PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::list_triggers(client, schema, table).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

/// Lists structured constraints for a relation. Exposed generically so the
/// agent protocol and native drivers share one route; the built-in drivers
/// that implement it today are PostgreSQL, OpenGauss, SQL Server, and the
/// Xugu agent.
pub async fn list_constraints_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::ConstraintInfo>, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Ok(vec![]);
    }
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;

        {
            let pool_handle = state.pool_handle(&pool_key).await;
            try_sqlserver!(pool_handle, list_constraints, schema, table);
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                let mut client = client.lock().await;
                return client
                    .list_constraints(database, schema, table, agent_metadata_timeout(db_config.as_ref()))
                    .await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            // QuestDB speaks the PostgreSQL wire protocol but has no
            // constraint metadata, and Redshift does not enforce or expose
            // constraint definitions, so neither reports any.
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => Ok(vec![]),
            PoolKind::Postgres(_)
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift) =>
            {
                Ok(vec![])
            }
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_constraint_config) => {
                db::postgres::list_opengauss_constraints(p, schema, table).await
            }
            PoolKind::Postgres(p) => db::postgres::list_constraints(p, schema, table).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_partitions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::PartitionInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::Mysql(pool, mode)) = pool_handle.as_ref() {
            if *mode == MysqlMode::OceanBaseOracle {
                return db::ob_oracle::list_partitions(pool, schema, table).await;
            }
            if db_config.as_ref().is_some_and(supports_mysql_table_partitions) {
                return db::mysql::list_partitions(pool, mysql_table_metadata_catalog(database, schema), table).await;
            }
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let mut client = client.lock().await;
            return client.list_partitions(database, schema, table, agent_metadata_timeout(db_config.as_ref())).await;
        }
        Ok(vec![])
    })
    .await
}

/// PostgreSQL partition classification of a single table, used by the table
/// structure editor to decide whether `CREATE INDEX CONCURRENTLY` applies.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePartitionStatus {
    /// The table is a partitioned parent (`pg_class.relkind = 'p'`); PostgreSQL
    /// rejects `CREATE INDEX CONCURRENTLY` directly on it — the supported
    /// approach is building child indexes concurrently and attaching them.
    pub is_partitioned_parent: bool,
    /// The table is itself a partition of a parent (`pg_class.relispartition`).
    pub is_partition: bool,
    /// The table is a foreign table (`pg_class.relkind = 'f'`). PostgreSQL
    /// requires `COMMENT ON FOREIGN TABLE` (not `COMMENT ON TABLE`) for these,
    /// so the structure editor needs this to generate a working statement.
    #[serde(default)]
    pub is_foreign: bool,
}

pub async fn table_partition_status_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<TablePartitionStatus, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Postgres(pool)) => {
                let db_config = connection_config(state, connection_id).await;
                if let Some(gp_caps) = state.greenplum_capabilities_for_pool(&pool_key, pool, db_config.as_ref()).await
                {
                    let status = db::greenplum::get_table_partition_status(pool, &gp_caps, schema, table).await?;
                    return Ok(TablePartitionStatus {
                        is_partitioned_parent: status.is_partitioned_parent,
                        is_partition: status.is_partition,
                        is_foreign: status.is_foreign,
                    });
                }
                if db_config
                    .as_ref()
                    .is_some_and(|config| matches!(config.db_type, DatabaseType::Gaussdb | DatabaseType::OpenGauss))
                {
                    let partitioned = db::postgres::gaussdb_table_is_partitioned(pool, schema, table).await?;
                    return Ok(TablePartitionStatus {
                        is_partitioned_parent: partitioned,
                        is_partition: false,
                        is_foreign: false,
                    });
                }
                let info = db::postgres::get_table_partition_info(pool, schema, table).await?;
                Ok(TablePartitionStatus {
                    is_partitioned_parent: info.key.is_some(),
                    is_partition: info.is_partition,
                    is_foreign: info.is_foreign,
                })
            }
            Some(PoolKind::Mysql(pool, MysqlMode::OceanBaseOracle)) => {
                oracle_partitions::get_status_mysql_ob_oracle(pool, schema, table).await
            }
            Some(PoolKind::ExternalDriver { config, session, .. })
                if oracle_partitions::is_oracle_partition_dialect(config.as_ref()) =>
            {
                oracle_partitions::get_status_external_driver(
                    session.as_ref(),
                    config.as_ref(),
                    database,
                    schema,
                    table,
                )
                .await
            }
            Some(PoolKind::Agent(client)) => {
                // Resolve the config once: it gates the arm and feeds the RPC
                // timeout.
                let db_config = connection_config(state, connection_id).await;
                if db_config.as_ref().is_some_and(oracle_partitions::is_oracle_partition_dialect) {
                    return oracle_partitions::get_status_agent(
                        client,
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Goldendb) {
                    return goldendb_table_partition_status_from_agent(
                        client,
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Dameng) {
                    return dameng_table_partition_status_from_agent(
                        client,
                        database,
                        schema,
                        table,
                        db_config.as_ref().map(|config| config.username.as_str()),
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if !db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
                    return Ok(TablePartitionStatus::default());
                }
                let mut client = client.lock().await;
                match client
                    .get_table_partition_status::<TablePartitionStatus>(
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await
                {
                    Ok(status) => Ok(status),
                    Err(error) if is_agent_partition_method_unsupported(&error, "get_table_partition_status") => {
                        Ok(TablePartitionStatus::default())
                    }
                    Err(error) => Err(error),
                }
            }
            _ => Ok(TablePartitionStatus::default()),
        }
    })
    .await
}

/// Structured declarative partitioning view used by the table structure
/// editor. Native PostgreSQL pools and compatible agents (such as Kingbase)
/// provide the same response shape; unsupported pools return the default
/// all-false/empty value.
pub async fn get_table_partitioning_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<db::PgTablePartitioning, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Postgres(pool)) => {
                let db_config = connection_config(state, connection_id).await;
                if let Some(gp_caps) = state.greenplum_capabilities_for_pool(&pool_key, pool, db_config.as_ref()).await
                {
                    return db::greenplum::get_table_partitioning(pool, &gp_caps, schema, table).await;
                }
                if db_config
                    .as_ref()
                    .is_some_and(|config| matches!(config.db_type, DatabaseType::Gaussdb | DatabaseType::OpenGauss))
                {
                    return db::postgres::get_table_partitioning_gaussdb(pool, schema, table).await;
                }
                db::postgres::get_table_partitioning(pool, schema, table).await
            }
            Some(PoolKind::Mysql(pool, MysqlMode::OceanBaseOracle)) => {
                oracle_partitions::get_partitioning_mysql_ob_oracle(pool, schema, table).await
            }
            Some(PoolKind::ExternalDriver { config, session, .. })
                if oracle_partitions::is_oracle_partition_dialect(config.as_ref()) =>
            {
                oracle_partitions::get_partitioning_external_driver(
                    session.as_ref(),
                    config.as_ref(),
                    database,
                    schema,
                    table,
                )
                .await
            }
            Some(PoolKind::Agent(client)) => {
                // Resolve the config once: it gates the arm and feeds the RPC
                // timeout.
                let db_config = connection_config(state, connection_id).await;
                if db_config.as_ref().is_some_and(oracle_partitions::is_oracle_partition_dialect) {
                    return oracle_partitions::get_partitioning_agent(
                        client,
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Goldendb) {
                    return goldendb_table_partitioning_from_agent(
                        client,
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Dameng) {
                    return dameng_table_partitioning_from_agent(
                        client,
                        database,
                        schema,
                        table,
                        db_config.as_ref().map(|config| config.username.as_str()),
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await;
                }
                if !db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
                    return Ok(db::PgTablePartitioning::default());
                }
                let mut client = client.lock().await;
                match client
                    .get_table_partitioning::<db::PgTablePartitioning>(
                        database,
                        schema,
                        table,
                        agent_metadata_timeout(db_config.as_ref()),
                    )
                    .await
                {
                    Ok(partitioning) => Ok(partitioning),
                    Err(error) if is_agent_partition_method_unsupported(&error, "get_table_partitioning") => {
                        Ok(db::PgTablePartitioning::default())
                    }
                    Err(error) => Err(error),
                }
            }
            _ => Ok(db::PgTablePartitioning::default()),
        }
    })
    .await
}

fn escape_mysql_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "''")
}

fn mysql_partition_kind(method: Option<&str>) -> Option<db::PgPartitionKind> {
    let upper = method?.trim().to_ascii_uppercase();
    if upper.contains("RANGE") {
        Some(db::PgPartitionKind::Range)
    } else if upper.contains("LIST") {
        Some(db::PgPartitionKind::List)
    } else if upper.contains("HASH") || upper.contains("KEY") {
        Some(db::PgPartitionKind::Hash)
    } else {
        None
    }
}

fn cell_as_string(row: &[serde_json::Value], idx: usize) -> Option<String> {
    match row.get(idx)? {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        other => Some(other.to_string()),
    }
}

fn cell_as_i64(row: &[serde_json::Value], idx: usize) -> Option<i64> {
    match row.get(idx)? {
        serde_json::Value::Null => None,
        serde_json::Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_u64().and_then(|v| i64::try_from(v).ok()))
            .or_else(|| n.as_f64().filter(|v| v.is_finite()).map(|v| v as i64)),
        serde_json::Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

async fn goldendb_table_partition_status_from_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout: Option<std::time::Duration>,
) -> Result<TablePartitionStatus, String> {
    let mut client = client.lock().await;
    let effective_schema = if schema.trim().is_empty() { database } else { schema };
    let sql = format!(
        "SELECT 1 \
         FROM information_schema.PARTITIONS \
         WHERE TABLE_SCHEMA = '{}' \
           AND TABLE_NAME = '{}' \
           AND PARTITION_NAME IS NOT NULL \
         LIMIT 1",
        escape_mysql_literal(effective_schema),
        escape_mysql_literal(table)
    );
    match client
        .execute_query_with_timeout::<db::QueryResult>(
            agent_execute_query_params(
                &sql,
                if database.is_empty() { None } else { Some(database) },
                None,
                QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
            ),
            timeout,
        )
        .await
    {
        Ok(res) => Ok(TablePartitionStatus {
            is_partitioned_parent: !res.rows.is_empty(),
            is_partition: false,
            is_foreign: false,
        }),
        Err(err) => {
            log::warn!("[schema][goldendb:table_partition_status] schema={effective_schema} table={table} error={err}");
            Ok(TablePartitionStatus::default())
        }
    }
}

async fn goldendb_table_partitioning_from_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout: Option<std::time::Duration>,
) -> Result<db::PgTablePartitioning, String> {
    let mut client = client.lock().await;
    let effective_schema = if schema.trim().is_empty() { database } else { schema };
    let sql = format!(
        "SELECT PARTITION_NAME, SUBPARTITION_NAME, PARTITION_ORDINAL_POSITION, \
                PARTITION_METHOD, SUBPARTITION_METHOD, PARTITION_EXPRESSION, \
                SUBPARTITION_EXPRESSION, PARTITION_DESCRIPTION, \
                TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH \
         FROM information_schema.PARTITIONS \
         WHERE TABLE_SCHEMA = '{}' \
           AND TABLE_NAME = '{}' \
           AND PARTITION_NAME IS NOT NULL \
         ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION",
        escape_mysql_literal(effective_schema),
        escape_mysql_literal(table)
    );
    let result = match client
        .execute_query_with_timeout::<db::QueryResult>(
            agent_execute_query_params(
                &sql,
                if database.is_empty() { None } else { Some(database) },
                None,
                QueryExecutionOptions { max_rows: Some(2000), ..Default::default() },
            ),
            timeout,
        )
        .await
    {
        Ok(res) => res,
        Err(err) => {
            log::warn!("[schema][goldendb:get_table_partitioning] schema={effective_schema} table={table} error={err}");
            return Ok(db::PgTablePartitioning::default());
        }
    };

    Ok(goldendb_table_partitioning_from_query_result(effective_schema, &result))
}

fn goldendb_table_partitioning_from_query_result(
    effective_schema: &str,
    result: &db::QueryResult,
) -> db::PgTablePartitioning {
    if result.rows.is_empty() {
        return db::PgTablePartitioning::default();
    }

    let first_row = &result.rows[0];
    let top_method = cell_as_string(first_row, 3);
    let sub_method = cell_as_string(first_row, 4);
    let top_expr = cell_as_string(first_row, 5);
    let sub_expr = cell_as_string(first_row, 6);
    let top_strategy = mysql_partition_kind(top_method.as_deref());
    let sub_strategy = mysql_partition_kind(sub_method.as_deref());

    let mut nodes: Vec<db::PgPartitionNode> = Vec::new();
    let mut index_by_name: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    for row in &result.rows {
        let Some(part_name) = cell_as_string(row, 0) else {
            continue;
        };
        let subpart_name = cell_as_string(row, 1);
        let ordinal = cell_as_i64(row, 2);
        let description = cell_as_string(row, 7);
        let rows_est = cell_as_i64(row, 8);
        let data_len = cell_as_i64(row, 9).unwrap_or(0);
        let index_len = cell_as_i64(row, 10).unwrap_or(0);
        let total_bytes = if cell_as_i64(row, 9).is_some() || cell_as_i64(row, 10).is_some() {
            Some(data_len.saturating_add(index_len))
        } else {
            None
        };

        let bound_definition = description.clone().or_else(|| match (top_method.as_deref(), ordinal) {
            (Some(method), Some(pos)) => Some(format!("{method} #{pos}")),
            (Some(method), None) => Some(method.to_string()),
            _ => None,
        });

        let parent_idx = if let Some(&idx) = index_by_name.get(&part_name) {
            idx
        } else {
            let idx = nodes.len();
            index_by_name.insert(part_name.clone(), idx);
            nodes.push(db::PgPartitionNode {
                schema: effective_schema.to_string(),
                name: part_name.clone(),
                strategy: if subpart_name.is_some() { sub_strategy } else { None },
                key_definition: if subpart_name.is_some() { sub_expr.clone() } else { None },
                bound: None,
                bound_definition: bound_definition.clone(),
                is_leaf: subpart_name.is_none(),
                row_estimate: if subpart_name.is_some() { Some(0) } else { rows_est },
                total_bytes: if subpart_name.is_some() { Some(0) } else { total_bytes },
                tablespace: None,
                children: Vec::new(),
            });
            idx
        };

        if let Some(sub_name) = subpart_name {
            let parent = &mut nodes[parent_idx];
            parent.is_leaf = false;
            if let Some(r) = rows_est {
                parent.row_estimate = Some(parent.row_estimate.unwrap_or(0).saturating_add(r));
            }
            if let Some(b) = total_bytes {
                parent.total_bytes = Some(parent.total_bytes.unwrap_or(0).saturating_add(b));
            }
            parent.children.push(db::PgPartitionNode {
                schema: effective_schema.to_string(),
                name: sub_name,
                strategy: None,
                key_definition: None,
                bound: None,
                bound_definition: sub_method.clone(),
                is_leaf: true,
                row_estimate: rows_est,
                total_bytes,
                tablespace: None,
                children: Vec::new(),
            });
        }
    }

    db::PgTablePartitioning {
        is_partitioned: !nodes.is_empty(),
        is_partition: false,
        parent: None,
        parent_schema: None,
        parent_table: None,
        own_bound: None,
        strategy: top_strategy,
        key_definition: top_expr.clone(),
        key_columns: Vec::new(),
        key_expression: top_expr,
        default_partition: None,
        partitions: nodes,
        server_version_num: None,
    }
}

fn dameng_effective_partition_schema<'a>(database: &'a str, schema: &'a str) -> &'a str {
    if !schema.trim().is_empty() {
        schema
    } else if !database.trim().is_empty() {
        database
    } else {
        ""
    }
}

fn dameng_partition_owner_expr(effective_schema: &str) -> String {
    if effective_schema.trim().is_empty() {
        "NVL(SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), USER)".to_string()
    } else {
        sql_string(effective_schema)
    }
}

fn dameng_user_views_allowed(effective_schema: &str, connected_username: Option<&str>) -> bool {
    let trimmed = effective_schema.trim();
    if trimmed.is_empty() {
        return true;
    }
    connected_username.is_some_and(|user| !user.trim().is_empty() && user.trim().eq_ignore_ascii_case(trimmed))
}

fn dameng_partition_status_sql(effective_schema: &str, table: &str, use_user_views: bool) -> String {
    if use_user_views {
        format!(
            "SELECT /*+ PARALLEL(1) */ 1 \
             FROM USER_PART_TABLES \
             WHERE TABLE_NAME = {}",
            sql_string(table)
        )
    } else {
        format!(
            "SELECT /*+ PARALLEL(1) */ 1 \
             FROM ALL_PART_TABLES \
             WHERE OWNER = {} AND TABLE_NAME = {}",
            dameng_partition_owner_expr(effective_schema),
            sql_string(table)
        )
    }
}

fn dameng_part_table_info_sql(effective_schema: &str, table: &str, use_user_views: bool) -> String {
    if use_user_views {
        format!(
            "SELECT /*+ PARALLEL(1) */ PARTITIONING_TYPE, SUBPARTITIONING_TYPE \
             FROM USER_PART_TABLES \
             WHERE TABLE_NAME = {}",
            sql_string(table)
        )
    } else {
        format!(
            "SELECT /*+ PARALLEL(1) */ PARTITIONING_TYPE, SUBPARTITIONING_TYPE \
             FROM ALL_PART_TABLES \
             WHERE OWNER = {} AND TABLE_NAME = {}",
            dameng_partition_owner_expr(effective_schema),
            sql_string(table)
        )
    }
}

fn dameng_part_key_columns_sql(
    effective_schema: &str,
    table: &str,
    subpartition: bool,
    use_user_views: bool,
) -> String {
    let view = match (use_user_views, subpartition) {
        (true, false) => "USER_PART_KEY_COLUMNS",
        (true, true) => "USER_SUBPART_KEY_COLUMNS",
        (false, false) => "ALL_PART_KEY_COLUMNS",
        (false, true) => "ALL_SUBPART_KEY_COLUMNS",
    };
    if use_user_views {
        format!(
            "SELECT /*+ PARALLEL(1) */ COLUMN_NAME \
             FROM {view} \
             WHERE NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            sql_string(table)
        )
    } else {
        format!(
            "SELECT /*+ PARALLEL(1) */ COLUMN_NAME \
             FROM {view} \
             WHERE OWNER = {} AND NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            dameng_partition_owner_expr(effective_schema),
            sql_string(table)
        )
    }
}

fn dameng_tab_partitions_sql(effective_schema: &str, table: &str, use_user_views: bool) -> String {
    // HIGH_VALUE is a LONG column in DM8/Oracle; place it first in SELECT.
    if use_user_views {
        format!(
            "SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, PARTITION_POSITION, NUM_ROWS \
             FROM USER_TAB_PARTITIONS \
             WHERE TABLE_NAME = {} \
             ORDER BY PARTITION_POSITION, PARTITION_NAME",
            sql_string(table)
        )
    } else {
        format!(
            "SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, PARTITION_POSITION, NUM_ROWS \
             FROM ALL_TAB_PARTITIONS \
             WHERE TABLE_OWNER = {} AND TABLE_NAME = {} \
             ORDER BY PARTITION_POSITION, PARTITION_NAME",
            dameng_partition_owner_expr(effective_schema),
            sql_string(table)
        )
    }
}

fn dameng_tab_subpartitions_sql(effective_schema: &str, table: &str, use_user_views: bool) -> String {
    // HIGH_VALUE is a LONG column in DM8/Oracle; place it first in SELECT.
    if use_user_views {
        format!(
            "SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, SUBPARTITION_NAME, SUBPARTITION_POSITION \
             FROM USER_TAB_SUBPARTITIONS \
             WHERE TABLE_NAME = {} \
             ORDER BY PARTITION_NAME, SUBPARTITION_POSITION, SUBPARTITION_NAME",
            sql_string(table)
        )
    } else {
        format!(
            "SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, SUBPARTITION_NAME, SUBPARTITION_POSITION \
             FROM ALL_TAB_SUBPARTITIONS \
             WHERE TABLE_OWNER = {} AND TABLE_NAME = {} \
             ORDER BY PARTITION_NAME, SUBPARTITION_POSITION, SUBPARTITION_NAME",
            dameng_partition_owner_expr(effective_schema),
            sql_string(table)
        )
    }
}

fn dameng_partition_kind(method: Option<&str>) -> Option<db::PgPartitionKind> {
    let upper = method?.trim().to_ascii_uppercase();
    if upper.is_empty() || upper == "NONE" {
        return None;
    }
    if upper.contains("RANGE") || upper.contains("INTERVAL") {
        Some(db::PgPartitionKind::Range)
    } else if upper.contains("LIST") {
        Some(db::PgPartitionKind::List)
    } else if upper.contains("HASH") {
        Some(db::PgPartitionKind::Hash)
    } else {
        None
    }
}

fn dameng_partition_key_definition(strategy_raw: Option<&str>, key_columns: &[String]) -> Option<String> {
    if key_columns.is_empty() {
        return None;
    }
    let cols = key_columns.join(", ");
    match strategy_raw.map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NONE")) {
        Some(strategy) => Some(format!("{strategy} ({cols})")),
        None => Some(cols),
    }
}

fn dameng_partition_bound_definition(
    strategy_raw: Option<&str>,
    high_value: Option<&str>,
    position: Option<i64>,
) -> (Option<db::PgPartitionBound>, Option<String>) {
    let upper_strategy = strategy_raw.map(|s| s.trim().to_ascii_uppercase()).unwrap_or_default();
    if let Some(hv) = high_value.map(str::trim).filter(|s| !s.is_empty()) {
        if upper_strategy.contains("LIST") && hv.eq_ignore_ascii_case("DEFAULT") {
            return (Some(db::PgPartitionBound::Default), Some("DEFAULT".to_string()));
        }
        if upper_strategy.contains("RANGE") || upper_strategy.contains("INTERVAL") {
            return (None, Some(format!("VALUES LESS THAN ({hv})")));
        }
        if upper_strategy.contains("LIST") {
            return (None, Some(format!("VALUES ({hv})")));
        }
        return (None, Some(hv.to_string()));
    }
    match (strategy_raw.map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NONE")), position) {
        (Some(method), Some(pos)) => (None, Some(format!("{method} #{pos}"))),
        (Some(method), None) => (None, Some(method.to_string())),
        _ => (None, None),
    }
}

fn dameng_partition_dictionary_unavailable(error: &str) -> bool {
    use db::agent_driver::{try_agent_error_from_legacy, AgentCallError, AgentErrorCategory};

    let (message, code) = match try_agent_error_from_legacy(error) {
        Some(AgentCallError::Structured { context, message, .. }) if context.category == AgentErrorCategory::Sql => {
            (message, context.vendor_code)
        }
        Some(AgentCallError::Legacy { hints, message, .. })
            if matches!(hints.category, None | Some(AgentErrorCategory::Sql)) =>
        {
            (message, None)
        }
        Some(_) => return false,
        None => (error.to_owned(), None),
    };
    let lower = message.to_ascii_lowercase();
    if crate::query::is_connection_error(&message) || lower.contains("timeout") || lower.contains("超时") {
        return false;
    }
    // Match DamengAgent's missing-view and privilege errors only. Other failures
    // must reach metadata recovery instead of being cached as an empty table.
    code == Some(-5669)
        || ["-5669", "权限", "privilege", "permission denied", "access denied", "not authorized"]
            .iter()
            .any(|marker| lower.contains(marker))
        || (["all_", "user_"].iter().any(|scope| {
            ["part_tables", "tab_partitions", "tab_subpartitions", "part_key_columns", "subpart_key_columns"]
                .iter()
                .any(|view| lower.contains(&format!("{scope}{view}")))
        }) && (code == Some(-2106)
            || ["-2106", "无效的表或视图名", "invalid table or view", "not exist", "not found"]
                .iter()
                .any(|marker| lower.contains(marker))))
}

async fn dameng_execute_partition_query(
    client: &mut db::agent_driver::AgentDriverClient,
    sql_for_view: impl Fn(bool) -> String,
    allow_user_fallback: bool,
    page_size: usize,
    timeout: Option<Duration>,
) -> Result<Option<db::QueryResult>, String> {
    for user_view in [false, true] {
        if user_view && !allow_user_fallback {
            break;
        }
        let sql = sql_for_view(user_view);
        let mut result: Option<db::QueryResult> = None;
        loop {
            let offset = result.as_ref().map_or(0, |res| res.rows.len());
            let page_sql = format!("{sql} LIMIT {page_size} OFFSET {offset}");
            let params = agent_execute_query_params(
                &page_sql,
                None,
                None,
                QueryExecutionOptions { max_rows: Some(page_size), ..Default::default() },
            );
            let page = match client.execute_query_with_timeout::<db::QueryResult>(params, timeout).await {
                Ok(page) => page,
                Err(error) if offset == 0 && dameng_partition_dictionary_unavailable(&error) => break,
                Err(error) => return Err(error),
            };
            let more = page.truncated || page.has_more || (page_size > 1 && page.rows.len() == page_size);
            if more && page.rows.is_empty() {
                return Err("Dameng partition metadata was truncated without returning a row".to_string());
            }
            if let Some(result) = result.as_mut() {
                result.rows.extend(page.rows);
                result.truncated = page.truncated;
                result.has_more = page.has_more;
            } else {
                result = Some(page);
            }
            if !more {
                return Ok(result);
            }
        }
    }
    Ok(None)
}

async fn dameng_table_partition_status_from_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    connected_username: Option<&str>,
    timeout: Option<Duration>,
) -> Result<TablePartitionStatus, String> {
    if table.trim().is_empty() {
        return Ok(TablePartitionStatus::default());
    }
    let mut client = client.lock().await;
    let schema = dameng_effective_partition_schema(database, schema);
    let result = dameng_execute_partition_query(
        &mut client,
        |user| dameng_partition_status_sql(schema, table, user),
        dameng_user_views_allowed(schema, connected_username),
        1,
        timeout,
    )
    .await?;
    Ok(TablePartitionStatus {
        is_partitioned_parent: result.is_some_and(|res| !res.rows.is_empty()),
        ..Default::default()
    })
}

async fn dameng_table_partitioning_from_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    connected_username: Option<&str>,
    timeout: Option<Duration>,
) -> Result<db::PgTablePartitioning, String> {
    if table.trim().is_empty() {
        return Ok(db::PgTablePartitioning::default());
    }
    let mut client = client.lock().await;
    let schema = dameng_effective_partition_schema(database, schema);
    let allow_user = dameng_user_views_allowed(schema, connected_username);
    let Some(table_info) = dameng_execute_partition_query(
        &mut client,
        |user| dameng_part_table_info_sql(schema, table, user),
        allow_user,
        1,
        timeout,
    )
    .await?
    else {
        return Ok(db::PgTablePartitioning::default());
    };
    let Some(info) = table_info.rows.first() else {
        return Ok(db::PgTablePartitioning::default());
    };
    let has_subpartitions = cell_as_string(info, 1)
        .is_some_and(|method| !method.trim().is_empty() && !method.trim().eq_ignore_ascii_case("NONE"));

    const PAGE_SIZE: usize = 2_000;
    let Some(partitions) = dameng_execute_partition_query(
        &mut client,
        |user| dameng_tab_partitions_sql(schema, table, user),
        allow_user,
        PAGE_SIZE,
        timeout,
    )
    .await?
    else {
        return Ok(db::PgTablePartitioning::default());
    };
    let part_keys = dameng_execute_partition_query(
        &mut client,
        |user| dameng_part_key_columns_sql(schema, table, false, user),
        allow_user,
        PAGE_SIZE,
        timeout,
    )
    .await?;
    let (subpart_keys, subpartitions) = if has_subpartitions {
        let keys = dameng_execute_partition_query(
            &mut client,
            |user| dameng_part_key_columns_sql(schema, table, true, user),
            allow_user,
            PAGE_SIZE,
            timeout,
        )
        .await?;
        let subs = dameng_execute_partition_query(
            &mut client,
            |user| dameng_tab_subpartitions_sql(schema, table, user),
            allow_user,
            PAGE_SIZE,
            timeout,
        )
        .await?;
        (keys, subs)
    } else {
        (None, None)
    };

    Ok(dameng_table_partitioning_from_query_results(
        schema,
        &table_info,
        part_keys.as_ref(),
        subpart_keys.as_ref(),
        &partitions,
        subpartitions.as_ref(),
    ))
}

fn dameng_table_partitioning_from_query_results(
    effective_schema: &str,
    table_info: &db::QueryResult,
    part_keys: Option<&db::QueryResult>,
    subpart_keys: Option<&db::QueryResult>,
    partitions: &db::QueryResult,
    subpartitions: Option<&db::QueryResult>,
) -> db::PgTablePartitioning {
    if table_info.rows.is_empty() {
        return db::PgTablePartitioning::default();
    }

    let top_method = cell_as_string(&table_info.rows[0], 0);
    let sub_method =
        cell_as_string(&table_info.rows[0], 1).filter(|method| !method.trim().eq_ignore_ascii_case("NONE"));
    let top_strategy = dameng_partition_kind(top_method.as_deref());
    let sub_strategy = dameng_partition_kind(sub_method.as_deref());

    let key_columns: Vec<String> = part_keys
        .map(|result| result.rows.iter().filter_map(|row| cell_as_string(row, 0)).collect())
        .unwrap_or_default();
    let sub_key_columns: Vec<String> = subpart_keys
        .map(|result| result.rows.iter().filter_map(|row| cell_as_string(row, 0)).collect())
        .unwrap_or_default();
    let key_definition = dameng_partition_key_definition(top_method.as_deref(), &key_columns);
    let sub_key_definition = dameng_partition_key_definition(sub_method.as_deref(), &sub_key_columns);

    let mut nodes: Vec<db::PgPartitionNode> = Vec::new();
    let mut index_by_name: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut default_partition: Option<String> = None;

    for row in &partitions.rows {
        let high_value = cell_as_string(row, 0);
        let Some(part_name) = cell_as_string(row, 1) else {
            continue;
        };
        let position = cell_as_i64(row, 2);
        let row_estimate = cell_as_i64(row, 3).filter(|count| *count >= 0);
        let (bound, bound_definition) =
            dameng_partition_bound_definition(top_method.as_deref(), high_value.as_deref(), position);
        if matches!(bound, Some(db::PgPartitionBound::Default)) && default_partition.is_none() {
            default_partition = Some(part_name.clone());
        }
        let idx = nodes.len();
        index_by_name.insert(part_name.clone(), idx);
        nodes.push(db::PgPartitionNode {
            schema: effective_schema.to_string(),
            name: part_name,
            strategy: None,
            key_definition: None,
            bound,
            bound_definition,
            is_leaf: true,
            row_estimate,
            total_bytes: None,
            tablespace: None,
            children: Vec::new(),
        });
    }

    if let Some(sub_rows) = subpartitions {
        for row in &sub_rows.rows {
            let high_value = cell_as_string(row, 0);
            let Some(parent_name) = cell_as_string(row, 1) else {
                continue;
            };
            let Some(sub_name) = cell_as_string(row, 2) else {
                continue;
            };
            let sub_position = cell_as_i64(row, 3);
            let (bound, bound_definition) =
                dameng_partition_bound_definition(sub_method.as_deref(), high_value.as_deref(), sub_position);

            let parent_idx = if let Some(&idx) = index_by_name.get(&parent_name) {
                idx
            } else {
                let idx = nodes.len();
                index_by_name.insert(parent_name.clone(), idx);
                nodes.push(db::PgPartitionNode {
                    schema: effective_schema.to_string(),
                    name: parent_name,
                    strategy: sub_strategy,
                    key_definition: sub_key_definition.clone(),
                    bound: None,
                    bound_definition: None,
                    is_leaf: false,
                    row_estimate: None,
                    total_bytes: None,
                    tablespace: None,
                    children: Vec::new(),
                });
                idx
            };

            let parent = &mut nodes[parent_idx];
            parent.is_leaf = false;
            parent.strategy = sub_strategy;
            parent.key_definition = sub_key_definition.clone();
            parent.children.push(db::PgPartitionNode {
                schema: effective_schema.to_string(),
                name: sub_name,
                strategy: None,
                key_definition: None,
                bound,
                bound_definition,
                is_leaf: true,
                row_estimate: None,
                total_bytes: None,
                tablespace: None,
                children: Vec::new(),
            });
        }
    }

    db::PgTablePartitioning {
        is_partitioned: !nodes.is_empty() || top_strategy.is_some(),
        is_partition: false,
        parent: None,
        parent_schema: None,
        parent_table: None,
        own_bound: None,
        strategy: top_strategy,
        key_definition,
        key_columns,
        key_expression: None,
        default_partition,
        partitions: nodes,
        server_version_num: None,
    }
}

/// Read-only Doris partition listing used by the "Partitions & Buckets" tab.
///
/// Doris `SHOW PARTITIONS` works for internal-catalog tables. External catalogs
/// need a session-level `SET CATALOG`, which must not leak into a pooled
/// connection, so they are reported as unsupported instead of returning an
/// empty list that would look like "no partitions".
pub async fn list_doris_partitions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    catalog: Option<&str>,
) -> Result<db::DorisPartitionsResult, String> {
    if catalog.is_some_and(|value| !value.trim().is_empty() && !value.eq_ignore_ascii_case("internal")) {
        return Ok(db::doris::unsupported_partitions("external_catalog"));
    }
    let config = connection_config(state, connection_id).await;
    if !config.as_ref().is_some_and(db::doris::is_config) {
        return Ok(db::doris::unsupported_partitions("not_doris"));
    }
    // MySQL-family connections carry the database in either field depending on
    // the caller; Doris has no separate schema namespace.
    let effective_database = if schema.trim().is_empty() { database } else { schema };
    retry_metadata_connection(state, connection_id, Some(effective_database), || async {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(effective_database), None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Mysql(pool, _)) => {
                let partitions = db::doris::list_table_partitions(pool, effective_database, table).await?;
                Ok(db::DorisPartitionsResult { supported: true, reason: None, partitions })
            }
            _ => Ok(db::doris::unsupported_partitions("not_doris")),
        }
    })
    .await
}

/// Same-table index names whose `pg_index.indisvalid` is `false` (left behind
/// by a cancelled `CREATE INDEX CONCURRENTLY`). Empty for non-PostgreSQL pools.
pub async fn list_invalid_indexes_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Postgres(pool)) => db::postgres::list_invalid_indexes(pool, schema, table).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_subpartitions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::SubpartitionInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::Mysql(pool, MysqlMode::OceanBaseOracle)) = pool_handle.as_ref() {
            return db::ob_oracle::list_subpartitions(pool, schema, table).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let mut client = client.lock().await;
            return client
                .list_subpartitions(database, schema, table, agent_metadata_timeout(db_config.as_ref()))
                .await;
        }
        Ok(vec![])
    })
    .await
}

pub async fn list_functions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::FunctionInfo>, String> {
    let postgres_functions = retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => Ok(Some(db::postgres::list_functions(p, schema).await?)),
            _ => Ok(None),
        }
    })
    .await?;

    if let Some(functions) = postgres_functions {
        return Ok(functions);
    }

    // Non-Postgres: reuse sidebar list_objects + get_object_source paths.
    list_functions_via_objects(state, connection_id, database, schema).await
}

/// Build FunctionInfo for non-Postgres pools by reusing list_objects + get_object_source
/// (same paths the sidebar uses for PROCEDURE/FUNCTION).
async fn list_functions_via_objects(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::FunctionInfo>, String> {
    let object_types = ["PROCEDURE".to_string(), "FUNCTION".to_string()];
    let objects =
        list_objects_core(state, connection_id, database, schema, None, None, None, Some(&object_types), None).await?;

    // Bound concurrent get_object_source calls (N+1) without requiring AppState: Clone.
    const CONCURRENCY: usize = 8;
    let mut functions = Vec::with_capacity(objects.len());
    for chunk in objects.chunks(CONCURRENCY) {
        let chunk_results = futures::future::join_all(
            chunk
                .iter()
                .map(|object| load_function_info_via_object(state, connection_id, database, schema, object.clone())),
        )
        .await;
        functions.extend(chunk_results.into_iter().flatten());
    }

    Ok(functions)
}

fn schema_diff_routine_kind(object_type: &str) -> Option<(&'static str, db::ObjectSourceKind)> {
    let object_type_upper = object_type.to_ascii_uppercase();
    if object_type_upper.contains("PROC") {
        Some(("PROCEDURE", db::ObjectSourceKind::Procedure))
    } else if object_type_upper.contains("FUNC") {
        Some(("FUNCTION", db::ObjectSourceKind::Function))
    } else {
        None
    }
}

async fn load_function_info_via_object(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    object: db::ObjectInfo,
) -> Option<db::FunctionInfo> {
    let (function_type, source_kind) = schema_diff_routine_kind(&object.object_type)?;

    let definition = match get_object_source_core(
        state,
        connection_id,
        database,
        schema,
        &object.name,
        source_kind.clone(),
        object.signature.as_deref(),
        None,
    )
    .await
    {
        Ok(source) if !source.source.trim().is_empty() => source.source,
        Ok(_) | Err(_) => {
            // Retry the alternate routine kind when the primary getter is empty/fails.
            let alternate = match source_kind {
                db::ObjectSourceKind::Procedure => db::ObjectSourceKind::Function,
                db::ObjectSourceKind::Function => db::ObjectSourceKind::Procedure,
                other => other,
            };
            match get_object_source_core(
                state,
                connection_id,
                database,
                schema,
                &object.name,
                alternate,
                object.signature.as_deref(),
                None,
            )
            .await
            {
                Ok(source) if !source.source.trim().is_empty() => source.source,
                // Skip objects with no readable source so empty definitions are not treated as loaded.
                _ => return None,
            }
        }
    };

    Some(db::FunctionInfo {
        name: object.name,
        function_type: function_type.to_string(),
        data_type: String::new(),
        definition: strip_routine_definer_clause(&definition),
        arguments: object.signature.unwrap_or_default(),
    })
}

/// MySQL's SHOW CREATE PROCEDURE/FUNCTION prefixes `CREATE DEFINER=`user`@`host``.
/// The definer account typically differs across same-structure databases on
/// different servers while the routine body is identical, so drop the clause
/// before schema-diff comparison (same spirit as DBeaver's removeDefiner
/// option). Definitions without the clause pass through unchanged; the
/// `^CREATE DEFINER` anchor keeps definer mentions inside a routine body alone.
fn strip_routine_definer_clause(definition: &str) -> String {
    static DEFINER_PREFIX: OnceLock<Regex> = OnceLock::new();
    let definer_prefix = DEFINER_PREFIX.get_or_init(|| {
        Regex::new(r#"(?is)^\s*CREATE\s+DEFINER\s*=\s*(`(?:[^`]|``)*`|"(?:[^"]|"")*"|[A-Za-z0-9_$]+)@(`(?:[^`]|``)*`|"(?:[^"]|"")*"|[A-Za-z0-9_$.%*-]+)"#).unwrap()
    });
    match definer_prefix.find(definition) {
        Some(found) => format!("CREATE {}", definition[found.end()..].trim_start()),
        None => definition.to_string(),
    }
}

#[cfg(test)]
mod schema_diff_routine_kind_tests {
    use super::schema_diff_routine_kind;
    use crate::db::ObjectSourceKind;

    #[test]
    fn classifies_procedure_and_function_object_types() {
        assert_eq!(schema_diff_routine_kind("PROCEDURE"), Some(("PROCEDURE", ObjectSourceKind::Procedure)));
        assert_eq!(schema_diff_routine_kind("StoredProc"), Some(("PROCEDURE", ObjectSourceKind::Procedure)));
        assert_eq!(schema_diff_routine_kind("FUNCTION"), Some(("FUNCTION", ObjectSourceKind::Function)));
        assert_eq!(schema_diff_routine_kind("user_function"), Some(("FUNCTION", ObjectSourceKind::Function)));
        assert!(schema_diff_routine_kind("TABLE").is_none());
        assert!(schema_diff_routine_kind("VIEW").is_none());
    }
}

#[cfg(test)]
mod strip_routine_definer_clause_tests {
    use super::strip_routine_definer_clause;

    #[test]
    fn strips_backquoted_definer_prefix() {
        assert_eq!(
            strip_routine_definer_clause("CREATE DEFINER=`root`@`localhost` PROCEDURE `p`() BEGIN SELECT 1; END"),
            "CREATE PROCEDURE `p`() BEGIN SELECT 1; END"
        );
    }

    #[test]
    fn strips_bare_definer_prefix() {
        assert_eq!(
            strip_routine_definer_clause("CREATE DEFINER=app_user@10.0.0.% FUNCTION `f`() RETURNS int RETURN 1"),
            "CREATE FUNCTION `f`() RETURNS int RETURN 1"
        );
    }

    #[test]
    fn keeps_definitions_without_definer() {
        let def = "CREATE PROCEDURE `p`() BEGIN SELECT 1; END";
        assert_eq!(strip_routine_definer_clause(def), def);
    }

    #[test]
    fn keeps_definer_mentions_inside_the_body() {
        let def = "CREATE PROCEDURE `p`() BEGIN -- CREATE DEFINER=`x`@`y` stays\nSELECT 1; END";
        assert_eq!(strip_routine_definer_clause(def), def);
    }

    #[test]
    fn strips_definer_after_leading_whitespace() {
        assert_eq!(
            strip_routine_definer_clause("  CREATE DEFINER=`root`@`%` PROCEDURE `p`() BEGIN END"),
            "CREATE PROCEDURE `p`() BEGIN END"
        );
    }
}

pub async fn list_sequences_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    with_last_values: bool,
) -> Result<Vec<db::SequenceInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        if db_config.as_ref().is_some_and(is_agent_pg_sequence_config) {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client @ (PoolKind::Agent(_) | PoolKind::ExternalDriver { .. })) = pool_handle.as_ref() {
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let schema = agent_pg_sequences::effective_schema(client, database, schema, timeout).await?;
                return agent_pg_sequences::list_sequences(client, database, &schema, with_last_values, timeout).await;
            }
        }
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_family_config) => {
                db::postgres::list_opengauss_sequences(p, schema, with_last_values).await
            }
            PoolKind::Postgres(p) => db::postgres::list_sequences(p, schema, with_last_values).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_rules_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::RuleInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::list_rules(p, schema).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_extensions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: Option<&str>,
) -> Result<Vec<db::ExtensionInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                return kingbase::list_extensions(client, database, schema, agent_metadata_timeout(db_config.as_ref()))
                    .await;
            }
        }

        // HighGo and Vastbase use Agent pools but expose PostgreSQL's extension
        // catalogs. Reuse the native metadata fallback so their installed
        // extensions are not silently reported as an empty list.
        if let Some(config) = agent_postgres_extension_fallback_config(db_config.as_ref()) {
            if let Some(pool) = native_postgres_metadata_pool(state, connection_id, database, config).await? {
                return db::postgres::list_extensions(&pool, schema).await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::list_extensions(p, schema).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_event_triggers_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<db::EventTriggerInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                return kingbase::list_event_triggers(client, database, agent_metadata_timeout(db_config.as_ref()))
                    .await;
            }
        }

        // HighGo, Vastbase, and other PostgreSQL-compatible catalogs exposed
        // through Agent pools still ship pg_event_trigger natively, so reuse
        // the native metadata fallback used for extension metadata.
        if let Some(config) = agent_postgres_extension_fallback_config(db_config.as_ref()) {
            if let Some(pool) = native_postgres_metadata_pool(state, connection_id, database, config).await? {
                return db::postgres::list_event_triggers(&pool).await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::list_event_triggers(p).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_available_extensions_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<db::ExtensionInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let db_config = connection_config(state, connection_id).await;
        if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Kingbase) {
            let pool_handle = state.pool_handle(&pool_key).await;
            if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
                return kingbase::list_available_extensions(
                    client,
                    database,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await;
            }
        }

        if let Some(config) = agent_postgres_extension_fallback_config(db_config.as_ref()) {
            if let Some(pool) = native_postgres_metadata_pool(state, connection_id, database, config).await? {
                return db::postgres::list_available_extensions(&pool).await;
            }
        }

        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::list_available_extensions(p).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn list_owners_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
) -> Result<Vec<db::OwnerInfo>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::list_owners(p, schema).await,
            _ => Ok(vec![]),
        }
    })
    .await
}

pub async fn get_table_owner_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Option<String>, String> {
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

        match &pool {
            PoolKind::Postgres(p) => db::postgres::get_table_owner(p, schema, table).await,
            _ => Ok(None),
        }
    })
    .await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CitusDdl {
    Skip,
    HashOnly,
}

/// Whether to widen or normalize a single-table DDL fetch for its caller.
///
/// Database export and table transfer render one relation at a time because
/// they already iterate every relation themselves. A selected table structure
/// export and interactive display both recurse through the PostgreSQL
/// partition tree, while only display includes access statements. Oracle
/// exports and transfers additionally request portable DDL normalization: a
/// transfer target must not inherit the source tablespaces, which the target
/// user may have no quota on (#11939).
#[derive(Clone, Copy)]
struct TableDdlOptions {
    citus: CitusDdl,
    include_postgres_access: bool,
    include_partitions: bool,
    portable_oracle: bool,
    include_sqlserver_temporal: bool,
    /// Repair MySQL comments that look wrongly encoded. Only for what is shown.
    repair_comments: bool,
}

impl TableDdlOptions {
    const SINGLE_RELATION: Self = Self {
        citus: CitusDdl::HashOnly,
        include_postgres_access: false,
        include_partitions: false,
        portable_oracle: false,
        include_sqlserver_temporal: false,
        repair_comments: true,
    };
    const RELATION_EXPORT: Self = Self {
        citus: CitusDdl::Skip,
        include_postgres_access: false,
        include_partitions: false,
        portable_oracle: true,
        include_sqlserver_temporal: false,
        repair_comments: false,
    };
    const TRANSFER: Self = Self {
        citus: CitusDdl::Skip,
        include_postgres_access: false,
        include_partitions: false,
        portable_oracle: true,
        include_sqlserver_temporal: false,
        repair_comments: false,
    };
    const EXPORT: Self = Self {
        citus: CitusDdl::HashOnly,
        include_postgres_access: false,
        include_partitions: true,
        portable_oracle: true,
        include_sqlserver_temporal: false,
        repair_comments: false,
    };
    const DISPLAY: Self = Self {
        citus: CitusDdl::HashOnly,
        include_postgres_access: true,
        include_partitions: true,
        portable_oracle: false,
        include_sqlserver_temporal: true,
        repair_comments: true,
    };
}

pub async fn get_table_ddl_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    object_type: Option<db::ObjectSourceKind>,
) -> Result<String, String> {
    get_table_ddl_core_with_options(
        state,
        connection_id,
        database,
        schema,
        table,
        object_type,
        TableDdlOptions::SINGLE_RELATION,
        None,
    )
    .await
}

pub async fn get_table_export_ddl_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    object_type: Option<db::ObjectSourceKind>,
) -> Result<String, String> {
    let ddl = get_table_ddl_core_with_options(
        state,
        connection_id,
        database,
        schema,
        table,
        object_type,
        TableDdlOptions::EXPORT,
        None,
    )
    .await?;
    Ok(rewrite_postgres_standard_serial_defaults(&ddl, schema))
}

/// Source DDL for a table transfer that reuses it on the target.
pub(crate) async fn get_table_transfer_ddl_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    get_table_transfer_ddl_for_session(state, connection_id, database, schema, table, None).await
}

pub(crate) async fn get_table_transfer_ddl_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Result<String, String> {
    get_table_ddl_core_with_options(
        state,
        connection_id,
        database,
        schema,
        table,
        None,
        TableDdlOptions::TRANSFER,
        client_session_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_table_relation_export_ddl_core_for_session(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
    separately_exported_or_excluded_tables: Option<&[String]>,
    citus_distribution: Option<&db::postgres::CitusDistribution>,
) -> Result<String, String> {
    let partition_ddl = if let Some(tables) = separately_exported_or_excluded_tables {
        get_postgres_selected_partition_ddl(
            state,
            connection_id,
            database,
            schema,
            table,
            tables,
            SelectedPartitionDdl::Export(client_session_id),
        )
        .await?
    } else {
        None
    };
    let ddl = match partition_ddl {
        Some(ddl) => ddl,
        None => {
            get_table_ddl_core_with_options(
                state,
                connection_id,
                database,
                schema,
                table,
                None,
                TableDdlOptions::RELATION_EXPORT,
                client_session_id,
            )
            .await?
        }
    };
    // Whole-database exports and scheduled backups rely on the table DDL to
    // recreate `created_by_table` sequences, so they need the same serial
    // rewrite as the single-table export (#13058).
    let ddl = rewrite_postgres_standard_serial_defaults(&ddl, schema);
    // Restore distributed and reference tables before database export applies deferred foreign keys.
    Ok(match citus_distribution {
        Some(distribution) => append_citus_distribution_ddl(ddl, schema, table, distribution),
        None => ddl,
    })
}

pub async fn get_table_display_ddl_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    object_type: Option<db::ObjectSourceKind>,
) -> Result<String, String> {
    get_table_ddl_core_with_options(
        state,
        connection_id,
        database,
        schema,
        table,
        object_type,
        TableDdlOptions::DISPLAY,
        None,
    )
    .await
}

async fn get_table_ddl_core_with_options(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    object_type: Option<db::ObjectSourceKind>,
    options: TableDdlOptions,
    client_session_id: Option<&str>,
) -> Result<String, String> {
    if crate::sql_dialect::parse_sqlserver_linked_schema_ref(schema).is_some() {
        return Err("DDL is not supported for SQL Server linked server tables".to_string());
    }
    if matches!(object_type, Some(db::ObjectSourceKind::View)) {
        let source = get_object_source_core(
            state,
            connection_id,
            database,
            schema,
            table,
            db::ObjectSourceKind::View,
            None,
            None,
        )
        .await?;
        let db_config = connection_config(state, connection_id).await;
        let append_oracle_comments = should_append_oracle_style_comment_ddl(db_config.as_ref());
        let schema = if append_oracle_comments {
            source.schema.as_deref().filter(|schema| !schema.trim().is_empty()).unwrap_or(schema)
        } else {
            schema
        };
        let database_type = db_config.as_ref().map(|config| {
            if is_oracle_external_driver_config(config) {
                DatabaseType::Oracle
            } else {
                crate::connection::sql_database_type(config)
            }
        });
        // Kingbase MySQL compatibility mode reports a backtick identifier
        // quote; thread it through so the view DDL wraps hyphenated schema
        // names in backticks instead of double quotes the server rejects.
        let identifier_quote = state.connection_identifier_quote(connection_id, Some(database)).await.ok().flatten();
        let ddl = crate::object_source_sql::build_view_ddl_sql(crate::object_source_sql::BuildViewDdlInput {
            database_type,
            schema: if schema.trim().is_empty() { None } else { Some(schema.to_string()) },
            name: table.to_string(),
            source: source.source,
            identifier_quote: identifier_quote.clone(),
        });
        // Oracle-family comments live in dictionary tables, not inside CREATE VIEW.
        // Append COMMENT ON so table-properties DDL / hover match the structure editor.
        if append_oracle_comments {
            let pool_key = state
                .get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id)
                .await
                .ok();
            return Ok(sanitize_ddl_string(
                enrich_ddl_with_oracle_style_comments(
                    state,
                    connection_id,
                    database,
                    schema,
                    table,
                    &ddl,
                    database_type,
                    client_session_id,
                    pool_key.as_deref(),
                )
                .await,
            ));
        }
        if database_type == Some(DatabaseType::Kingbase) {
            return Ok(sanitize_ddl_string(
                enrich_kingbase_view_ddl_with_comments(
                    state,
                    connection_id,
                    database,
                    schema,
                    table,
                    &ddl,
                    identifier_quote.as_deref(),
                    client_session_id,
                )
                .await,
            ));
        }
        if database_type == Some(DatabaseType::Postgres) {
            return enrich_postgres_view_ddl_with_comments(
                state,
                connection_id,
                database,
                schema,
                table,
                &sanitize_ddl_string(ddl),
                client_session_id,
            )
            .await;
        }
        return Ok(sanitize_ddl_string(ddl));
    }
    if matches!(object_type, Some(db::ObjectSourceKind::MaterializedView)) {
        let source = get_object_source_core(
            state,
            connection_id,
            database,
            schema,
            table,
            db::ObjectSourceKind::MaterializedView,
            None,
            None,
        )
        .await?;
        let ddl = sanitize_ddl_string(source.source);
        if connection_config(state, connection_id).await.is_some_and(|config| config.db_type == DatabaseType::Postgres)
        {
            return enrich_postgres_view_ddl_with_comments(
                state,
                connection_id,
                database,
                schema,
                table,
                &ddl,
                client_session_id,
            )
            .await;
        }
        return Ok(ddl);
    }
    if let Some(kind) = object_type.clone().filter(ddl_kind_uses_object_source) {
        // Routines, packages, triggers, types and the other schema objects have no
        // table DDL: `SHOW CREATE TABLE` or the columns/indexes renderer can only
        // fabricate `CREATE TABLE <name> ()` for them. Ask for the definition
        // instead, and keep the previous behaviour when the driver cannot produce
        // one (engine without a source query, empty definition, …).
        match get_object_source_core(state, connection_id, database, schema, table, kind, None, None).await {
            Ok(source) if !source.source.trim().is_empty() => return Ok(sanitize_ddl_string(source.source)),
            Ok(_) => {}
            Err(error) => {
                log::debug!(
                    "[schema][get_table_ddl:object-source-kind-fallback-failed] connection_id={connection_id} database={database} schema={schema} table={table} error={error}"
                );
            }
        }
    }

    // A synonym has no table DDL of its own, so a table request that names one renders the
    // table or view behind it. The resolved target is never a synonym, so the call below
    // recurses at most once.
    if object_type.is_none() {
        if let Some(target) =
            sqlserver_table_ddl_synonym_target(state, connection_id, database, schema, table, client_session_id).await
        {
            return Box::pin(get_table_ddl_core_with_options(
                state,
                connection_id,
                database,
                &target.schema,
                &target.name,
                target.object_type,
                options,
                client_session_id,
            ))
            .await;
        }
    }

    let ddl =
        match retry_metadata_connection_for_session(state, connection_id, Some(database), client_session_id, || {
            get_table_ddl_once(state, connection_id, database, schema, table, options, client_session_id)
        })
        .await
        {
            Ok(ddl) => ddl,
            Err(error) if object_type.is_none() && oracle_ddl_error_is_missing_object(&error) => {
                match oracle_table_ddl_synonym_target(state, connection_id, database, schema, table, client_session_id)
                    .await
                {
                    Some(target) => {
                        return Box::pin(get_table_ddl_core_with_options(
                            state,
                            connection_id,
                            database,
                            &target.schema,
                            &target.name,
                            target.object_type,
                            options,
                            client_session_id,
                        ))
                        .await;
                    }
                    None => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };

    let db_config = connection_config(state, connection_id).await;
    if should_append_oracle_style_comment_ddl(db_config.as_ref()) {
        let pool_key =
            state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await.ok();
        Ok(sanitize_ddl_string(
            enrich_ddl_with_oracle_style_comments(
                state,
                connection_id,
                database,
                schema,
                table,
                &ddl,
                db_config.as_ref().map(|config| config.db_type),
                client_session_id,
                pool_key.as_deref(),
            )
            .await,
        ))
    } else {
        Ok(sanitize_ddl_string(ddl))
    }
}

/// Whether a table DDL failure says the name matched no table, view or materialized view, the
/// only failure a synonym can explain. Denied access, a missing source and every other error
/// are returned without further metadata calls. The Oracle agent reports a dictionary miss as
/// `object not found`, and `DBMS_METADATA` reports one as `ORA-31603`.
fn oracle_ddl_error_is_missing_object(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("object not found") || error.contains("ora-31603")
}

/// The object whose DDL stands in for a synonym's.
#[derive(Debug, Clone)]
struct SynonymDdlTarget {
    schema: String,
    name: String,
    object_type: Option<db::ObjectSourceKind>,
}

/// SQL Server keeps synonyms in the same namespace as tables and views, so a synonym never
/// hides a table of the same name and the lookup can run before the table DDL. A failed
/// lookup keeps the previous behaviour.
async fn sqlserver_table_ddl_synonym_target(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Option<SynonymDdlTarget> {
    if connection_config(state, connection_id).await?.db_type != DatabaseType::SqlServer {
        return None;
    }
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await.ok()?;
    let pool_handle = state.pool_handle(&pool_key).await;
    let client = extract_pool!(pool_handle.as_ref(), SqlServer)?;
    let mut client = lock_sqlserver_metadata_client(&client).await.ok()?;
    match db::sqlserver::resolve_synonym_target(&mut client, schema, table).await {
        Ok(target) => target.map(|target| SynonymDdlTarget {
            schema: target.schema,
            name: target.name,
            object_type: target.is_view.then_some(db::ObjectSourceKind::View),
        }),
        Err(error) => {
            log::debug!(
                "[schema][sqlserver:get_table_ddl:synonym-lookup-failed] connection_id={connection_id} database={database} schema={schema} table={table} error={error}"
            );
            None
        }
    }
}

/// Oracle resolves a name to the requested schema's own object before any private or PUBLIC
/// synonym, so the synonym is only looked up once the table DDL fails. The column reader
/// already follows synonym chains and reports the local object it reached; a database link
/// target, a missing target, or an object that is not a table, view or materialized view
/// resolves to nothing and the original error stands.
async fn oracle_table_ddl_synonym_target(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    client_session_id: Option<&str>,
) -> Option<SynonymDdlTarget> {
    let config = connection_config(state, connection_id).await?;
    if config.db_type != DatabaseType::Oracle && !is_oracle_external_driver_config(&config) {
        return None;
    }
    let columns =
        get_columns_core_for_session(state, connection_id, database, schema, table, client_session_id).await.ok()?;
    let column = columns.first()?;
    let (Some(target_schema), Some(target_name)) =
        (column.resolved_schema.as_deref(), column.resolved_table.as_deref())
    else {
        return None;
    };
    if target_schema.eq_ignore_ascii_case(schema) && target_name == table {
        return None;
    }
    let object_type = match column.resolved_object_type.as_deref() {
        Some("TABLE") => None,
        Some("VIEW") => Some(db::ObjectSourceKind::View),
        Some("MATERIALIZED VIEW") => Some(db::ObjectSourceKind::MaterializedView),
        _ => return None,
    };
    Some(SynonymDdlTarget { schema: target_schema.to_string(), name: target_name.to_string(), object_type })
}

pub(crate) fn sanitize_ddl_string(mut ddl: String) -> String {
    if ddl.contains('\0') {
        ddl.retain(|c| c != '\0');
    }
    ddl
}

/// Whether the DDL of this object kind is its own definition, rather than the
/// table DDL built from columns and indexes.
///
/// Views and materialized views are excluded because they have dedicated
/// branches in [`get_table_ddl_core_with_options`]: a view is re-wrapped into a
/// `CREATE ... VIEW` statement, and a materialized view returns the raw source.
fn ddl_kind_uses_object_source(kind: &db::ObjectSourceKind) -> bool {
    !matches!(kind, db::ObjectSourceKind::View | db::ObjectSourceKind::MaterializedView)
}

/// `pg_ddl_with_partitions` when the caller wants the whole partition tree,
/// otherwise plain single-relation `pg_ddl`.
async fn pg_ddl_for_options(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    include_partitions: bool,
) -> Result<String, String> {
    if include_partitions {
        pg_ddl_with_partitions(pool, schema, table).await
    } else {
        pg_ddl(pool, schema, table).await
    }
}

async fn get_table_ddl_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    options: TableDdlOptions,
    client_session_id: Option<&str>,
) -> Result<String, String> {
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let db_config = connection_config(state, connection_id).await;

    {
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            if is_oracle_external_driver_config(config.as_ref()) {
                let config = config.clone();
                let session = session.clone();
                return external_driver_oracle_ddl(session, config.as_ref(), database, schema, table).await;
            }
            if external_driver_uses_mysql_ddl(config.as_ref())
                || (config.db_type == DatabaseType::Jdbc && mysql_external_driver_url(config.as_ref()) == Some(true))
            {
                let config = config.clone();
                let session = session.clone();
                let result = external_driver_mysql_ddl(
                    session.clone(),
                    config.as_ref(),
                    database,
                    schema,
                    table,
                    options.repair_comments,
                )
                .await;
                if result.is_err() && config.db_type == DatabaseType::Jdbc {
                    return external_driver_jdbc_ddl(session, config.as_ref(), database, schema, table).await;
                }
                return result;
            }
            if external_driver_uses_generic_ddl(config.as_ref()) {
                let config = config.clone();
                let session = session.clone();
                return external_driver_jdbc_ddl(session, config.as_ref(), database, schema, table).await;
            }
        }
        #[cfg(feature = "duckdb-sidecar")]
        if let Some(client) = extract_pool!(pool_handle.as_ref(), DuckDbWorker) {
            let client = client.clone();
            return client.get_table_ddl(database.to_string(), schema.to_string(), table.to_string()).await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), ClickHouse) {
            let clickhouse_database = clickhouse_metadata_database(database, schema);
            let result = db::clickhouse_driver::execute_query(
                &client,
                clickhouse_database,
                &format!("SHOW CREATE TABLE `{table}`"),
            )
            .await?;
            return result
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| "Table not found".to_string());
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
            let mut client = lock_sqlserver_metadata_client(&client).await?;
            return build_sqlserver_ddl_with_temporal(&mut client, schema, table, options.include_sqlserver_temporal)
                .await;
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            if let Some(config) = db_config.as_ref().filter(|config| is_agent_postgres_metadata_fallback_config(config))
            {
                match native_postgres_metadata_pool(state, connection_id, database, config).await {
                    Ok(Some(pool)) => {
                        match pg_ddl_for_options(&pool, schema, table, options.include_partitions).await {
                            Ok(ddl) => return Ok(ddl),
                            Err(error) => {
                                log::warn!(
                                "[schema][agent:get_table_ddl:postgres-compatible-native-fallback-failed] connection_id={} database={} schema={} table={} error={}",
                                connection_id,
                                database,
                                schema,
                                table,
                                error
                            );
                            }
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        log::warn!(
                            "[schema][agent:get_table_ddl:postgres-compatible-native-pool-failed] connection_id={} database={} schema={} table={} error={}",
                            connection_id,
                            database,
                            schema,
                            table,
                            error
                        );
                    }
                }
            }
            if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Oracle) {
                return oracle_agent_table_ddl(
                    client,
                    database,
                    schema,
                    table,
                    options.portable_oracle,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await;
            }
            if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Db2) {
                return db2_agent_table_ddl(
                    client,
                    database,
                    schema,
                    table,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await;
            }
            let mut client = client.lock().await;
            return client.get_table_ddl(database, schema, table, agent_metadata_timeout(db_config.as_ref())).await;
        }
    }

    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;

    match &pool {
        PoolKind::Mysql(p, _) => {
            let catalog = mysql_table_metadata_catalog(database, schema);
            if options.repair_comments {
                mysql_ddl(p, catalog, table).await
            } else {
                mysql_exact_ddl(p, catalog, table).await
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_opengauss_family_config) => {
            match opengauss_table_ddl(p, schema, table).await {
                Ok(ddl) => Ok(ddl),
                Err(_) if options.include_partitions => pg_ddl_with_partitions(p, schema, table).await,
                Err(_) => pg_ddl_compat_first(p, schema, table).await,
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_questdb_config) => {
            match db::questdb::questdb_table_or_view_ddl(p, table).await {
                Ok(ddl) => Ok(ddl),
                Err(_) => pg_ddl_for_options(p, schema, table, options.include_partitions).await,
            }
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(is_cloudberry_config) => {
            cloudberry_ddl(p, schema, table, options.include_partitions).await
        }
        PoolKind::Postgres(p) if db_config.as_ref().is_some_and(db::opentenbase::is_config) => {
            opentenbase_ddl(p, schema, table, options.include_partitions).await
        }
        PoolKind::Postgres(p) => {
            let hologres_error = if db_config.as_ref().is_some_and(|config| use_hologres_display_ddl(config, &options))
            {
                let ddl = {
                    let client = db::postgres::checkout_postgres_client(p, None, db::connection_timeout()).await?;
                    let target = hologres_ddl_target(schema, table);
                    client
                        .query_one("SELECT hg_dump_script($1::text)", &[&target])
                        .await
                        .and_then(|row| row.try_get::<_, Option<String>>(0))
                        .map_err(db::postgres::pg_error_to_string_plain)
                };
                match hologres_display_definition(ddl) {
                    Ok(ddl) => return Ok(ddl),
                    Err(error) => Some(error),
                }
            } else {
                None
            };
            let ddl = if let Some(gp_caps) =
                state.greenplum_capabilities_for_pool(&pool_key, p, db_config.as_ref()).await
            {
                greenplum_ddl(p, &gp_caps, schema, table, options.include_partitions, options.include_postgres_access)
                    .await
            } else if db_config.as_ref().is_some_and(is_native_postgres_config) {
                pg_native_ddl(p, schema, table, options).await
            } else {
                pg_ddl_for_options(p, schema, table, options.include_partitions).await
            };
            match hologres_error {
                Some(error) => hologres_display_fallback(&error, ddl),
                None => ddl,
            }
        }
        PoolKind::Sqlite(p) => sqlite_ddl(p, schema, table).await,
        PoolKind::Rqlite(client) => db::rqlite_driver::table_ddl(client, table).await,
        PoolKind::Turso(client) => db::turso_driver::table_ddl(client, table).await,
        PoolKind::CloudflareD1(client) => db::cloudflare_d1_driver::table_ddl(client, table).await,
        PoolKind::InfluxDb(client) => db::influxdb_driver::table_ddl(client, database, table).await,
        _ => Err("DDL not supported for this database type".to_string()),
    }
}

async fn connection_config(state: &AppState, connection_id: &str) -> Option<ConnectionConfig> {
    state.configs.read().await.get(connection_id).cloned()
}

fn is_opengauss_constraint_config(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::OpenGauss || config.driver_profile.as_deref() == Some("opengauss")
}

/// KingbaseES and Vastbase run through Agent pools but expose PostgreSQL's
/// sequence catalogs, so their sequence metadata is queried over the agent
/// connection (t8y2/dbx#9016). HighGo/UXDB stay on their existing paths.
fn is_agent_pg_sequence_config(config: &ConnectionConfig) -> bool {
    matches!(crate::connection::sql_database_type(config), DatabaseType::Kingbase | DatabaseType::Vastbase)
}

/// Sequences for agent-backed PostgreSQL-family engines, shaped like the
/// relation listing the native PostgreSQL driver returns for `relkind = 'S'`.
async fn agent_pg_sequence_objects(
    client: &PoolKind,
    database: &str,
    schema: &str,
    timeout_duration: Option<Duration>,
    require_sequences: bool,
) -> Result<Vec<db::ObjectInfo>, String> {
    let read = async {
        let schema = agent_pg_sequences::effective_schema(client, database, schema, timeout_duration).await?;
        let sequences = agent_pg_sequences::list_sequences(client, database, &schema, false, timeout_duration).await?;
        Ok::<_, String>((schema, sequences))
    };
    match read.await {
        Ok((schema, sequences)) => Ok(sequences
            .into_iter()
            .map(|sequence| db::ObjectInfo {
                name: sequence.name,
                object_type: "SEQUENCE".to_string(),
                schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                valid: None,
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: None,
                created_at: None,
                updated_at: None,
                parent_schema: None,
                parent_name: None,
                trigger: None,
                xugu_type_members_expandable: None,
            })
            .collect()),
        Err(error) if require_sequences => Err(error),
        Err(error) => {
            log::warn!(
                "[schema][agent:list_objects:sequences-failed] database={} schema={} error={}",
                database,
                schema,
                error
            );
            Ok(Vec::new())
        }
    }
}

fn with_agent_pg_sequence_objects(
    mut objects: Vec<db::ObjectInfo>,
    sequences: &[db::ObjectInfo],
) -> Vec<db::ObjectInfo> {
    for sequence in sequences {
        let already_listed = objects.iter().any(|object| {
            object.name == sequence.name
                && normalize_object_info_object_type(&object.object_type)
                    == normalize_object_info_object_type(&sequence.object_type)
        });
        if !already_listed {
            objects.push(sequence.clone());
        }
    }
    objects
}

fn is_opengauss_family_config(config: &ConnectionConfig) -> bool {
    matches!(config.db_type, DatabaseType::OpenGauss | DatabaseType::Gaussdb)
        || matches!(config.driver_profile.as_deref(), Some("opengauss" | "gaussdb"))
}

// 原生脚本包含分布键和存储属性，只用于查看表定义，迁移与备份仍按单关系生成。
fn use_hologres_display_ddl(config: &ConnectionConfig, options: &TableDdlOptions) -> bool {
    options.include_postgres_access
        && is_native_postgres_config(config)
        && config.database_info.as_ref().is_some_and(|info| {
            info.product_name.as_deref().is_some_and(|name| name.eq_ignore_ascii_case("Hologres"))
                || info
                    .product_version
                    .as_deref()
                    .is_some_and(|version| version.to_ascii_lowercase().contains("hologres"))
        })
}

fn hologres_display_definition(ddl: Result<Option<String>, String>) -> Result<String, String> {
    ddl.and_then(|value| value.filter(|sql| !sql.trim().is_empty()).ok_or_else(|| "empty definition".to_string()))
        .map_err(|reason| {
            format!("Hologres hg_dump_script failed: {reason}. Check that hg_toolkit is installed and you can run hg_dump_script.")
        })
}

fn hologres_display_fallback(native_error: &str, ddl: Result<String, String>) -> Result<String, String> {
    ddl.map(|ddl| {
        let warning = native_error.replace(['\r', '\n'], " ");
        format!("-- {warning}\n-- This PostgreSQL definition may omit Hologres physical table properties.\n\n{ddl}")
    })
    .map_err(|error| format!("{native_error} The PostgreSQL definition also failed ({error})."))
}

fn hologres_ddl_target(schema: &str, table: &str) -> String {
    if schema.trim().is_empty() {
        pg_ident(table)
    } else {
        format!("{}.{}", pg_ident(schema), pg_ident(table))
    }
}

pub(crate) fn is_native_postgres_config(config: &ConnectionConfig) -> bool {
    config.db_type.is_native_postgres_profile(config.driver_profile.as_deref())
}

fn is_cloudberry_config(config: &ConnectionConfig) -> bool {
    matches!(config.driver_profile.as_deref(), Some("cloudberry"))
}

/// Whether a native PostgreSQL connection should list user-defined types.
///
/// Only databases with a verified `pg_type` catalog contract are enabled.
/// Other PG-protocol connections (Redshift, QuestDB, Cloudberry, KWDB, ...)
/// keep the legacy object list even though they share `PoolKind::Postgres`.
fn supports_pg_custom_type_objects(config: &ConnectionConfig) -> bool {
    matches!(config.db_type, DatabaseType::Postgres | DatabaseType::OpenGauss | DatabaseType::Gaussdb)
}

/// Whether a typed object-list request needs the pg_class relation branch.
///
/// `None` means the caller wants the full object list (object browser “all
/// objects” view), so every branch is selected. Group loads only request their
/// own kinds (e.g. `["TABLE"]`), which skips the other catalog scans entirely.
fn object_types_include_relations(object_types: Option<&[String]>) -> bool {
    object_types.is_none_or(|types| {
        types.iter().any(|t| {
            matches!(
                t.to_ascii_uppercase().as_str(),
                "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "SEQUENCE" | "FOREIGN_TABLE" | "PARTITIONED_TABLE"
            )
        })
    })
}

fn object_types_include_sequences(object_types: Option<&[String]>) -> bool {
    object_types.is_none_or(|types| types.iter().any(|t| t.eq_ignore_ascii_case("SEQUENCE")))
}

fn object_types_include_routines(object_types: Option<&[String]>) -> bool {
    object_types
        .is_none_or(|types| types.iter().any(|t| matches!(t.to_ascii_uppercase().as_str(), "PROCEDURE" | "FUNCTION")))
}

fn object_types_include_custom_types(object_types: Option<&[String]>) -> bool {
    object_types
        .is_none_or(|types| types.iter().any(|t| t.eq_ignore_ascii_case("TYPE") || t.eq_ignore_ascii_case("TYPE_BODY")))
}

fn object_types_include_packages(object_types: Option<&[String]>) -> (bool, bool) {
    match object_types {
        None => (true, true),
        Some(types) => (
            types.iter().any(|value| value.eq_ignore_ascii_case("PACKAGE")),
            types.iter().any(|value| value.eq_ignore_ascii_case("PACKAGE_BODY")),
        ),
    }
}

/// Whether the object-type filter exclusively asks for user-defined types.
///
/// Used to keep agent errors visible: the native PostgreSQL fallback never
/// lists custom types, so running it for a dedicated type request would mask a
/// real catalog failure as an empty type group.
pub(super) fn object_types_only_custom_types(object_types: Option<&[String]>) -> bool {
    object_types.is_some_and(|types| {
        !types.is_empty() && types.iter().all(|t| t.eq_ignore_ascii_case("TYPE") || t.eq_ignore_ascii_case("TYPE_BODY"))
    })
}

fn validate_oceanbase_metadata_page(limit: Option<usize>, offset: Option<usize>) -> Result<(), String> {
    for (name, value) in [("limit", limit), ("offset", offset)] {
        if value.is_some_and(|value| value > i32::MAX as usize) {
            return Err(format!("OceanBase metadata {name} must not exceed {}", i32::MAX));
        }
    }
    Ok(())
}

fn is_default_oracle_agent_config(config: &ConnectionConfig) -> bool {
    // Only the default go-oracle agent handles filtered/paged metadata; legacy profiles keep Rust fallback paging.
    matches!(config.db_type, DatabaseType::Oracle)
        && !matches!(config.driver_profile.as_deref(), Some("oracle-legacy" | "oracle-10g"))
}

fn uses_oracle_metadata_object_source(config: Option<&ConnectionConfig>, object_type: &db::ObjectSourceKind) -> bool {
    config.is_some_and(|config| config.db_type == DatabaseType::Oracle)
        && matches!(
            object_type,
            db::ObjectSourceKind::Sequence | db::ObjectSourceKind::Package | db::ObjectSourceKind::PackageBody
        )
}

fn supports_agent_table_paging(config: &ConnectionConfig) -> bool {
    // Keep paging opt-in until each legacy agent is known to apply metadata constraints server-side.
    matches!(config.db_type, DatabaseType::Tdengine | DatabaseType::Cnosdb | DatabaseType::OceanbaseOracle)
        || crate::agent_catalog::agent_key(&config.db_type, config.driver_profile.as_deref()) == Some("cache")
        || is_default_oracle_agent_config(config)
}

fn agent_paging_likely_applied(enabled: bool, limit: Option<usize>, returned_len: usize) -> bool {
    enabled && limit.is_some_and(|limit| returned_len <= limit)
}

fn external_driver_paging_likely_applied(driver_id: &str, limit: Option<usize>, returned_len: usize) -> bool {
    driver_id == "jdbc" && limit.is_some_and(|limit| returned_len <= limit)
}

fn mysql_show_metadata_database_for_config<'a>(config: Option<&ConnectionConfig>, database: &'a str) -> &'a str {
    if config.is_some_and(db::manticoresearch::is_config) {
        ""
    } else {
        database
    }
}

fn filter_mysql_system_databases_for_config(
    databases: Vec<db::DatabaseInfo>,
    config: Option<&ConnectionConfig>,
) -> Vec<db::DatabaseInfo> {
    if !config.is_some_and(db::manticoresearch::is_config) {
        return databases;
    }

    databases.into_iter().filter(|database| !is_mysql_system_database(&database.name)).collect()
}

fn is_mysql_system_database(name: &str) -> bool {
    matches!(name.to_ascii_lowercase().as_str(), "information_schema" | "mysql" | "performance_schema" | "sys")
}

fn is_questdb_config(config: &ConnectionConfig) -> bool {
    matches!(config.db_type, DatabaseType::Questdb) || matches!(config.driver_profile.as_deref(), Some("questdb"))
}

fn sql_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn pg_ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

/// Whether a `pg_get_constraintdef` result ends in the ` NOT VALID` suffix
/// Postgres appends for an unvalidated constraint. That suffix is only legal
/// after `ALTER TABLE ADD CONSTRAINT`, never inside a `CREATE TABLE` column
/// list.
fn is_not_valid_constraintdef(definition: &str) -> bool {
    definition.to_ascii_uppercase().trim_end().ends_with("NOT VALID")
}

fn sqlserver_ident(value: &str) -> String {
    format!("[{}]", value.replace(']', "]]"))
}

fn sqlserver_n_string(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

fn oracle_ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn mysql_ident(value: &str) -> String {
    format!("`{}`", value.replace('`', "``"))
}

fn mysql_qualified_name(database: &str, name: &str) -> String {
    if database.trim().is_empty() {
        mysql_ident(name)
    } else {
        format!("{}.{}", mysql_ident(database), mysql_ident(name))
    }
}

fn is_mysql_external_driver_config(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }

    let driver_class = config.jdbc_driver_class.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let mysql_url = mysql_external_driver_url(config);
    let mysql_driver = driver_class.map(|value| matches!(value, "com.mysql.cj.jdbc.Driver" | "com.mysql.jdbc.Driver"));

    match (mysql_url, mysql_driver) {
        (Some(url_matches), Some(driver_matches)) => url_matches && driver_matches,
        (Some(url_matches), None) => url_matches,
        (None, Some(driver_matches)) => driver_matches,
        (None, None) => false,
    }
}

fn mysql_external_driver_url(config: &ConnectionConfig) -> Option<bool> {
    config
        .connection_string
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase().starts_with("jdbc:mysql:"))
}

pub(crate) fn is_oracle_external_driver_config(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }

    let connection_string = config
        .connection_string
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.starts_with("__DBX_SAVED_CREDENTIAL__:"));
    let driver_class = config.jdbc_driver_class.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let oracle_url =
        connection_string.map(|value| value.to_ascii_lowercase().starts_with("jdbc:oracle:")).or_else(|| {
            if crate::models::connection::jdbc_dialect_hint(config)
                == Some(crate::models::connection::JdbcDialectHint::Oracle)
            {
                Some(true)
            } else {
                None
            }
        });
    let oracle_driver = driver_class.map(|value| {
        matches!(value.to_ascii_lowercase().as_str(), "oracle.jdbc.oracledriver" | "oracle.jdbc.driver.oracledriver")
    });

    match (oracle_url, oracle_driver) {
        (Some(url_matches), Some(driver_matches)) => url_matches && driver_matches,
        (Some(url_matches), None) => url_matches,
        (None, Some(driver_matches)) => driver_matches,
        (None, None) => false,
    }
}

/// ClickHouse over a generic JDBC connection uses the ClickHouse statement
/// profile so line comments and nested block comments are preserved while
/// splitting scripts.
pub(crate) fn is_clickhouse_external_driver_config(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }

    let identity = [
        config.driver_profile.as_deref(),
        config.driver_label.as_deref(),
        config.connection_string.as_deref(),
        config.jdbc_driver_class.as_deref(),
        config.database_info.as_ref().and_then(|info| info.product_name.as_deref()),
        config.database_info.as_ref().and_then(|info| info.server_comment.as_deref()),
        config.database_info.as_ref().and_then(|info| info.driver_name.as_deref()),
    ];
    identity.into_iter().flatten().any(|value| value.to_ascii_lowercase().contains("clickhouse"))
        || config.jdbc_driver_paths.iter().any(|path| path.to_ascii_lowercase().contains("clickhouse"))
}

/// Maps common generic JDBC connections to the SQL splitter profile that matches
/// the vendor lexer using standard JDBC URL prefixes and driver classes.
/// Vendor-specific profiles (e.g. Doris, StarRocks, GaussDB, openGauss, Kingbase)
/// keep their own handling instead of being forced into generic MySQL/PostgreSQL.
/// The transport remains `DatabaseType::Jdbc`.
pub(crate) fn jdbc_common_external_driver_database_type(config: &ConnectionConfig) -> Option<DatabaseType> {
    if config.db_type != DatabaseType::Jdbc {
        return None;
    }

    let profile = config.driver_profile.as_deref().map(|value| value.trim().to_ascii_lowercase());
    if let Some(profile) = profile.as_deref() {
        if matches!(
            profile,
            "doris"
                | "starrocks"
                | "gaussdb"
                | "gaussdb-m"
                | "opengauss"
                | "kingbase"
                | "dameng"
                | "databend"
                | "gbase"
                | "gbase8s"
                | "gbase8c"
                | "goldendb"
                | "hive"
                | "kyuubi"
                | "tdengine"
                | "impala"
                | "spark"
        ) {
            return None;
        }
    }

    let url = config
        .connection_string
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.starts_with("__DBX_SAVED_CREDENTIAL__:"))
        .map(str::to_ascii_lowercase);
    let driver = config
        .jdbc_driver_class
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase);

    let matches_vendor = |url_prefixes: &[&str], driver_classes: &[&str]| -> bool {
        let url_match = url.as_deref().map(|value| url_prefixes.iter().any(|prefix| value.starts_with(prefix)));
        let driver_match = driver.as_deref().map(|value| driver_classes.contains(&value));
        match (url_match, driver_match) {
            (Some(u), Some(d)) => u && d,
            (Some(u), None) => u,
            (None, Some(d)) => d,
            (None, None) => false,
        }
    };

    if matches_vendor(&["jdbc:postgresql:"], &["org.postgresql.driver"]) {
        return Some(DatabaseType::Postgres);
    }
    if matches_vendor(
        &["jdbc:mysql:", "jdbc:mariadb:"],
        &["com.mysql.cj.jdbc.driver", "com.mysql.jdbc.driver", "org.mariadb.jdbc.driver"],
    ) {
        return Some(DatabaseType::Mysql);
    }
    if matches_vendor(&["jdbc:db2:"], &["com.ibm.db2.jcc.db2driver"]) {
        return Some(DatabaseType::Db2);
    }
    if matches_vendor(&["jdbc:firebird:", "jdbc:firebirdsql:"], &["org.firebirdsql.jdbc.fbdriver"]) {
        return Some(DatabaseType::Firebird);
    }
    None
}

/// SQL Server over a generic JDBC connection runs T-SQL through the JDBC
/// plugin, so its scripts split with the SQL Server statement rules (#13514).
/// The plain `Jdbc` profile would cut a `BEGIN TRY ... END CATCH` batch at
/// every inner semicolon. The `jdbc:jtds:sqlserver:` prefix and the jTDS driver
/// cover the legacy open-source TDS driver alongside the Microsoft one.
pub(crate) fn is_sqlserver_external_driver_config(config: &ConnectionConfig) -> bool {
    if config.db_type != DatabaseType::Jdbc {
        return false;
    }

    let connection_string = config.connection_string.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let driver_class = config.jdbc_driver_class.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let sqlserver_url = connection_string.map(|value| {
        value.to_ascii_lowercase().starts_with("jdbc:sqlserver:")
            || value.to_ascii_lowercase().starts_with("jdbc:jtds:sqlserver:")
    });
    let sqlserver_driver = driver_class.map(|value| {
        matches!(
            value.to_ascii_lowercase().as_str(),
            "com.microsoft.sqlserver.jdbc.sqlserverdriver" | "net.sourceforge.jtds.jdbc.driver"
        )
    });

    match (sqlserver_url, sqlserver_driver) {
        (Some(url_matches), Some(driver_matches)) => url_matches && driver_matches,
        (Some(url_matches), None) => url_matches,
        (None, Some(driver_matches)) => driver_matches,
        (None, None) => false,
    }
}

fn external_driver_uses_mysql_ddl(config: &ConnectionConfig) -> bool {
    is_mysql_external_driver_config(config) || gaussdb_uses_m_jdbc_driver(config)
}

async fn external_driver_gaussdb_m_indexes(
    session: std::sync::Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<db::IndexInfo>, String> {
    let sql = gaussdb_m_indexes_sql(schema, table);
    log::debug!("[gaussdb-m][list_indexes] sql={sql}");

    let timeout = agent_metadata_timeout(Some(config));

    let result: db::QueryResult = session
        .invoke_with_timeout(
            "executeQuery",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "sql": sql,
                "maxRows": 1000,
                "fetchSize": 1000,
                "timeoutSecs": 60,
            }),
            timeout,
        )
        .await?;

    log::debug!("[gaussdb-m][list_indexes] row_count={}", result.rows.len());

    let col_index: std::collections::HashMap<String, usize> =
        result.columns.iter().enumerate().map(|(i, name)| (name.to_uppercase(), i)).collect();
    let get_str = |row: &[serde_json::Value], key: &str| -> String {
        let upper = key.to_uppercase();
        col_index.get(&upper).and_then(|&i| row.get(i)).and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    let get_i64 = |row: &[serde_json::Value], key: &str| -> Option<i64> {
        let upper = key.to_uppercase();
        col_index.get(&upper).and_then(|&i| row.get(i)).and_then(|v| v.as_i64())
    };

    let mut indexes: Vec<db::IndexInfo> = Vec::new();
    let mut current_name = String::new();
    let mut current_columns: Vec<String> = Vec::new();
    let mut current_is_expression: Vec<bool> = Vec::new();
    let mut current_non_unique: i64 = 1;
    let mut current_index_type: Option<String> = None;
    let mut current_comment: Option<String> = None;

    for row in &result.rows {
        let name = get_str(row, "INDEX_NAME");
        if name.is_empty() {
            log::debug!("[gaussdb-m][list_indexes] skipping row with empty INDEX_NAME: {:?}", row);
            continue;
        }

        if name != current_name {
            // Finalize previous index
            if !current_name.is_empty() {
                let is_primary =
                    current_name.to_lowercase().ends_with("_pkey") || current_name.eq_ignore_ascii_case("primary");
                indexes.push(db::IndexInfo {
                    owner: None,
                    key_directions: Vec::new(),
                    visibility: None,
                    key_metadata_complete: false,
                    name: current_name.clone(),
                    columns: current_columns.clone(),
                    is_unique: current_non_unique == 0,
                    is_primary,
                    filter: None,
                    index_type: current_index_type.clone(),
                    included_columns: None,
                    comment: current_comment.clone(),
                    key_is_expression: current_is_expression.clone(),
                    column_opclasses: vec![],
                    key_options: Vec::new(),
                    constraint_backed: false,
                    primary_key_constraint_name: None,
                });
            }
            // Start new index
            current_name = name;
            current_columns = Vec::new();
            current_is_expression = Vec::new();
            current_non_unique = get_i64(row, "NON_UNIQUE").unwrap_or(1);
            current_index_type = {
                let t = get_str(row, "INDEX_TYPE");
                if t.is_empty() {
                    None
                } else {
                    Some(t)
                }
            };
            current_comment = {
                let c = get_str(row, "INDEX_COMMENT");
                if c.is_empty() {
                    None
                } else {
                    Some(c)
                }
            };
        }

        // Build column name with prefix/sub_part suffix
        let column_name = get_str(row, "COLUMN_NAME");
        if column_name.is_empty() {
            continue;
        }

        // SUB_PART is bigint in STATISTICS; JDBC plugin sends it as JSON number,
        // but may also be null or string.
        let sub_part: String = col_index
            .get("SUB_PART")
            .and_then(|&i| row.get(i))
            .and_then(|v| {
                if v.is_null() {
                    None
                } else if let Some(n) = v.as_i64() {
                    Some(n.to_string())
                } else {
                    v.as_str().map(|s| s.to_string())
                }
            })
            .unwrap_or_default();

        if !sub_part.is_empty() && sub_part != "0" && sub_part != "NULL" {
            // Prefix index: COLUMN_NAME(SUB_PART) like "name(10)"
            current_columns.push(format!("{}({})", column_name, sub_part));
        } else {
            current_columns.push(column_name);
        }
        current_is_expression.push(false);
    }

    // Finalize last index
    if !current_name.is_empty() {
        let is_primary = current_name.to_lowercase().ends_with("_pkey") || current_name.eq_ignore_ascii_case("primary");
        indexes.push(db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: current_name,
            columns: current_columns,
            is_unique: current_non_unique == 0,
            is_primary,
            filter: None,
            index_type: current_index_type,
            included_columns: None,
            comment: current_comment,
            key_is_expression: current_is_expression,
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        });
    }

    Ok(indexes)
}

/// Index-list SQL for GaussDB M-mode (one row per index column, ordered by `SEQ_IN_INDEX`).
///
/// A GaussDB/openGauss GLOBAL index carries system attributes in `pg_index.indkey` as
/// negative attnums (e.g. `tableoid` = -7, `oid` = -2). `information_schema.STATISTICS`
/// reports those system attributes as ordinary key columns, even though `pg_get_indexdef`
/// omits them, so the object browser showed a bogus `tableoid` key part. Requiring a matching
/// `pg_attribute` row with `attnum > 0` drops the system attributes while keeping real columns
/// (including a genuine user column that happens to be named `oid`/`tableoid`).
///
/// Docs: https://support.huaweicloud.com/intl/en-us/centralized-m-comp-devg-v8-gaussdb/gaussdb-81-0134.html
/// The STATISTICS view has no EXPRESSION column in GaussDB M-mode, so expression indexes are
/// not represented via this path.
fn gaussdb_m_indexes_sql(schema: &str, table: &str) -> String {
    format!(
        "SELECT s.INDEX_NAME, s.COLUMN_NAME, s.SEQ_IN_INDEX, s.NON_UNIQUE, \
                s.INDEX_TYPE, s.INDEX_COMMENT, s.SUB_PART \
         FROM information_schema.STATISTICS s \
         JOIN pg_catalog.pg_class c \
           ON c.relname = s.TABLE_NAME \
         JOIN pg_catalog.pg_namespace n \
           ON n.oid = c.relnamespace AND n.nspname = s.TABLE_SCHEMA \
         JOIN pg_catalog.pg_attribute a \
           ON a.attrelid = c.oid AND a.attname = s.COLUMN_NAME AND a.attnum > 0 AND NOT a.attisdropped \
         WHERE s.TABLE_SCHEMA = {} AND s.TABLE_NAME = {} \
         ORDER BY s.INDEX_NAME, s.SEQ_IN_INDEX",
        sql_string(schema),
        sql_string(table),
    )
}

fn gaussdb_m_view_object_source_sql(
    config: &ConnectionConfig,
    _database: &str,
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
) -> Option<String> {
    (gaussdb_uses_m_jdbc_driver(config) && matches!(kind, db::ObjectSourceKind::View))
        .then(|| mysql_object_source_sql(schema, name, kind))
}

fn mysql_external_driver_ddl_sql(database: &str, schema: &str, table: &str) -> String {
    format!("SHOW CREATE TABLE {}", mysql_qualified_name(mysql_table_metadata_catalog(database, schema), table))
}

fn mysql_external_driver_ddl_from_query_result(
    result: db::QueryResult,
    named_ddl_column: &str,
    repair_comments: bool,
) -> Result<String, String> {
    let row = result.rows.first().ok_or_else(|| "DDL not found".to_string())?;
    let named_index = result.columns.iter().position(|column| column.trim().eq_ignore_ascii_case(named_ddl_column));
    let ddl = named_index
        .into_iter()
        .chain(std::iter::once(1))
        .filter_map(|index| query_result_cell_string(row, index))
        .find(|value| !value.trim().is_empty())
        .ok_or_else(|| "Failed to read DDL".to_string())?;
    if repair_comments && named_ddl_column.eq_ignore_ascii_case("Create Table") {
        Ok(normalize_mysql_display_ddl(ddl))
    } else {
        Ok(ensure_display_ddl_terminated(ddl))
    }
}

fn sqlite_object_type(kind: &db::ObjectSourceKind) -> &'static str {
    match kind {
        db::ObjectSourceKind::View | db::ObjectSourceKind::MaterializedView => "view",
        db::ObjectSourceKind::Procedure
        | db::ObjectSourceKind::Function
        | db::ObjectSourceKind::Trigger
        | db::ObjectSourceKind::Event
        | db::ObjectSourceKind::Sequence
        | db::ObjectSourceKind::Synonym
        | db::ObjectSourceKind::Job
        | db::ObjectSourceKind::Package
        | db::ObjectSourceKind::PackageBody
        | db::ObjectSourceKind::Type
        | db::ObjectSourceKind::TypeBody => "routine",
    }
}

fn sqlserver_object_type_filter(kind: &db::ObjectSourceKind) -> &'static str {
    match kind {
        db::ObjectSourceKind::View => "'V'",
        db::ObjectSourceKind::Procedure => "'P'",
        db::ObjectSourceKind::Function => "'FN','IF','TF','FS','FT'",
        db::ObjectSourceKind::Trigger => "'TR'",
        db::ObjectSourceKind::Event
        | db::ObjectSourceKind::Sequence
        | db::ObjectSourceKind::Synonym
        | db::ObjectSourceKind::Job
        | db::ObjectSourceKind::Package
        | db::ObjectSourceKind::PackageBody
        | db::ObjectSourceKind::Type
        | db::ObjectSourceKind::TypeBody
        | db::ObjectSourceKind::MaterializedView => "''",
    }
}

pub fn sqlserver_object_source_sql(schema: &str, name: &str, kind: &db::ObjectSourceKind) -> String {
    let object_type_filter = sqlserver_object_type_filter(kind);
    if schema.trim().is_empty() {
        // 保持历史语义：空 schema 不做“按默认 schema 解析”（OBJECT_ID 单参数形式），
        // 仍然走 schema+name 文本等值，空字符串 schema 不可能匹配 sys.schemas，结果为空。
        // 前端在打开源码前已用数据库名兜底 schema，因此调用方不会依赖默认 schema 解析。
        format!(
            "SELECT m.definition FROM sys.sql_modules m \
             JOIN sys.objects o ON o.object_id = m.object_id \
             JOIN sys.schemas s ON s.schema_id = o.schema_id \
             WHERE s.name = {} AND o.name = {} AND o.type IN ({})",
            sql_string(schema),
            sql_string(name),
            object_type_filter
        )
    } else {
        // 用 OBJECT_ID 解析限定名得到稳定 object_id 再关联 sys.sql_modules（与 DBeaver
        // `sys.sql_modules WHERE object_id = ...` 模式一致），避免文本等值谓词依赖
        // collation / 同名前缀对象的身份判定。schema 为空时不做默认 schema 解析。
        format!(
            "SELECT m.definition FROM sys.sql_modules m \
             JOIN sys.objects o ON o.object_id = m.object_id \
             WHERE o.object_id = {} AND o.type IN ({})",
            db::sqlserver::sqlserver_object_id_expression(schema, name),
            object_type_filter
        )
    }
}

pub fn postgres_object_source_sql(
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
    signature: Option<&str>,
) -> String {
    postgres_object_source_sql_inner(schema, name, kind, signature, true, false, true, PostgresCatalogCaps::default())
}

fn postgres_trigger_object_source_sql(schema: &str, name: &str, relation_name: Option<&str>) -> String {
    let relation_filter = relation_name
        .filter(|value| !value.trim().is_empty())
        .map(|value| format!(" AND c.relname = {}", sql_string(value)))
        .unwrap_or_default();
    format!(
        "SELECT pg_catalog.pg_get_triggerdef(t.oid, true) \
         FROM pg_catalog.pg_trigger t \
         JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = {} AND t.tgname = {} AND NOT t.tgisinternal{} \
         ORDER BY t.oid LIMIT 1",
        sql_string(schema),
        sql_string(name),
        relation_filter
    )
}

fn opengauss_object_source_sql(
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
    signature: Option<&str>,
    caps: PostgresCatalogCaps,
) -> String {
    postgres_object_source_sql_inner(schema, name, kind, signature, true, true, false, caps)
}

fn opengauss_sequence_object_source_sql(schema: &str, name: &str, include_cache: bool) -> String {
    let cache_clause = if include_cache {
        "'    cache ' || COALESCE((pg_sequence_last_value(c.oid)).cache_value::text, '1') || E'\\n' || "
    } else {
        ""
    };
    format!(
        "SELECT concat_ws(E'\\n\\n', \
           '-- auto-generated definition' || E'\\n' || \
           'create ' || CASE WHEN c.relkind IN ('L','Z') THEN 'large ' ELSE '' END || \
           'sequence ' || quote_ident(c.relname) || E'\\n' || \
           '    increment by ' || COALESCE(s.increment::text, '1') || E'\\n' || \
           '    minvalue ' || COALESCE(s.minimum_value::text, '1') || E'\\n' || \
           '    maxvalue ' || COALESCE(s.maximum_value::text, '9223372036854775807') || E'\\n' || \
           '    start with ' || COALESCE(s.start_value::text, '1') || E'\\n' || \
           {cache_clause} \
           CASE WHEN upper(COALESCE(s.cycle_option::text, 'NO')) = 'YES' \
             THEN '    cycle;' ELSE '    no cycle;' END, \
           'alter ' || CASE WHEN c.relkind IN ('L','Z') THEN 'large ' ELSE '' END || \
           'sequence ' || quote_ident(c.relname) || ' owner to ' || quote_ident(pg_get_userbyid(c.relowner)) || ';', \
           CASE WHEN owned.relname IS NOT NULL AND a.attname IS NOT NULL \
             THEN 'alter ' || CASE WHEN c.relkind IN ('L','Z') THEN 'large ' ELSE '' END || \
             'sequence ' || quote_ident(c.relname) || ' owned by ' || quote_ident(owned.relname) || '.' || quote_ident(a.attname) || ';' \
           END \
         ) \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         JOIN information_schema.sequences s \
           ON s.sequence_schema = n.nspname AND s.sequence_name = c.relname \
         LEFT JOIN pg_catalog.pg_depend d \
           ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' \
         LEFT JOIN pg_catalog.pg_class owned ON owned.oid = d.refobjid \
         LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid \
         WHERE n.nspname = {schema} AND c.relname = {name} AND c.relkind IN ('S','L','z','Z') \
         ORDER BY c.oid LIMIT 1",
        schema = sql_string(schema),
        name = sql_string(name)
    )
}

/// Servers without `pg_get_function_identity_arguments` (Redshift-compatible,
/// some legacy PostgreSQL forks like TBase) have their object *list* signature
/// built with the older `pg_get_function_arguments` formatter instead, which
/// includes `DEFAULT ...` clauses for parameters with default values. Matching
/// that signature against `pg_get_function_identity_arguments` (which never
/// includes `DEFAULT` clauses) then always misses for routines with default
/// parameters. This mirrors the signature filter but uses the same legacy
/// formatter so it matches what the list query actually produced.
/// Routine filter for pre-11 catalogs without `pg_proc.prokind` (they have no
/// procedures either, so this matches plain functions only).
const POSTGRES_LEGACY_ROUTINE_FILTER: &str = " AND NOT p.proisagg AND NOT p.proiswindow";

fn postgres_routine_signature_filter(signature: Option<&str>, formatter: &str) -> String {
    match signature {
        // GaussDB's A compatibility mode treats the SQL literal '' as NULL,
        // but the catalog formatter returns a non-NULL, zero-length string
        // for a routine without arguments. Keep that identity distinct from
        // an unspecified signature and from routines with only OUT arguments.
        Some("") => format!(" AND length({formatter}(p.oid)) = 0"),
        Some(value) => format!(" AND {formatter}(p.oid) = {}", sql_string(value)),
        None => String::new(),
    }
}

fn postgres_function_object_source_sql_with_legacy_signature(
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
    signature: Option<&str>,
    has_proc_prokind: bool,
) -> String {
    let prokind = if matches!(kind, db::ObjectSourceKind::Procedure) { "p" } else { "f" };
    let kind_filter = if has_proc_prokind {
        format!(" AND p.prokind = '{}'", prokind)
    } else {
        POSTGRES_LEGACY_ROUTINE_FILTER.to_string()
    };
    let signature_filter = postgres_routine_signature_filter(signature, "pg_get_function_arguments");
    format!(
        "SELECT pg_get_functiondef(p.oid) \
         FROM pg_proc p \
         JOIN pg_namespace n ON n.oid = p.pronamespace \
         WHERE n.nspname = {} AND p.proname = {}{}{} \
         ORDER BY p.oid LIMIT 1",
        sql_string(schema),
        sql_string(name),
        kind_filter,
        signature_filter
    )
}

fn postgres_function_object_source_sql_without_prokind(
    schema: &str,
    name: &str,
    signature: Option<&str>,
    unwrap_opengauss_record: bool,
) -> String {
    let source_expression =
        if unwrap_opengauss_record { "(pg_get_functiondef(p.oid)).definition" } else { "pg_get_functiondef(p.oid)" };
    let signature_filter = postgres_routine_signature_filter(signature, "pg_get_function_identity_arguments");
    format!(
        "SELECT {source_expression} \
         FROM pg_proc p \
         JOIN pg_namespace n ON n.oid = p.pronamespace \
         WHERE n.nspname = {} AND p.proname = {}{POSTGRES_LEGACY_ROUTINE_FILTER}{signature_filter} \
         ORDER BY p.oid LIMIT 1",
        sql_string(schema),
        sql_string(name)
    )
}

fn opengauss_routine_source_fallback_sqls(
    schema: &str,
    name: &str,
    object_type: &db::ObjectSourceKind,
    signature: Option<&str>,
    primary_err: &str,
) -> Vec<(&'static str, String)> {
    if !matches!(object_type, db::ObjectSourceKind::Function) {
        return vec![("text-return", postgres_object_source_sql(schema, name, object_type, signature))];
    }

    let mut fallbacks = Vec::with_capacity(3);
    if !postgres_missing_prokind_error(primary_err) {
        fallbacks.push(("text-return", postgres_object_source_sql(schema, name, object_type, signature)));
    }
    // Legacy Gauss-family catalogs vary independently in pg_get_functiondef's return type and prokind support.
    // Keep both no-prokind expressions so a server with both compatibility differences still succeeds.
    fallbacks.push((
        "record-return without prokind",
        postgres_function_object_source_sql_without_prokind(schema, name, signature, true),
    ));
    fallbacks.push((
        "text-return without prokind",
        postgres_function_object_source_sql_without_prokind(schema, name, signature, false),
    ));
    fallbacks
}

fn postgres_object_source_sql_inner(
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
    signature: Option<&str>,
    include_relispopulated: bool,
    unwrap_opengauss_record: bool,
    isolate_view_search_path: bool,
    caps: PostgresCatalogCaps,
) -> String {
    match kind {
        db::ObjectSourceKind::View | db::ObjectSourceKind::MaterializedView => {
            let materialized_populated_clause = if include_relispopulated {
                " || CASE WHEN c.relispopulated THEN ' WITH DATA' ELSE ' WITH NO DATA' END"
            } else {
                ""
            };
            let viewdef = if isolate_view_search_path {
                "pg_catalog.pg_get_viewdef(c.oid, 0)"
            } else {
                "pg_get_viewdef(c.oid, 0)"
            };
            let regexp_replace = if isolate_view_search_path { "pg_catalog.regexp_replace" } else { "regexp_replace" };
            let format_fn = if isolate_view_search_path { "pg_catalog.format" } else { "format" };
            let materialized_viewdef = format!("{regexp_replace}({viewdef}, ';[[:space:]]*$', '')");
            let materialized_source_expr = format!(
                "CASE WHEN {materialized_viewdef} ~* '^[[:space:]]*CREATE[[:space:]]+(OR[[:space:]]+REPLACE[[:space:]]+)?MATERIALIZED[[:space:]]+VIEW[[:space:]]+' \
                 THEN {materialized_viewdef} \
                 ELSE {format_fn}('CREATE MATERIALIZED VIEW %I.%I AS ', n.nspname, c.relname) || {materialized_viewdef}{materialized_populated_clause} \
                 END"
            );
            let search_path_cte = if isolate_view_search_path {
                "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) "
            } else {
                ""
            };
            let search_path_join = if isolate_view_search_path { " CROSS JOIN dbx_search_path path_guard" } else { "" };
            let search_path_guard = if isolate_view_search_path { " AND path_guard.applied IS NOT NULL" } else { "" };
            format!(
                "{search_path_cte}SELECT CASE WHEN c.relkind = 'm' THEN {} \
                 ELSE {format_fn}('CREATE OR REPLACE VIEW %I.%I AS ', n.nspname, c.relname) || {viewdef} \
                 END \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 {search_path_join} \
                 WHERE n.nspname = {} AND c.relname = {} AND c.relkind IN ('v','m'){search_path_guard} \
                 ORDER BY c.oid LIMIT 1",
                materialized_source_expr,
                sql_string(schema),
                sql_string(name)
            )
        }
        db::ObjectSourceKind::Procedure | db::ObjectSourceKind::Function => {
            let prokind = if matches!(kind, db::ObjectSourceKind::Procedure) { "p" } else { "f" };
            let source_expression = if unwrap_opengauss_record {
                "(pg_get_functiondef(p.oid)).definition"
            } else {
                "pg_get_functiondef(p.oid)"
            };
            let signature_filter = postgres_routine_signature_filter(signature, "pg_get_function_identity_arguments");
            // PostgreSQL 11 renamed the routine-kind columns to prokind; older
            // servers (and some Gauss-family kernels) only have proisagg and
            // proiswindow, so a hardcoded prokind reference fails before the
            // query even runs (#11161). Probe the catalog and pick the filter.
            let kind_filter = if caps.has_proc_prokind {
                format!(" AND p.prokind = '{}'", prokind)
            } else {
                // Procedures were introduced together with prokind, so on legacy
                // servers the legacy filter only ever matches plain functions.
                POSTGRES_LEGACY_ROUTINE_FILTER.to_string()
            };
            format!(
                "SELECT {source_expression} \
                 FROM pg_proc p \
                 JOIN pg_namespace n ON n.oid = p.pronamespace \
                 WHERE n.nspname = {} AND p.proname = {}{}{} \
                 ORDER BY p.oid LIMIT 1",
                sql_string(schema),
                sql_string(name),
                kind_filter,
                signature_filter
            )
        }
        db::ObjectSourceKind::Sequence => {
            if unwrap_opengauss_record {
                return opengauss_sequence_object_source_sql(schema, name, true);
            }
            // `pg_sequence` (and `CREATE SEQUENCE ... AS`) are PostgreSQL 10
            // additions, and `concat_ws()` arrived in PostgreSQL 9.1 (#16819);
            // legacy servers get the plain pre-10 DDL joined without
            // `concat_ws()` (found while verifying #11161 on a real 9.6 server).
            if !caps.has_pg_sequence {
                return format!(
                    "SELECT '-- auto-generated definition' || E'\\n' || \
                   'create sequence ' || quote_ident(c.relname) || ';' || E'\\n\\n' || \
                   'alter sequence ' || quote_ident(c.relname) || ' owner to ' || quote_ident(pg_get_userbyid(c.relowner)) || ';' || \
                   CASE WHEN owned.relname IS NOT NULL AND a.attname IS NOT NULL \
                     THEN E'\\n\\n' || 'alter sequence ' || quote_ident(c.relname) || ' owned by ' || quote_ident(owned.relname) || '.' || quote_ident(a.attname) || ';' \
                     ELSE '' \
                   END \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 LEFT JOIN pg_catalog.pg_depend d \
                   ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' \
                 LEFT JOIN pg_catalog.pg_class owned ON owned.oid = d.refobjid \
                 LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid \
                 WHERE n.nspname = {} AND c.relname = {} AND c.relkind = 'S' \
                 ORDER BY c.oid LIMIT 1",
                    sql_string(schema),
                    sql_string(name)
                );
            }
            format!(
                "SELECT concat_ws(E'\\n\\n', \
                   '-- auto-generated definition' || E'\\n' || \
                   'create sequence ' || quote_ident(c.relname) || E'\\n' || \
                   '    as ' || pg_catalog.format_type(s.seqtypid, NULL) || E'\\n' || \
                   '    increment by ' || s.seqincrement || E'\\n' || \
                   '    minvalue ' || s.seqmin || E'\\n' || \
                   '    maxvalue ' || s.seqmax || E'\\n' || \
                   '    start with ' || s.seqstart || E'\\n' || \
                   '    cache ' || s.seqcache || E'\\n' || \
                   CASE WHEN s.seqcycle THEN '    cycle;' ELSE '    no cycle;' END, \
                   'alter sequence ' || quote_ident(c.relname) || ' owner to ' || quote_ident(pg_get_userbyid(c.relowner)) || ';', \
                   CASE WHEN owned.relname IS NOT NULL AND a.attname IS NOT NULL \
                     THEN 'alter sequence ' || quote_ident(c.relname) || ' owned by ' || quote_ident(owned.relname) || '.' || quote_ident(a.attname) || ';' \
                   END \
                 ) \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid \
                 LEFT JOIN pg_catalog.pg_depend d \
                   ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'a' \
                 LEFT JOIN pg_catalog.pg_class owned ON owned.oid = d.refobjid \
                 LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid \
                 WHERE n.nspname = {} AND c.relname = {} AND c.relkind = 'S' \
                 ORDER BY c.oid LIMIT 1",
                sql_string(schema),
                sql_string(name)
            )
        }
        db::ObjectSourceKind::Trigger
        | db::ObjectSourceKind::Event
        | db::ObjectSourceKind::Synonym
        | db::ObjectSourceKind::Job
        | db::ObjectSourceKind::Package
        | db::ObjectSourceKind::PackageBody
        | db::ObjectSourceKind::Type
        | db::ObjectSourceKind::TypeBody => "SELECT NULL WHERE FALSE".to_string(),
    }
}

pub fn oracle_object_source_sql(schema: &str, name: &str, kind: &db::ObjectSourceKind) -> String {
    // Scheduler jobs are currently an Xugu-specific Agent object. Do not
    // manufacture an Oracle DBMS_METADATA request for a kind Oracle does not
    // expose through this generic source-SQL helper.
    if matches!(kind, db::ObjectSourceKind::Job) {
        return String::new();
    }
    let object_type = match kind {
        db::ObjectSourceKind::View => "VIEW",
        db::ObjectSourceKind::MaterializedView => "MATERIALIZED_VIEW",
        db::ObjectSourceKind::Procedure => "PROCEDURE",
        db::ObjectSourceKind::Function => "FUNCTION",
        db::ObjectSourceKind::Trigger => "TRIGGER",
        db::ObjectSourceKind::Event => "EVENT",
        db::ObjectSourceKind::Sequence => "SEQUENCE",
        db::ObjectSourceKind::Synonym => "SYNONYM",
        db::ObjectSourceKind::Job => "",
        // `PACKAGE` makes DBMS_METADATA emit the specification *and* the body as two
        // CREATE statements. The editor would then hold two objects, which every later
        // step treats as one: saving failed with "must contain exactly one complete
        // object definition", and the readback comparison could never match.
        // `PACKAGE_SPEC` is the specification alone, matching `source_integrity_sql`.
        db::ObjectSourceKind::Package => "PACKAGE_SPEC",
        db::ObjectSourceKind::PackageBody => "PACKAGE_BODY",
        db::ObjectSourceKind::Type => "TYPE",
        db::ObjectSourceKind::TypeBody => "TYPE_BODY",
    };
    if schema.trim().is_empty() {
        format!("SELECT DBMS_METADATA.GET_DDL({}, {}) FROM DUAL", sql_string(object_type), sql_string(name))
    } else {
        format!(
            "SELECT DBMS_METADATA.GET_DDL({}, {}, {}) FROM DUAL",
            sql_string(object_type),
            sql_string(name),
            sql_string(schema)
        )
    }
}

pub fn sqlite_object_source_sql(schema: &str, name: &str, kind: &db::ObjectSourceKind) -> String {
    format!(
        "SELECT sql FROM {}.sqlite_master WHERE type = {} AND name = {}",
        db::sqlite::sqlite_quote_schema_ident(schema),
        sql_string(sqlite_object_type(kind)),
        sql_string(name)
    )
}

async fn sqlite_object_source(
    pool: &db::sqlite::SqliteHandle,
    schema: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
) -> Result<String, String> {
    let pool = pool.clone();
    let schema = schema.to_string();
    let name = sql_string(name);
    let object_type = sql_string(sqlite_object_type(kind));
    tokio::task::spawn_blocking(move || {
        pool.with_connection(|conn| {
            let schema = db::sqlite::sqlite_quote_schema_ident_for_connection(conn, &schema)?;
            let sql = format!("SELECT sql FROM {schema}.sqlite_master WHERE type = {object_type} AND name = {name}");
            conn.query_row(&sql, [], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn mysql_object_source_sql(database: &str, name: &str, kind: &db::ObjectSourceKind) -> String {
    let qualified_name = mysql_qualified_name(database, name);
    match kind {
        db::ObjectSourceKind::View => format!("SHOW CREATE VIEW {qualified_name}"),
        db::ObjectSourceKind::Procedure => format!("SHOW CREATE PROCEDURE {qualified_name}"),
        db::ObjectSourceKind::Function => format!("SHOW CREATE FUNCTION {qualified_name}"),
        db::ObjectSourceKind::Trigger => format!("SHOW CREATE TRIGGER {qualified_name}"),
        db::ObjectSourceKind::Event => format!("SHOW CREATE EVENT {qualified_name}"),
        db::ObjectSourceKind::Sequence
        | db::ObjectSourceKind::Synonym
        | db::ObjectSourceKind::Job
        | db::ObjectSourceKind::Package
        | db::ObjectSourceKind::PackageBody
        | db::ObjectSourceKind::Type
        | db::ObjectSourceKind::TypeBody => String::new(),
        // Doris and StarRocks expose materialized views via `SHOW CREATE MATERIALIZED VIEW`.
        // MySQL itself never reaches this arm in normal use: the desktop capabilities map at
        // apps/desktop/src/lib/database/databaseObjectCapabilities.ts has no "mysql" entry,
        // so the UI never sends MaterializedView for a real MySQL connection. If something
        // else forces the kind through, MySQL 8.x will surface a syntax error instead of
        // silently returning empty, which is the desired fail-loud behaviour.
        db::ObjectSourceKind::MaterializedView => {
            format!("SHOW CREATE MATERIALIZED VIEW {qualified_name}")
        }
    }
}

/// Fallback query used when the server rejects `SHOW CREATE TRIGGER`.
///
/// Some MySQL-compatible servers stop parsing at the `TRIGGER` keyword with
/// `ERROR 1064`, even though `information_schema.TRIGGERS` has existed since
/// MySQL 5.0 and the table-structure editor already renders triggers from those
/// columns. Reading the same row lets the object-source view stay usable there.
///
/// `DEFINER` is selected on purpose: the primary `SHOW CREATE TRIGGER` path
/// reports it, and the object-source dialog lets the user edit and save the
/// text (a `DROP TRIGGER` + `CREATE TRIGGER` replay), so dropping it would
/// silently hand the trigger to whoever is connected.
pub(crate) fn mysql_trigger_source_sql(database: &str, name: &str) -> String {
    format!(
        "SELECT TRIGGER_NAME, DEFINER, ACTION_TIMING, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_STATEMENT \
         FROM information_schema.TRIGGERS \
         WHERE TRIGGER_SCHEMA = BINARY {} AND TRIGGER_NAME = BINARY {}",
        sql_string(database),
        sql_string(name)
    )
}

/// Whether a failed `SHOW CREATE TRIGGER` looks like the server does not
/// support the statement at all.
///
/// The fallback is a second round trip, so it must not fire for a missing
/// trigger (`ERROR 1360`), a permission problem or a dropped connection: those
/// errors are the answer the caller wants, not a reason to hide them behind a
/// fallback failure.
pub(crate) fn mysql_show_create_trigger_is_unsupported(error: &str) -> bool {
    error.contains("ERROR 1064")
}

/// Rebuilds the `CREATE TRIGGER` text from an `information_schema.TRIGGERS`
/// row selected by [`mysql_trigger_source_sql`].
///
/// Cell order: name, definer, timing, manipulation, table, statement. Every
/// mandatory cell must be present; a missing one would otherwise render a
/// definition MySQL cannot parse (for example `CREATE TRIGGER `x`  ON ...`).
pub(crate) fn mysql_trigger_source_ddl_from_cells(cells: &[Option<String>], database: &str) -> Result<String, String> {
    let required = [
        (0usize, "TRIGGER_NAME"),
        (2, "ACTION_TIMING"),
        (3, "EVENT_MANIPULATION"),
        (4, "EVENT_OBJECT_TABLE"),
        (5, "ACTION_STATEMENT"),
    ];
    for (index, column) in required {
        let present =
            cells.get(index).and_then(|cell| cell.as_deref()).map(str::trim).is_some_and(|value| !value.is_empty());
        if !present {
            return Err(format!("information_schema.TRIGGERS returned no {column}"));
        }
    }
    let cell = |index: usize| -> &str { cells.get(index).and_then(|cell| cell.as_deref()).unwrap_or_default().trim() };
    // The definer is optional: some servers report it as NULL, and a missing
    // one is legitimate (the trigger then belongs to the executing user).
    let definer = match cell(1).rsplit_once('@') {
        Some((user, host)) => format!("DEFINER={}@{} ", mysql_ident(user), mysql_ident(host)),
        None => String::new(),
    };
    Ok(format!(
        "CREATE {definer}TRIGGER {} {} {} ON {}.{} FOR EACH ROW {}",
        mysql_ident(cell(0)),
        cell(2),
        cell(3),
        mysql_ident(database),
        mysql_ident(cell(4)),
        cell(5)
    ))
}

/// Column index of the DDL text in the row returned by the statements generated
/// by [`mysql_object_source_sql`].
///
/// The shape of the result is dialect-dependent:
/// - `SHOW CREATE VIEW`, Doris/StarRocks `SHOW CREATE MATERIALIZED VIEW` →
///   `(Name, DDL)` → DDL at index `1`.
/// - `SHOW CREATE PROCEDURE`, `SHOW CREATE FUNCTION`, `SHOW CREATE TRIGGER` →
///   `(Name, sql_mode, DDL, …)` → DDL at index `2`.
/// - `SHOW CREATE EVENT` → `(Event, sql_mode, time_zone, Create Event, …)` →
///   DDL at index `3` (it has an extra `time_zone` column before the DDL).
///
/// Encoded as a function so the index can be unit-tested without a live DB.
pub(crate) fn mysql_object_source_ddl_column_index(kind: &db::ObjectSourceKind) -> usize {
    match kind {
        db::ObjectSourceKind::View | db::ObjectSourceKind::MaterializedView => 1,
        db::ObjectSourceKind::Procedure
        | db::ObjectSourceKind::Function
        | db::ObjectSourceKind::Trigger
        | db::ObjectSourceKind::Sequence
        | db::ObjectSourceKind::Synonym
        | db::ObjectSourceKind::Job
        | db::ObjectSourceKind::Package
        | db::ObjectSourceKind::PackageBody
        | db::ObjectSourceKind::Type
        | db::ObjectSourceKind::TypeBody => 2,
        db::ObjectSourceKind::Event => 3,
    }
}

fn postgres_view_source_fallback_sql_inner(schema: &str, name: &str, isolate_search_path: bool) -> String {
    if isolate_search_path {
        format!(
            "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) \
             SELECT v.definition \
             FROM pg_catalog.pg_views v \
             CROSS JOIN dbx_search_path path_guard \
             WHERE v.schemaname = {} AND v.viewname = {} AND path_guard.applied IS NOT NULL \
             LIMIT 1",
            sql_string(schema),
            sql_string(name)
        )
    } else {
        format!(
            "SELECT definition \
             FROM pg_catalog.pg_views \
             WHERE schemaname = {} AND viewname = {} \
             LIMIT 1",
            sql_string(schema),
            sql_string(name)
        )
    }
}

pub fn postgres_view_source_fallback_sql(schema: &str, name: &str) -> String {
    postgres_view_source_fallback_sql_inner(schema, name, true)
}

fn first_string_cell(result: db::QueryResult) -> Result<String, String> {
    result
        .rows
        .first()
        .and_then(|row| row.iter().find_map(|value| value.as_str().map(str::to_string)))
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Object source not found".to_string())
}

fn parse_hex_u32(value: &str, offset: usize) -> Option<u32> {
    let end = offset.checked_add(8)?;
    u32::from_str_radix(value.get(offset..end)?, 16).ok()
}

fn is_sql_routine_definition(source: &str) -> bool {
    let mut words = source.split_ascii_whitespace();
    if !words.next().is_some_and(|word| word.eq_ignore_ascii_case("CREATE")) {
        return false;
    }

    let Some(next) = words.next() else {
        return false;
    };
    let kind = if next.eq_ignore_ascii_case("OR") {
        if !words.next().is_some_and(|word| word.eq_ignore_ascii_case("REPLACE")) {
            return false;
        }
        words.next()
    } else {
        Some(next)
    };

    kind.is_some_and(|word| word.eq_ignore_ascii_case("FUNCTION") || word.eq_ignore_ascii_case("PROCEDURE"))
}

fn decode_opengauss_functiondef_record(source: &str) -> Option<String> {
    const RECORD_HEADER_HEX_LEN: usize = 48;
    const INT4_OID: u32 = 23;
    const TEXT_OID: u32 = 25;

    let hex = source.strip_prefix("0x").or_else(|| source.strip_prefix("0X"))?;
    if hex.len() < RECORD_HEADER_HEX_LEN || !hex.is_ascii() || !hex.len().is_multiple_of(2) {
        return None;
    }
    if parse_hex_u32(hex, 0)? != 2
        || parse_hex_u32(hex, 8)? != INT4_OID
        || parse_hex_u32(hex, 16)? != 4
        || parse_hex_u32(hex, 24).is_none()
        || parse_hex_u32(hex, 32)? != TEXT_OID
    {
        return None;
    }

    let definition_len = usize::try_from(parse_hex_u32(hex, 40)?).ok()?;
    let expected_len = RECORD_HEADER_HEX_LEN.checked_add(definition_len.checked_mul(2)?)?;
    if hex.len() != expected_len {
        return None;
    }

    let definition_hex = &hex[RECORD_HEADER_HEX_LEN..];
    let mut definition = Vec::with_capacity(definition_len);
    for pair in definition_hex.as_bytes().chunks_exact(2) {
        let pair = std::str::from_utf8(pair).ok()?;
        definition.push(u8::from_str_radix(pair, 16).ok()?);
    }
    let definition = String::from_utf8(definition).ok()?;
    is_sql_routine_definition(&definition).then_some(definition)
}

pub(crate) fn normalize_routine_object_source(source: String) -> String {
    decode_opengauss_functiondef_record(&source).unwrap_or(source)
}

fn doris_view_definition_needed(native_doris: bool, kind: &db::ObjectSourceKind, error: &MysqlDdlQueryError) -> bool {
    native_doris
        && matches!(kind, db::ObjectSourceKind::View)
        && matches!(error, MysqlDdlQueryError::Query(mysql_async::Error::Server(error)) if error.code == 1142)
}

fn doris_view_definition_result(
    name: &str,
    primary: MysqlDdlQueryError,
    fallback: Result<String, MysqlDdlQueryError>,
) -> Result<String, String> {
    let definition = match fallback {
        Ok(value) => db::doris::view_source_from_definition(name, &value),
        Err(MysqlDdlQueryError::Query(err)) if !matches!(err, mysql_async::Error::Server(_)) => {
            return Err(err.to_string());
        }
        Err(_) => None,
    };
    definition.ok_or_else(|| primary.to_string())
}

pub(crate) async fn mysql_object_source(
    pool: &db::mysql::MySqlPool,
    database: &str,
    name: &str,
    kind: &db::ObjectSourceKind,
    native_doris: bool,
) -> Result<String, String> {
    let primary_sql = mysql_object_source_sql(database, name, kind);
    let primary_column_index = mysql_object_source_ddl_column_index(kind);
    let mut conn = db::mysql::get_conn_with_timeout(pool, pool.checkout_timeout()).await?;

    match read_mysql_object_source_row(&mut conn, &primary_sql, primary_column_index).await {
        Ok(source) => Ok(source),
        Err(primary) if doris_view_definition_needed(native_doris, kind, &primary) => {
            let sql = db::doris::view_definition_sql(database, name);
            doris_view_definition_result(name, primary, read_mysql_object_source_row(&mut conn, &sql, 0).await)
        }
        Err(primary_err)
            if matches!(kind, db::ObjectSourceKind::Trigger)
                && mysql_show_create_trigger_is_unsupported(&primary_err.to_string()) =>
        {
            // Servers that predate SHOW CREATE TRIGGER (or forks that never
            // implemented it) reject the statement at the TRIGGER keyword.
            // information_schema.TRIGGERS still carries the definer, timing,
            // event, table and statement, so the definition can be rebuilt.
            let fallback_sql = mysql_trigger_source_sql(database, name);
            read_mysql_trigger_source_row(&mut conn, &fallback_sql, database).await.map_err(|fallback_err| {
                format!(
                    "fallback query against information_schema.TRIGGERS failed ({fallback_err}); \
                         SHOW CREATE TRIGGER error was ({primary_err})"
                )
            })
        }
        Err(primary_err) if matches!(kind, db::ObjectSourceKind::MaterializedView) => {
            // StarRocks predating PR 73396 rejects SHOW CREATE MATERIALIZED VIEW for
            // sync MVs. Fall back to the persistent definition exposed by
            // information_schema.materialized_views. The fallback returns a single
            // column (MATERIALIZED_VIEW_DEFINITION) so the column index is always 0.
            let fallback_sql = db::starrocks::materialized_view_definition_sql(database, name);
            read_mysql_object_source_row(&mut conn, &fallback_sql, 0).await.map_err(|fallback_err| {
                format!(
                    "SHOW CREATE MATERIALIZED VIEW failed ({primary_err}); \
                         fallback query against information_schema.materialized_views failed ({fallback_err})"
                )
            })
        }
        Err(e) => Err(e.to_string()),
    }
}

async fn read_mysql_object_source_row(
    conn: &mut mysql_async::Conn,
    sql: &str,
    ddl_column_index: usize,
) -> Result<String, MysqlDdlQueryError> {
    use mysql_async::prelude::*;
    let result = conn.query_iter(sql).await.map_err(MysqlDdlQueryError::Query)?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(MysqlDdlQueryError::Query)?;
    let row = rows.first().ok_or_else(|| MysqlDdlQueryError::Result("Object source not found".into()))?;
    row.get_opt::<String, usize>(ddl_column_index)
        .and_then(|result| result.ok())
        .or_else(|| {
            row.get_opt::<Vec<u8>, usize>(ddl_column_index)
                .and_then(|result| result.ok())
                .map(|b| String::from_utf8_lossy(&b).to_string())
        })
        .ok_or_else(|| MysqlDdlQueryError::Result("Failed to read object source".into()))
}

/// Reads the fallback `information_schema.TRIGGERS` row and rebuilds the
/// definition. Column order must match [`mysql_trigger_source_sql`]; the
/// mapping and validation live in [`mysql_trigger_source_ddl_from_cells`] so
/// they can be tested without a live server.
async fn read_mysql_trigger_source_row(
    conn: &mut mysql_async::Conn,
    sql: &str,
    database: &str,
) -> Result<String, String> {
    use mysql_async::prelude::*;
    let result = conn.query_iter(sql).await.map_err(|e| e.to_string())?;
    let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(|e| e.to_string())?;
    let row = rows.first().ok_or("Trigger source not found")?;
    let cell = |index: usize| -> Option<String> {
        row.get_opt::<String, usize>(index).and_then(|result| result.ok()).or_else(|| {
            row.get_opt::<Vec<u8>, usize>(index)
                .and_then(|result| result.ok())
                .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        })
    };
    let cells = [cell(0), cell(1), cell(2), cell(3), cell(4), cell(5)];
    mysql_trigger_source_ddl_from_cells(&cells, database)
}

/// Whether a connection may serve custom type details (phase 2). Kept
/// separate from listing support so a future per-kind DDL capability can be
/// toggled independently.
fn supports_custom_type_details(config: &ConnectionConfig) -> bool {
    oracle_type_details::dialect(config).is_some()
        || matches!(
            config.db_type,
            DatabaseType::Postgres
                | DatabaseType::OpenGauss
                | DatabaseType::Gaussdb
                | DatabaseType::Kingbase
                | DatabaseType::Vastbase
        )
}

pub async fn get_custom_type_details_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<db::CustomTypeDetails, String> {
    retry_metadata_connection(state, connection_id, Some(database), || {
        get_custom_type_details_once(state, connection_id, database, schema, name)
    })
    .await
}

/// Read a type-management snapshot through the same Agent/JDBC query boundary
/// as custom-type details. This is intentionally a narrow dictionary adapter;
/// execution remains a separate, explicit user-confirmed operation.
pub async fn get_oracle_type_management_snapshot_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    owner: &str,
    name: &str,
) -> Result<db::OracleTypeManagementSnapshot, String> {
    get_oracle_type_management_snapshot_with_objects_core(state, connection_id, database, owner, name, &[]).await
}

/// Known identities let recovery inspect objects whose dependency edges vanished
/// after an earlier confirmed DROP. Definitions still come from the live database.
pub async fn get_oracle_type_management_snapshot_with_objects_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    owner: &str,
    name: &str,
    known_objects: &[db::OracleTypeManagementObjectKey],
) -> Result<db::OracleTypeManagementSnapshot, String> {
    if known_objects.len() > 500 {
        return Err("TYPE recovery can inspect at most 500 known object identities.".into());
    }
    let config = connection_config(state, connection_id).await;
    let config = config.as_ref().ok_or_else(|| "connection not found".to_string())?;
    let dialect = oracle_type_details::dialect(config)
        .ok_or_else(|| "TYPE management is supported only for Oracle-family connections".to_string())?;
    let run = |sql: String| run_oracle_type_management_query(state, connection_id, database, sql, 10_000);
    let (acting_user, acting_user_read) = oracle_type_management::acting_user(&run).await;
    let (dependencies, dependencies_read) = oracle_type_management::dependencies(dialect, owner, name, &run).await;
    let (direct_privileges, privileges_read) =
        oracle_type_management::direct_privileges(dialect, owner, name, &run).await;

    let mut objects = Vec::new();
    let mut identities = vec![
        (owner.to_string(), name.to_string(), "TYPE".to_string()),
        (owner.to_string(), name.to_string(), "TYPE BODY".to_string()),
    ];
    identities.extend(known_objects.iter().map(|key| (key.owner.clone(), key.name.clone(), key.object_type.clone())));
    for dependency in &dependencies {
        identities.push((dependency.owner.clone(), dependency.name.clone(), dependency.object_type.clone()));
        if dependency.object_type == "TYPE" {
            identities.push((dependency.owner.clone(), dependency.name.clone(), "TYPE BODY".to_string()));
        }
    }
    let mut object_keys = HashSet::new();
    let mut persistent_references = Vec::new();
    let mut persistent_references_read = oracle_type_management::available();
    for (object_owner, object_name, object_type) in identities {
        if !object_keys.insert((object_owner.clone(), object_name.clone(), object_type.clone())) {
            continue;
        }
        let mut object =
            oracle_type_management::object_metadata(dialect, &object_owner, &object_name, &object_type, &run).await;
        let source_kind = match object_type.as_str() {
            "TYPE" => Some(db::ObjectSourceKind::Type),
            "TYPE BODY" | "CLASS_BODY" => Some(db::ObjectSourceKind::TypeBody),
            "CLASS" | "CLLT" => Some(db::ObjectSourceKind::Type),
            "FUNCTION" => Some(db::ObjectSourceKind::Function),
            "PROCEDURE" => Some(db::ObjectSourceKind::Procedure),
            "PACKAGE" => Some(db::ObjectSourceKind::Package),
            "PACKAGE BODY" => Some(db::ObjectSourceKind::PackageBody),
            "VIEW" => Some(db::ObjectSourceKind::View),
            "MATERIALIZED VIEW" => Some(db::ObjectSourceKind::MaterializedView),
            "TRIGGER" => Some(db::ObjectSourceKind::Trigger),
            _ => None,
        };
        let (source, source_read) = if object.exists == Some(false) {
            (None, oracle_type_management::available())
        } else if let Some(source_kind) = source_kind.clone() {
            match get_object_source_core(
                state,
                connection_id,
                database,
                &object_owner,
                &object_name,
                source_kind,
                None,
                None,
            )
            .await
            {
                Ok(source) => (
                    Some(source.source),
                    db::TypeMetadataRead { state: db::TypeMetadataState::Available, reason: None },
                ),
                Err(error) => {
                    (None, db::TypeMetadataRead { state: db::TypeMetadataState::Unavailable, reason: Some(error) })
                }
            }
        } else {
            (
                None,
                db::TypeMetadataRead {
                    state: db::TypeMetadataState::Unsupported,
                    reason: Some(format!("Source for {object_type} is not available through the type manager")),
                },
            )
        };
        object.source = source;
        object.source_read = source_read;
        object.source_fingerprint = source_kind.and_then(|kind| {
            object.source.as_ref().and_then(|source| {
                dbx_sql::object_source_sql::build_oracle_type_management_source(
                    dbx_sql::object_source_sql::EditableObjectSourceSqlInput {
                        database_type: match dialect {
                            oracle_type_details::Dialect::Oracle => DatabaseType::Oracle,
                            oracle_type_details::Dialect::OceanBase => DatabaseType::OceanbaseOracle,
                            oracle_type_details::Dialect::Dameng => DatabaseType::Dameng,
                        },
                        object_type: kind,
                        schema: Some(object_owner.clone()),
                        name: object_name.clone(),
                        source: source.clone(),
                        identifier_quote: None,
                    },
                )
                .ok()
                .map(|(_, fingerprint)| fingerprint)
            })
        });
        let is_type = object_type == "TYPE";
        let (object_privileges, object_privileges_read) = if is_type {
            if object_owner == owner && object_name == name {
                (direct_privileges.clone(), privileges_read.clone())
            } else {
                oracle_type_management::direct_privileges(dialect, &object_owner, &object_name, &run).await
            }
        } else {
            (
                Vec::new(),
                db::TypeMetadataRead {
                    state: db::TypeMetadataState::Unsupported,
                    reason: Some(
                        "Direct grants are read only for objects that the type manager may replace".to_string(),
                    ),
                },
            )
        };
        object.direct_privileges = object_privileges;
        object.privileges_read = object_privileges_read;
        if is_type {
            let (references, read) =
                oracle_type_management::persistent_references(dialect, &object_owner, &object_name, &run).await;
            persistent_references.extend(references);
            if read.state != db::TypeMetadataState::Available {
                persistent_references_read.state = db::TypeMetadataState::Incomplete;
                let reason = format!(
                    "{object_owner}.{object_name}: {}",
                    read.reason.unwrap_or_else(|| "Persistent references are unknown".into())
                );
                persistent_references_read.reason.get_or_insert_with(String::new).push_str(&format!("{reason}\n"));
            }
        }
        objects.push(object);
    }
    let root = objects
        .iter()
        .find(|object| object.owner == owner && object.name == name && object.object_type == "TYPE")
        .unwrap();
    let body = objects
        .iter()
        .find(|object| object.owner == owner && object.name == name && object.object_type == "TYPE BODY")
        .unwrap();
    let (type_source, type_source_read) = (root.source.clone(), root.source_read.clone());
    let (body_source, body_source_read) = (body.source.clone(), body.source_read.clone());
    let (details, details_read) = if root.exists == Some(false) {
        (None, oracle_type_management::available())
    } else {
        match get_custom_type_details_core(state, connection_id, database, owner, name).await {
            Ok(details) => (Some(details), oracle_type_management::available()),
            Err(error) => (None, oracle_type_management::unavailable(error)),
        }
    };
    Ok(db::OracleTypeManagementSnapshot {
        target: db::OracleTypeManagementTarget {
            connection_id: connection_id.to_string(),
            database: database.to_string(),
            owner: owner.to_string(),
            name: name.to_string(),
        },
        acting_user,
        acting_user_read,
        visibility_scope: "current-user-visible-dictionaries".to_string(),
        details,
        details_read,
        type_source,
        type_source_read,
        body_source,
        body_source_read,
        objects,
        dependencies,
        dependencies_read,
        persistent_references,
        persistent_references_read,
        direct_privileges,
        privileges_read,
    })
}

/// Shared query transport for TYPE metadata and bounded scalar verification.
/// These are ordinary reads on the existing Agent/ExternalDriver RPC contract.
async fn run_oracle_type_management_query(
    state: &AppState,
    connection_id: &str,
    database: &str,
    sql: String,
    max_rows: usize,
) -> Result<db::QueryResult, String> {
    let config = connection_config(state, connection_id).await.ok_or("connection not found")?;
    if oracle_type_details::dialect(&config).is_none() {
        return Err("TYPE management requires an Oracle-family connection".into());
    }
    let timeout = agent_metadata_timeout(Some(&config));
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let response: oracle_type_management::QueryResponse = match clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")? {
        PoolKind::Agent(client) => client.lock().await.execute_query_with_timeout(agent_execute_query_params(&sql, if database.is_empty() { None } else { Some(database) }, None, QueryExecutionOptions { max_rows: Some(max_rows), ..Default::default() }), timeout).await,
        PoolKind::ExternalDriver { config, session, .. } => session.invoke_with_timeout("executeQuery", serde_json::json!({ "connection": config.as_ref(), "database": database, "sql": sql, "maxRows": max_rows, "fetchSize": 1000 }), timeout).await,
        _ => Err("Oracle-family TYPE management requires an Agent or JDBC query transport".into()),
    }?;
    response.into_result()
}

pub async fn verify_oracle_type_data_core(
    state: &AppState,
    input: db::OracleTypeDataRequest,
) -> Result<db::OracleTypeDataResult, String> {
    let target = input.target.clone();
    let config = connection_config(state, &target.connection_id).await.ok_or("connection not found")?;
    let dialect =
        oracle_type_details::dialect(&config).ok_or("TYPE data verification requires an Oracle-family connection")?;
    if input.action == "register" {
        let mapping = input.mapping.as_ref().ok_or("A permanent data mapping is required")?;
        let snapshot = get_oracle_type_management_snapshot_core(
            state,
            &target.connection_id,
            &target.database,
            &target.owner,
            &target.name,
        )
        .await?;
        // Registration is a read-only, full-table proof, not permission to run
        // TYPE DDL. DM can identify the table while its UDT column code remains
        // unknown; the execution planner still requires complete live references.
        if !snapshot
            .persistent_references
            .iter()
            .any(|r| r.owner == mapping.source.owner && r.table_name == mapping.source.name)
        {
            return Err(
                "Register the original complete data projection before changing or removing its live TYPE reference"
                    .into(),
            );
        }
    }
    oracle_type_data::read(dialect, input, |sql| {
        run_oracle_type_management_query(state, &target.connection_id, &target.database, sql, 10_002)
    })
    .await
}

pub async fn prepare_oracle_type_evolution_core(
    state: &AppState,
    input: db::OracleTypeEvolutionRequest,
) -> Result<db::OracleTypeEvolutionManifest, String> {
    let target = input.target.clone();
    let config = connection_config(state, &target.connection_id).await.ok_or("connection not found")?;
    if oracle_type_details::dialect(&config) != Some(oracle_type_details::Dialect::Oracle) {
        return Err("Native ALTER TYPE evolution is not enabled for this database dialect; retain the source or use the verified manual mapping route".into());
    }
    let snapshot = get_oracle_type_management_snapshot_core(
        state,
        &target.connection_id,
        &target.database,
        &target.owner,
        &target.name,
    )
    .await?;
    oracle_type_evolution::read(input, snapshot, |sql| {
        run_oracle_type_management_query(state, &target.connection_id, &target.database, sql, 10_000)
    })
    .await
}

/// Build one strictly-targeted TYPE-management statement group. This endpoint
/// validates and previews only; the caller must obtain explicit confirmation
/// and execute statements through the normal guarded query path.
pub fn build_oracle_type_management_sql(
    input: db::OracleTypeManagementSqlInput,
) -> Result<db::OracleTypeManagementSqlResult, String> {
    if !matches!(input.database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng) {
        return Err("TYPE management SQL is supported only for Oracle-family databases.".into());
    }
    use db::OracleTypeManagementSqlOperation as Operation;
    use dbx_sql::db_admin_sql::{
        build_drop_object_sql, build_oracle_type_grant_sql, DatabaseObjectType, DropObjectSqlOptions,
        OracleTypeGrantSqlOptions,
    };
    use dbx_sql::object_source_sql::{build_oracle_type_management_source, EditableObjectSourceSqlInput};

    let database_type = input.database_type;
    let owner = input.owner.clone();
    let name = input.name.clone();
    let object_source = move |object_type: db::ObjectSourceKind, source: Option<String>| {
        let source = source.ok_or_else(|| "TYPE source text is required for a save operation.".to_string())?;
        let source_input = EditableObjectSourceSqlInput {
            database_type,
            object_type: object_type.clone(),
            schema: Some(owner.clone()),
            name: name.clone(),
            source,
            identifier_quote: None,
        };
        let (sql, fingerprint) = if object_type == db::ObjectSourceKind::Trigger {
            dbx_sql::object_source_sql::build_oracle_type_management_trigger_source(
                source_input,
                input.trigger_enabled.ok_or("The verified trigger firing state is required")?,
            )?
        } else {
            build_oracle_type_management_source(source_input)?
        };
        Ok(db::OracleTypeManagementSqlResult { statements: vec![sql], source_fingerprint: Some(fingerprint) })
    };
    let statements = match input.operation {
        Operation::SaveSpec => return object_source(db::ObjectSourceKind::Type, input.source),
        Operation::SaveBody => return object_source(db::ObjectSourceKind::TypeBody, input.source),
        Operation::RebuildSource => {
            return object_source(input.object_type.ok_or("Dependency object type is required")?, input.source)
        }
        Operation::CompileSpec => {
            if database_type != DatabaseType::Oracle {
                return Err("Native TYPE specification compilation is only enabled for Oracle".into());
            }
            let validated = object_source(db::ObjectSourceKind::Type, input.source)?;
            let quoted = |value: &str| format!("\"{}\"", value.replace('"', "\"\""));
            return Ok(db::OracleTypeManagementSqlResult {
                statements: vec![format!(
                    "ALTER TYPE {}.{} COMPILE SPECIFICATION;",
                    quoted(&input.owner),
                    quoted(&input.name)
                )],
                source_fingerprint: validated.source_fingerprint,
            });
        }
        Operation::CompileTrigger => {
            let source = input.source.ok_or("The unchanged trigger definition is required")?;
            input.trigger_enabled.ok_or("The verified trigger firing state is required")?;
            let (_, fingerprint) = build_oracle_type_management_source(EditableObjectSourceSqlInput {
                database_type,
                object_type: db::ObjectSourceKind::Trigger,
                schema: Some(input.owner.clone()),
                name: input.name.clone(),
                source,
                identifier_quote: None,
            })?;
            let quoted = |value: &str| format!("\"{}\"", value.replace('"', "\"\""));
            return Ok(db::OracleTypeManagementSqlResult {
                statements: vec![format!("ALTER TRIGGER {}.{} COMPILE;", quoted(&input.owner), quoted(&input.name))],
                source_fingerprint: Some(fingerprint),
            });
        }
        Operation::DropSpec => vec![build_drop_object_sql(DropObjectSqlOptions {
            database_type: Some(input.database_type),
            object_type: DatabaseObjectType::Type,
            schema: Some(input.owner),
            name: input.name,
            signature: None,
            identifier_quote: None,
        })],
        Operation::DropBody => vec![build_drop_object_sql(DropObjectSqlOptions {
            database_type: Some(input.database_type),
            object_type: DatabaseObjectType::TypeBody,
            schema: Some(input.owner),
            name: input.name,
            signature: None,
            identifier_quote: None,
        })],
        Operation::GrantExecute | Operation::GrantPrivilege => {
            vec![build_oracle_type_grant_sql(OracleTypeGrantSqlOptions {
                database_type: input.database_type,
                owner: input.owner,
                type_name: input.name,
                grantee: input.grantee.ok_or_else(|| "TYPE grant grantee is required.".to_string())?,
                grantable: input.grantable,
                privilege: if input.operation == Operation::GrantExecute {
                    "EXECUTE".into()
                } else {
                    input.privilege.ok_or("TYPE privilege is required")?
                },
            })?]
        }
    };
    Ok(db::OracleTypeManagementSqlResult { statements, source_fingerprint: None })
}

async fn get_custom_type_details_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<db::CustomTypeDetails, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let db_config = connection_config(state, connection_id).await;
    let Some(config) = db_config.as_ref() else {
        return Err("connection not found".to_string());
    };
    if !supports_custom_type_details(config) {
        return Err(format!("custom type details are not supported for {:?} connections", config.db_type));
    }
    if let Some(dialect) = oracle_type_details::dialect(config) {
        let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
        let timeout = agent_metadata_timeout(Some(config));
        return match pool {
            PoolKind::Agent(client) => {
                oracle_type_details::read(dialect, schema, name, |sql| {
                    let client = client.clone();
                    async move {
                        let mut client = client.lock().await;
                        client
                            .execute_query_with_timeout(
                                agent_execute_query_params(
                                    &sql,
                                    if database.is_empty() { None } else { Some(database) },
                                    // Dictionaries use an explicit OWNER predicate;
                                    // do not switch the borrowed session's schema.
                                    None,
                                    QueryExecutionOptions { max_rows: Some(10_000), ..Default::default() },
                                ),
                                timeout,
                            )
                            .await
                    }
                })
                .await
            }
            PoolKind::ExternalDriver { config, session, .. } => {
                oracle_type_details::read(dialect, schema, name, |sql| {
                    let session = session.clone();
                    let config = config.clone();
                    async move {
                        session
                            .invoke_with_timeout(
                                "executeQuery",
                                serde_json::json!({
                                    "connection": config.as_ref(), "database": database,
                                    "sql": sql, "maxRows": 10_000, "fetchSize": 1000,
                                }),
                                timeout,
                            )
                            .await
                    }
                })
                .await
            }
            _ => Err("Oracle-family type details require an Agent or JDBC query transport".to_string()),
        };
    }
    {
        let pool_handle = state.pool_handle(&pool_key).await;
        if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            let timeout_duration = agent_metadata_timeout(db_config.as_ref());
            let mut client = client.lock().await;
            return client
                .get_custom_type_details::<db::CustomTypeDetails>(database, schema, name, timeout_duration)
                .await;
        }
    }
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    match &pool {
        PoolKind::Postgres(p) => db::postgres::get_custom_type_details(p, schema, name).await,
        _ => Err("custom type details are not supported for this connection type".to_string()),
    }
}

pub async fn get_object_source_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    object_type: db::ObjectSourceKind,
    signature: Option<&str>,
    relation_name: Option<&str>,
) -> Result<db::ObjectSource, String> {
    get_object_source_core_with_options(
        state,
        connection_id,
        database,
        schema,
        name,
        object_type,
        signature,
        relation_name,
        &Default::default(),
    )
    .await
}

pub async fn get_object_source_core_with_options(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    object_type: db::ObjectSourceKind,
    signature: Option<&str>,
    relation_name: Option<&str>,
    options: &MetadataReadOptions,
) -> Result<db::ObjectSource, String> {
    let config = connection_config(state, connection_id).await;
    let mut source = retry_metadata_connection(state, connection_id, Some(database), || {
        get_object_source_once(
            state,
            connection_id,
            database,
            schema,
            name,
            object_type.clone(),
            signature,
            relation_name,
            options,
        )
    })
    .await?;
    if options.is_exact() {
        oracle_triggers::validate_source_definition(&mut source, schema, name);
    }
    Ok(finalize_object_source(source, config.as_ref()))
}

pub async fn get_event_info_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    _schema: &str,
    name: &str,
) -> Result<db::MysqlEventInfo, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let pool = clone_metadata_pool(state, &pool_key).await.ok_or("Pool not found")?;
    match pool {
        PoolKind::Mysql(pool, _) => db::mysql::get_event_info(&pool, database, name).await,
        PoolKind::ExternalDriver { config, session, .. } => {
            let quote = |value: &str| format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"));
            let sql = format!("SELECT EVENT_SCHEMA, EVENT_NAME, DEFINER, TIME_ZONE, EVENT_TYPE, EXECUTE_AT, INTERVAL_VALUE, INTERVAL_FIELD, STARTS, ENDS, STATUS, ON_COMPLETION, EVENT_COMMENT, EVENT_DEFINITION, CREATED, LAST_ALTERED, LAST_EXECUTED FROM information_schema.EVENTS WHERE EVENT_SCHEMA = {} AND EVENT_NAME = {} LIMIT 1", quote(database), quote(name));
            let result: db::QueryResult = session.invoke_with_timeout("executeQuery", serde_json::json!({ "connection": config.as_ref(), "database": database, "schema": _schema, "sql": sql, "maxRows": 1 }), agent_metadata_timeout(Some(&config))).await?;
            let row = result.rows.first().ok_or_else(|| format!("MySQL event not found: {database}.{name}"))?;
            let text = |column: &str| {
                result.columns.iter().position(|c| c.eq_ignore_ascii_case(column)).and_then(|i| row.get(i)).and_then(
                    |v| {
                        if v.is_null() {
                            None
                        } else {
                            Some(v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))
                        }
                    },
                )
            };
            Ok(db::MysqlEventInfo {
                name: text("EVENT_NAME").unwrap_or_else(|| name.to_string()),
                schema: text("EVENT_SCHEMA").unwrap_or_else(|| database.to_string()),
                definer: text("DEFINER"),
                time_zone: text("TIME_ZONE"),
                event_type: text("EVENT_TYPE"),
                execute_at: text("EXECUTE_AT"),
                interval_value: text("INTERVAL_VALUE"),
                interval_field: text("INTERVAL_FIELD"),
                starts: text("STARTS"),
                ends: text("ENDS"),
                status: text("STATUS"),
                on_completion: text("ON_COMPLETION"),
                comment: text("EVENT_COMMENT"),
                event_body: text("EVENT_DEFINITION"),
                event_definition: text("EVENT_DEFINITION"),
                created_at: text("CREATED"),
                updated_at: text("LAST_ALTERED"),
                last_executed: text("LAST_EXECUTED"),
                source: None,
            })
        }
        _ => Err("MySQL event details are only supported for MySQL connections".into()),
    }
}

fn finalize_object_source(mut source: db::ObjectSource, config: Option<&ConnectionConfig>) -> db::ObjectSource {
    if matches!(source.object_type, db::ObjectSourceKind::Procedure | db::ObjectSourceKind::Function) {
        source.source = normalize_routine_object_source(source.source);
    }
    if matches!(source.object_type, db::ObjectSourceKind::Event) {
        source.editable = Some(false);
    } else if matches!(source.object_type, db::ObjectSourceKind::Type | db::ObjectSourceKind::TypeBody)
        && config.and_then(oracle_type_details::dialect).is_some()
    {
        source.editable = Some(true);
    }
    source
}

async fn managed_object_source<T: serde::de::DeserializeOwned + Send + 'static>(
    pool: &PoolKind,
    database: &str,
    schema: &str,
    name: &str,
    object_type: &db::ObjectSourceKind,
    signature: Option<&str>,
    relation_name: Option<&str>,
    options: &MetadataReadOptions,
    include_source_origin: bool,
    timeout: Option<Duration>,
) -> Result<T, String> {
    match pool {
        PoolKind::Agent(client) => {
            let mut client = client.lock().await;
            client
                .get_object_source_with_options(
                    database,
                    schema,
                    name,
                    object_type,
                    signature,
                    relation_name,
                    options,
                    include_source_origin,
                    timeout,
                )
                .await
        }
        PoolKind::ExternalDriver { config, session, .. } => {
            let mut params = serde_json::json!({
                "connection": config.as_ref(),
                "database": database,
                "schema": schema,
                "name": name,
                "object_type": object_type,
            });
            options.apply_to(&mut params);
            // An empty signature identifies the zero-argument overload; absence means unknown.
            if let Some(signature) = signature {
                params["signature"] = serde_json::Value::String(signature.to_string());
            }
            if include_source_origin {
                params["include_source_origin"] = serde_json::json!(true);
            }
            session.invoke_with_timeout("getObjectSource", params, timeout).await
        }
        _ => Err("Managed object source is not supported for this connection".into()),
    }
}

async fn get_object_source_once(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    name: &str,
    object_type: db::ObjectSourceKind,
    signature: Option<&str>,
    relation_name: Option<&str>,
    options: &MetadataReadOptions,
) -> Result<db::ObjectSource, String> {
    let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
    let db_config = connection_config(state, connection_id).await;
    let source = {
        let pool_handle = state.pool_handle(&pool_key).await;
        if matches!(object_type, db::ObjectSourceKind::Sequence)
            && db_config.as_ref().is_some_and(is_agent_pg_sequence_config)
        {
            if let Some(pool @ (PoolKind::Agent(_) | PoolKind::ExternalDriver { .. })) = pool_handle.as_ref() {
                let timeout = agent_metadata_timeout(db_config.as_ref());
                let schema = agent_pg_sequences::effective_schema(pool, database, schema, timeout).await?;
                let source = agent_pg_sequences::sequence_source(pool, database, &schema, name, timeout)
                    .await?
                    .ok_or_else(|| format!("Sequence not found: {name}"))?;
                return Ok(db::ObjectSource {
                    name: name.to_string(),
                    object_type,
                    schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                    source,
                    editable: None,
                    routine_parameters: None,
                    trigger: None,
                });
            }
        }
        if let Some(PoolKind::ExternalDriver { config, session, .. }) = pool_handle.as_ref() {
            let config = config.clone();
            let session = session.clone();
            if let Some(sql) = gaussdb_m_view_object_source_sql(config.as_ref(), database, schema, name, &object_type) {
                let result: db::QueryResult = session
                    .invoke_with_timeout(
                        "executeQuery",
                        serde_json::json!({
                            "connection": config.as_ref(),
                            "database": database,
                            "schema": schema,
                            "sql": sql,
                            "maxRows": 1,
                        }),
                        agent_metadata_timeout(Some(config.as_ref())),
                    )
                    .await?;
                let source = mysql_external_driver_ddl_from_query_result(result, "Create View", true)?;
                return Ok(db::ObjectSource {
                    name: name.to_string(),
                    object_type,
                    schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
                    source,
                    editable: None,
                    routine_parameters: None,
                    trigger: None,
                });
            }
            let result: db::ObjectSource = managed_object_source(
                pool_handle.as_ref().ok_or("Pool not found")?,
                database,
                schema,
                name,
                &object_type,
                signature,
                None,
                options,
                false,
                agent_metadata_timeout(Some(config.as_ref())),
            )
            .await?;
            return Ok(result);
        }
        if let Some(client) = extract_pool!(pool_handle.as_ref(), SqlServer) {
            let mut client = lock_sqlserver_metadata_client(&client).await?;
            let result =
                db::sqlserver::execute_query(&mut client, &sqlserver_object_source_sql(schema, name, &object_type))
                    .await;
            drop(client);
            if matches!(result.as_ref(), Err(err) if should_discard_pool_after_error(Some(DatabaseType::SqlServer), err))
            {
                state.remove_pool_by_key(&pool_key).await;
            }
            first_string_cell(result?)?
        } else if let Some(client) = extract_pool!(pool_handle.as_ref(), Agent) {
            if options.is_exact()
                && matches!(object_type, db::ObjectSourceKind::Trigger)
                && db_config.as_ref().is_some_and(|config| {
                    config.db_type == DatabaseType::Oracle && !is_default_oracle_agent_config(config)
                })
            {
                let mut reader =
                    oracle_triggers::agent_reader(client, database, schema, agent_metadata_timeout(db_config.as_ref()))
                        .await;
                return reader.source(schema, name).await;
            }
            if uses_oracle_metadata_object_source(db_config.as_ref(), &object_type) {
                oracle_agent_object_source(
                    client,
                    database,
                    schema,
                    name,
                    &object_type,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await?
            } else {
                let result: db::ObjectSource = managed_object_source(
                    pool_handle.as_ref().ok_or("Pool not found")?,
                    database,
                    schema,
                    name,
                    &object_type,
                    signature,
                    relation_name,
                    options,
                    false,
                    agent_metadata_timeout(db_config.as_ref()),
                )
                .await?;
                return Ok(result);
            }
        } else {
            match pool_handle.as_ref().ok_or("Pool not found")? {
                PoolKind::Mysql(pool, MysqlMode::OceanBaseOracle) => {
                    if options.is_exact() && matches!(object_type, db::ObjectSourceKind::Trigger) {
                        return oracle_triggers::pool_reader(pool.clone()).await.source(schema, name).await;
                    }
                    db::ob_oracle::get_object_source(pool, schema, name, &object_type).await?
                }
                PoolKind::Mysql(pool, _) => {
                    mysql_object_source(
                        pool,
                        mysql_table_metadata_catalog(database, schema),
                        name,
                        &object_type,
                        db_config.as_ref().is_some_and(|config| {
                            db::doris::is_native_profile(&config.db_type, config.driver_profile.as_deref())
                        }),
                    )
                    .await?
                }
                PoolKind::Postgres(pool)
                    if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss)
                        && matches!(object_type, db::ObjectSourceKind::Package | db::ObjectSourceKind::PackageBody) =>
                {
                    db::postgres::opengauss_package_source(
                        pool,
                        schema,
                        name,
                        matches!(object_type, db::ObjectSourceKind::PackageBody),
                    )
                    .await?
                }
                PoolKind::Postgres(pool) if db_config.as_ref().is_some_and(is_questdb_config) => {
                    // only view
                    db::questdb::questdb_object_source(pool, name).await?
                }
                PoolKind::Postgres(pool)
                    if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::Redshift)
                        && matches!(object_type, db::ObjectSourceKind::Procedure) =>
                {
                    // Redshift has no pg_proc.prokind / pg_get_functiondef
                    // (PostgreSQL 8.0 catalog); read the full CREATE PROCEDURE
                    // text from prosrc and use pg_proc_info for the routine
                    // kind (issue #13293).
                    db::postgres::execute_query(
                        pool,
                        &db::postgres::redshift_procedure_source_sql(schema, name, signature),
                    )
                    .await
                    .and_then(first_string_cell)?
                }
                PoolKind::Postgres(pool) => {
                    let unwrap_opengauss_record = db_config.as_ref().is_some_and(is_opengauss_family_config);
                    let isolate_view_search_path = postgres_view_source_uses_isolated_search_path(
                        db_config.as_ref().map(|config| &config.db_type),
                    );
                    postgres_object_source(
                        pool,
                        schema,
                        name,
                        &object_type,
                        signature,
                        relation_name,
                        unwrap_opengauss_record,
                        isolate_view_search_path,
                    )
                    .await?
                }
                PoolKind::Sqlite(pool) => sqlite_object_source(pool, schema, name, &object_type).await?,
                #[cfg(feature = "duckdb-sidecar")]
                PoolKind::DuckDbWorker(client) => {
                    let client = client.clone();
                    let database = database.to_string();
                    let schema = schema.to_string();
                    let name = name.to_string();
                    let object_type = object_type.clone();
                    client.get_object_source(database, schema, name, object_type).await?
                }
                PoolKind::Rqlite(client) => {
                    return db::rqlite_driver::object_source(client, name, &object_type).await;
                }
                PoolKind::Turso(client) => {
                    return db::turso_driver::object_source(client, name, &object_type).await;
                }
                PoolKind::ClickHouse(client) if matches!(object_type, db::ObjectSourceKind::View) => {
                    let result = db::clickhouse_driver::execute_query(
                        client,
                        database,
                        &format!("SHOW CREATE TABLE {}", mysql_ident(name)),
                    )
                    .await?;
                    first_string_cell(result)?
                }
                PoolKind::CloudflareD1(client) => {
                    return db::cloudflare_d1_driver::object_source(client, name, &object_type).await;
                }
                _ => return Err("Object source is not supported for this database type".to_string()),
            }
        }
    };

    let editable = if db_config.as_ref().is_some_and(|config| config.db_type == DatabaseType::OpenGauss)
        && matches!(object_type, db::ObjectSourceKind::Package | db::ObjectSourceKind::PackageBody)
    {
        // gs_source returns the original CREATE text. Re-executing CREATE for an
        // existing package is not a safe edit operation unless the user changes
        // it to CREATE OR REPLACE explicitly, so keep the initial implementation read-only.
        Some(false)
    } else if matches!(object_type, db::ObjectSourceKind::Trigger)
        && db_config.as_ref().is_some_and(|config| {
            matches!(
                config.db_type,
                DatabaseType::Postgres
                    | DatabaseType::Redshift
                    | DatabaseType::Gaussdb
                    | DatabaseType::Kwdb
                    | DatabaseType::OpenGauss
                    | DatabaseType::Questdb
                    | DatabaseType::Kingbase
                    | DatabaseType::Highgo
                    | DatabaseType::Uxdb
                    | DatabaseType::Vastbase
            )
        })
    {
        Some(false)
    } else {
        None
    };

    Ok(db::ObjectSource {
        name: name.to_string(),
        object_type,
        schema: if schema.is_empty() { None } else { Some(schema.to_string()) },
        source,
        editable,
        routine_parameters: None,
        trigger: None,
    })
}

fn oracle_owner_filter(schema: &str) -> String {
    let schema = schema.trim();
    if schema.is_empty() {
        "USER".to_string()
    } else {
        sql_string(&schema.to_uppercase())
    }
}

pub fn oracle_list_objects_sql(schema: &str) -> String {
    let type_owner = if schema.is_empty() { "USER".to_string() } else { sql_string(schema) };
    oracle_list_objects_sql_for_owner(&oracle_owner_filter(schema), &type_owner)
}

fn oracle_list_objects_sql_for_owner(owner: &str, type_owner: &str) -> String {
    format!(
        "SELECT o.object_name, CASE o.object_type WHEN 'PACKAGE BODY' THEN 'PACKAGE_BODY' WHEN 'TYPE BODY' THEN 'TYPE_BODY' ELSE o.object_type END AS object_type, o.owner, \
         i.table_owner AS parent_schema, i.table_name AS parent_name, o.status AS object_status, \
         TO_CHAR(o.created, 'YYYY-MM-DD HH24:MI:SS') AS created_at, \
         TO_CHAR(o.last_ddl_time, 'YYYY-MM-DD HH24:MI:SS') AS updated_at \
         FROM all_objects o LEFT JOIN all_indexes i ON o.object_type = 'INDEX' AND i.owner = o.owner AND i.index_name = o.object_name \
         WHERE ((o.owner = {owner} AND o.object_type IN ('TABLE', 'VIEW', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'SEQUENCE', 'PACKAGE', 'PACKAGE BODY', 'INDEX')) \
            OR (o.owner = {type_owner} AND o.object_type IN ('TYPE', 'TYPE BODY'))) \
         ORDER BY CASE o.object_type WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'PROCEDURE' THEN 2 WHEN 'FUNCTION' THEN 3 WHEN 'SEQUENCE' THEN 4 WHEN 'PACKAGE' THEN 5 WHEN 'PACKAGE BODY' THEN 6 ELSE 7 END, o.object_name, o.object_type"
    )
}

/// Maps Oracle's `ALL_OBJECTS.STATUS` to the tri-state validity the object browser
/// renders. Unknown or absent values stay `None` so unsupported dictionaries and
/// non-code objects degrade to no badge instead of a false INVALID marker.
pub(crate) fn oracle_object_validity(status: Option<&str>) -> Option<bool> {
    match status.map(|value| value.trim().to_ascii_uppercase()).as_deref() {
        Some("VALID") => Some(true),
        Some("INVALID") => Some(false),
        _ => None,
    }
}

/// Oracle synonym names whose target is a table or a view, for table-name completion.
///
/// Native Oracle agents answer table-like completion from
/// `completion_assistant_search_v1`, which resolves `ALL_SYNONYMS` and keeps only the
/// entries pointing at a table/view. Generic `jdbc:oracle:` connections answer from the
/// driver's table list instead, and that list is built from `ALL_TAB_COMMENTS` TABLE/VIEW
/// rows, so their completion used to lose synonym names entirely (issue #8663).
///
/// The query mirrors the agent's semantics: only local synonyms (`DB_LINK IS NULL`) whose
/// target still exists in `ALL_OBJECTS` with one of `target_object_types` is returned, the
/// mask is pushed into the statement, and `ROWNUM` bounds the row count for Oracle 11g.
pub fn oracle_completion_synonyms_sql(
    schema: &str,
    mask: &str,
    match_mode: Option<&db::CompletionAssistantMatchMode>,
    case_sensitive: bool,
    limit: usize,
    target_object_types: &[&str],
) -> String {
    let owner = oracle_owner_filter(schema);
    let pattern = sql_string(&oracle_completion_like_pattern(mask, match_mode));
    let target_object_types =
        target_object_types.iter().map(|object_type| sql_string(object_type)).collect::<Vec<_>>().join(", ");
    let name_predicate = if mask.trim().is_empty() {
        String::new()
    } else if case_sensitive {
        format!(" AND s.synonym_name LIKE {pattern} ESCAPE '\\'")
    } else {
        format!(" AND UPPER(s.synonym_name) LIKE UPPER({pattern}) ESCAPE '\\'")
    };
    format!(
        "SELECT owner, name FROM (\
         SELECT s.owner AS owner, s.synonym_name AS name FROM all_synonyms s \
         JOIN all_objects o ON o.owner = s.table_owner AND o.object_name = s.table_name \
         WHERE s.db_link IS NULL AND s.owner = {owner} AND o.object_type IN ({target_object_types}){name_predicate} \
         ORDER BY s.synonym_name) WHERE ROWNUM <= {limit}"
    )
}

/// Builds the `LIKE` pattern used by [`oracle_completion_synonyms_sql`]: the mask's own
/// wildcards are escaped so a user typing `_` or `%` does not widen the search, and the
/// match mode decides between a prefix and a substring lookup.
fn oracle_completion_like_pattern(mask: &str, match_mode: Option<&db::CompletionAssistantMatchMode>) -> String {
    let escaped = mask.trim().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    match match_mode.unwrap_or(&db::CompletionAssistantMatchMode::Prefix) {
        db::CompletionAssistantMatchMode::Prefix => format!("{escaped}%"),
        db::CompletionAssistantMatchMode::Contains => format!("%{escaped}%"),
    }
}

#[allow(clippy::too_many_arguments)]
async fn oracle_agent_list_objects(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    filter: Option<&str>,
    limit: Option<usize>,
    offset: Option<usize>,
    object_types: Option<&[String]>,
    exact_identity: bool,
    timeout_duration: Option<Duration>,
) -> Result<ObjectListOutcome, String> {
    let index_only = object_types.is_some_and(|types| types.len() == 1 && types[0].eq_ignore_ascii_case("INDEX"));
    let mut sql = if exact_identity {
        oracle_list_objects_sql_for_owner(&sql_string(schema), &sql_string(schema))
    } else {
        oracle_list_objects_sql(schema)
    };
    if index_only {
        sql = format!("SELECT object_name, object_type, owner, parent_schema, parent_name, object_status, created_at, updated_at FROM ({sql}) WHERE object_type = 'INDEX'");
        if let Some(filter) = filter.map(str::trim).filter(|value| !value.is_empty()) {
            let pattern = crate::sql::fuzzy_like_pattern_with_escape(&filter.to_lowercase(), |value| {
                value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
            });
            sql.push_str(&format!(" AND LOWER(object_name) LIKE {} ESCAPE '\\'", sql_string(&pattern)));
        }
        sql.push_str(" ORDER BY object_name, owner");
    }
    const PAGE_SIZE: usize = 1_000;
    let mut start = if index_only { offset.unwrap_or(0) } else { 0 };
    let requested = if index_only { limit.unwrap_or(usize::MAX) } else { usize::MAX };
    let mut objects = Vec::new();
    let mut client = client.lock().await;
    while objects.len() < requested {
        let page_size = PAGE_SIZE.min(requested - objects.len());
        let end = start.checked_add(page_size).ok_or("Oracle metadata page overflow")?;
        let page_sql = format!("SELECT object_name, object_type, owner, parent_schema, parent_name, object_status, created_at, updated_at FROM (SELECT dbx_objects.*, ROWNUM dbx_row_number FROM ({sql}) dbx_objects WHERE ROWNUM <= {end}) WHERE dbx_row_number > {start}");
        let params = agent_execute_query_params(
            &page_sql,
            (!database.is_empty()).then_some(database),
            None,
            QueryExecutionOptions { skip_server_output: true, max_rows: Some(page_size), ..Default::default() },
        );
        let result: db::QueryResult = client.execute_query_with_timeout(params, timeout_duration).await?;
        if (result.truncated || result.has_more) && result.rows.is_empty() {
            return Err("Oracle object list was truncated without returning a page".to_string());
        }
        let row_count = result.rows.len();
        objects.extend(result.rows.into_iter().filter_map(|row| {
            let name = row.first()?.as_str()?.to_string();
            let object_type = row.get(1)?.as_str()?.to_string();
            let schema = row.get(2).and_then(|value| value.as_str()).map(str::to_string);
            Some(db::ObjectInfo {
                name,
                object_type,
                schema,
                valid: oracle_object_validity(row.get(5).and_then(|value| value.as_str())),
                signature: None,
                custom_type_kind: None,
                has_members: None,
                comment: None,
                created_at: oracle_timestamp_cell(&row, 6),
                updated_at: oracle_timestamp_cell(&row, 7),
                parent_schema: row.get(3).and_then(|value| value.as_str()).map(str::to_owned),
                parent_name: row.get(4).and_then(|value| value.as_str()).map(str::to_owned),
                trigger: None,
                xugu_type_members_expandable: None,
            })
        }));
        if row_count < page_size {
            break;
        }
        start = end;
    }
    load_oracle_table_comments_for_objects(&mut client, database, schema, &mut objects, timeout_duration).await?;
    Ok(ObjectListOutcome { objects, paging_applied: index_only })
}

async fn oracle_agent_object_source(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    name: &str,
    object_type: &db::ObjectSourceKind,
    timeout_duration: Option<Duration>,
) -> Result<String, String> {
    let sql = oracle_object_source_sql(schema, name, object_type);
    let params = agent_execute_query_params(
        &sql,
        if database.is_empty() { None } else { Some(database) },
        if schema.is_empty() { None } else { Some(schema) },
        QueryExecutionOptions { skip_server_output: true, max_rows: Some(1), ..Default::default() },
    );
    let mut client = client.lock().await;
    let result: db::QueryResult = client.execute_query_with_timeout(params, timeout_duration).await?;
    first_string_cell(result)
}

async fn oracle_agent_table_ddl(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    table: &str,
    portable: bool,
    timeout_duration: Option<Duration>,
) -> Result<String, String> {
    let mut client = client.lock().await;
    let ddl = client.get_table_ddl_with_options::<String>(database, schema, table, portable, timeout_duration).await?;
    match append_oracle_table_comment_ddl(&mut client, database, schema, table, &ddl, timeout_duration).await {
        Ok(ddl) => Ok(ddl),
        Err(error) => {
            log::debug!(
                "[schema][oracle:get_table_ddl:comments-fallback-failed] schema={} table={} error={}",
                schema,
                table,
                error
            );
            Ok(ddl)
        }
    }
}

async fn append_oracle_table_comment_ddl(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    table: &str,
    ddl: &str,
    timeout_duration: Option<Duration>,
) -> Result<String, String> {
    let table_comment =
        oracle_table_comments_for_names(client, database, schema, &[table.to_string()], timeout_duration)
            .await?
            .into_iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(table))
            .map(|(_, comment)| comment);
    let columns =
        client.get_columns::<Vec<db::ColumnInfo>>(database, schema, table, timeout_duration).await.unwrap_or_default();
    Ok(append_oracle_comments_to_ddl(ddl, schema, table, table_comment.as_deref(), &columns))
}

fn append_oracle_comments_to_ddl(
    ddl: &str,
    schema: &str,
    table: &str,
    table_comment: Option<&str>,
    columns: &[db::ColumnInfo],
) -> String {
    append_oracle_style_comments_to_ddl(ddl, "TABLE", schema, table, table_comment, columns)
}

/// `comment_target` is `TABLE`, or `VIEW` for a Dameng view. Oracle comments on both as `TABLE`.
fn append_oracle_style_comments_to_ddl(
    ddl: &str,
    comment_target: &str,
    schema: &str,
    table: &str,
    table_comment: Option<&str>,
    columns: &[db::ColumnInfo],
) -> String {
    let mut result = crate::object_source_sql::ensure_oracle_ddl_terminated(ddl);
    if result.trim().is_empty() {
        return result;
    }
    let existing_ddl_upper = ddl.to_ascii_uppercase();

    let table_ref = if schema.trim().is_empty() {
        oracle_ident(table)
    } else {
        format!("{}.{}", oracle_ident(schema), oracle_ident(table))
    };

    if !existing_ddl_upper.contains(&format!("COMMENT ON {comment_target}")) {
        if let Some(comment) = table_comment.map(str::trim).filter(|comment| !comment.is_empty()) {
            result.push_str(&format!("\nCOMMENT ON {comment_target} {table_ref} IS {};", sql_string(comment)));
        }
    }
    if !existing_ddl_upper.contains("COMMENT ON COLUMN") {
        for column in columns {
            if let Some(comment) = column.comment.as_deref().map(str::trim).filter(|comment| !comment.is_empty()) {
                result.push_str(&format!(
                    "\nCOMMENT ON COLUMN {table_ref}.{} IS {};",
                    oracle_ident(&column.name),
                    sql_string(comment)
                ));
            }
        }
    }
    result
}

/// Render the view and column comments that `CREATE VIEW` cannot carry.
///
/// PostgreSQL-derived engines reject `COMMENT ON TABLE` for a view, so this uses
/// `COMMENT ON VIEW` rather than [`append_oracle_comments_to_ddl`].
fn append_kingbase_view_comments_to_ddl(
    ddl: &str,
    schema: &str,
    view: &str,
    identifier_quote: Option<&str>,
    view_comment: Option<&str>,
    columns: &[db::ColumnInfo],
) -> String {
    let quote = |value: &str| if identifier_quote == Some("`") { mysql_ident(value) } else { oracle_ident(value) };
    let view_ref = if schema.trim().is_empty() { quote(view) } else { format!("{}.{}", quote(schema), quote(view)) };
    let mut result = ddl.to_string();
    if let Some(comment) = view_comment.map(str::trim).filter(|comment| !comment.is_empty()) {
        result.push_str(&format!("\nCOMMENT ON VIEW {view_ref} IS {};", sql_string(comment)));
    }
    for column in columns {
        if let Some(comment) = column.comment.as_deref().map(str::trim).filter(|comment| !comment.is_empty()) {
            result.push_str(&format!(
                "\nCOMMENT ON COLUMN {view_ref}.{} IS {};",
                quote(&column.name),
                sql_string(comment)
            ));
        }
    }
    result
}

/// Failures are logged and the view definition is returned without comments.
async fn enrich_kingbase_view_ddl_with_comments(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    view: &str,
    ddl: &str,
    identifier_quote: Option<&str>,
    client_session_id: Option<&str>,
) -> String {
    let view_comment =
        get_table_comment_core_for_session(state, connection_id, database, schema, view, client_session_id)
            .await
            .unwrap_or_else(|error| {
                log::debug!(
                    "[schema][kingbase:view-ddl:view-comment-failed] connection_id={connection_id} schema={schema} view={view} error={error}"
                );
                None
            });
    let columns = get_columns_core_for_session(state, connection_id, database, schema, view, client_session_id)
        .await
        .unwrap_or_else(|error| {
            log::debug!(
                "[schema][kingbase:view-ddl:column-comments-failed] connection_id={connection_id} schema={schema} view={view} error={error}"
            );
            Vec::new()
        });
    append_kingbase_view_comments_to_ddl(ddl, schema, view, identifier_quote, view_comment.as_deref(), &columns)
}

fn should_append_oracle_style_comment_ddl(config: Option<&ConnectionConfig>) -> bool {
    config.is_some_and(|config| {
        matches!(config.db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng)
            || is_oracle_external_driver_config(config)
    })
}

fn oracle_style_comment_target(database_type: Option<DatabaseType>, ddl: &str) -> &'static str {
    if database_type == Some(DatabaseType::Dameng) && crate::object_source_sql::oracle_style_ddl_creates_view(ddl) {
        "VIEW"
    } else {
        "TABLE"
    }
}

/// Enrich display DDL with dictionary comments for Oracle-family engines.
/// Failures are logged and the original DDL is returned unchanged.
async fn enrich_ddl_with_oracle_style_comments(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    ddl: &str,
    database_type: Option<DatabaseType>,
    client_session_id: Option<&str>,
    existing_pool_key: Option<&str>,
) -> String {
    if ddl.trim().is_empty() {
        return String::new();
    }
    let comment_target = oracle_style_comment_target(database_type, ddl);
    let existing_ddl_upper = ddl.to_ascii_uppercase();
    let needs_column_comments = !existing_ddl_upper.contains("COMMENT ON COLUMN");
    let needs_table_comment = !existing_ddl_upper.contains(&format!("COMMENT ON {comment_target}"));
    if !needs_column_comments && !needs_table_comment {
        return crate::object_source_sql::ensure_oracle_ddl_terminated(ddl);
    }

    let columns = if !needs_column_comments {
        Vec::new()
    } else if let Some(pool_key) = existing_pool_key {
        match get_columns_core_for_existing_pool(state, connection_id, database, schema, table, pool_key).await {
            Ok(columns) => columns,
            Err(error) => {
                log::debug!(
                    "[schema][oracle:display-ddl:columns-for-comments-failed] connection_id={} schema={} table={} error={}",
                    connection_id,
                    schema,
                    table,
                    error
                );
                Vec::new()
            }
        }
    } else {
        match get_columns_core_for_session(state, connection_id, database, schema, table, client_session_id).await {
            Ok(columns) => columns,
            Err(error) => {
                log::debug!(
                    "[schema][oracle:display-ddl:columns-for-comments-failed] connection_id={} schema={} table={} error={}",
                    connection_id,
                    schema,
                    table,
                    error
                );
                Vec::new()
            }
        }
    };

    let table_comment = if !needs_table_comment {
        None
    } else if let Some(pool_key) = existing_pool_key {
        match get_table_comment_core_with_pool_key(state, connection_id, database, schema, table, pool_key).await {
            Ok(comment) => comment,
            Err(error) => {
                log::debug!(
                    "[schema][oracle:display-ddl:table-comment-failed] connection_id={} schema={} table={} error={}",
                    connection_id,
                    schema,
                    table,
                    error
                );
                None
            }
        }
    } else {
        match get_table_comment_core_for_session(state, connection_id, database, schema, table, client_session_id).await
        {
            Ok(comment) => comment,
            Err(error) => {
                log::debug!(
                    "[schema][oracle:display-ddl:table-comment-failed] connection_id={} schema={} table={} error={}",
                    connection_id,
                    schema,
                    table,
                    error
                );
                None
            }
        }
    };

    append_oracle_style_comments_to_ddl(ddl, comment_target, schema, table, table_comment.as_deref(), &columns)
}

async fn external_driver_oracle_table_comment(
    session: std::sync::Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Option<String>, String> {
    let result: db::QueryResult = session
        .invoke_with_timeout(
            "executeQuery",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "sql": oracle_table_comment_sql(schema, table),
                "maxRows": 1
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await?;
    single_table_comment_from_query_result(result)
}

async fn db2_agent_table_ddl(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: &str,
    table: &str,
    timeout_duration: Option<Duration>,
) -> Result<String, String> {
    let mut client = client.lock().await;
    let ddl = client.get_table_ddl::<String>(database, schema, table, timeout_duration).await?;
    match append_db2_comments_to_ddl(&mut client, database, schema, table, &ddl, timeout_duration).await {
        Ok(ddl) => Ok(ddl),
        Err(error) => {
            log::debug!(
                "[schema][db2:get_table_ddl:comments-fallback-failed] schema={} table={} error={}",
                schema,
                table,
                error
            );
            Ok(ddl)
        }
    }
}

async fn append_db2_comments_to_ddl(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    table: &str,
    ddl: &str,
    timeout_duration: Option<Duration>,
) -> Result<String, String> {
    let table_comment = db2_table_comment(client, database, schema, table, timeout_duration).await;
    let column_comments = db2_column_comments(client, database, schema, table, timeout_duration).await;
    let mut columns =
        client.get_columns::<Vec<db::ColumnInfo>>(database, schema, table, timeout_duration).await.unwrap_or_default();
    if !column_comments.is_empty() {
        for column in &mut columns {
            if column.comment.as_deref().is_none_or(|c| c.trim().is_empty() || c.trim().eq_ignore_ascii_case("null")) {
                if let Some(remark) = column_comments.get(&column.name.to_uppercase()) {
                    column.comment = Some(remark.clone());
                }
            }
        }
    }
    Ok(append_oracle_comments_to_ddl(ddl, schema, table, table_comment.as_deref(), &columns))
}

async fn db2_table_comment(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout_duration: Option<Duration>,
) -> Option<String> {
    // 优先使用原始值查询，支持 quoted/mixed-case 对象；如果查不到再 fallback 到大写
    for (schema_name, table_name) in
        [(schema.trim(), table.trim()), (&schema.trim().to_uppercase(), &table.trim().to_uppercase())]
    {
        let schema_filter = if schema_name.is_empty() { "CURRENT SCHEMA".to_string() } else { sql_string(schema_name) };
        let sql = format!(
            "SELECT REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = {} AND TABNAME = {} AND REMARKS IS NOT NULL",
            schema_filter,
            sql_string(table_name),
        );
        if let Ok(result) = client
            .execute_query_with_timeout::<db::QueryResult>(
                agent_execute_query_params(
                    &sql,
                    if database.is_empty() { None } else { Some(database) },
                    if schema.is_empty() { None } else { Some(schema) },
                    QueryExecutionOptions { max_rows: Some(1), ..Default::default() },
                ),
                timeout_duration,
            )
            .await
        {
            if let Some(comment) =
                result.rows.first().and_then(|row| row.first()).and_then(|v| v.as_str()).map(|s| s.to_string())
            {
                return Some(comment);
            }
        }
    }
    None
}

async fn db2_column_comments(
    client: &mut db::agent_driver::AgentDriverClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout_duration: Option<Duration>,
) -> HashMap<String, String> {
    // 优先使用原始值查询，支持 quoted/mixed-case 对象；如果查不到再 fallback 到大写
    let mut comments = HashMap::new();
    for (schema_name, table_name) in
        [(schema.trim(), table.trim()), (&schema.trim().to_uppercase(), &table.trim().to_uppercase())]
    {
        let schema_filter = if schema_name.is_empty() { "CURRENT SCHEMA".to_string() } else { sql_string(schema_name) };
        let sql = format!(
            "SELECT COLNAME, REMARKS FROM SYSCAT.COLUMNS WHERE TABSCHEMA = {} AND TABNAME = {} AND REMARKS IS NOT NULL",
            schema_filter,
            sql_string(table_name),
        );
        let result = match client
            .execute_query_with_timeout::<db::QueryResult>(
                agent_execute_query_params(
                    &sql,
                    if database.is_empty() { None } else { Some(database) },
                    if schema.is_empty() { None } else { Some(schema) },
                    QueryExecutionOptions { ..Default::default() },
                ),
                timeout_duration,
            )
            .await
        {
            Ok(result) => result,
            Err(_) => continue,
        };
        for row in &result.rows {
            let col_name = row.first().and_then(|v| v.as_str()).unwrap_or("").trim();
            let remark = row.get(1).and_then(|v| v.as_str()).unwrap_or("").trim();
            if !col_name.is_empty() && !remark.is_empty() {
                comments.entry(col_name.to_uppercase()).or_insert_with(|| remark.to_string());
            }
        }
        if !comments.is_empty() {
            break;
        }
    }
    comments
}

fn postgres_view_source_uses_isolated_search_path(database_type: Option<&DatabaseType>) -> bool {
    database_type == Some(&DatabaseType::Postgres)
}

/// Catalog features the routine/sequence object-source queries branch on.
/// Probing the catalog (rather than gating on error messages or versions)
/// keeps the object-source queries correct regardless of the locale the
/// server reports errors in (#11161 — the old error-message gate missed
/// localized servers).
#[derive(Clone, Copy)]
struct PostgresCatalogCaps {
    /// `pg_proc.prokind` exists from PostgreSQL 11 onwards; legacy servers
    /// filter routines with `proisagg`/`proiswindow` instead (#11161).
    has_proc_prokind: bool,
    /// The `pg_sequence` catalog view (and `pg_sequence_last_value`) are also
    /// PostgreSQL 10 additions; the pre-10 sequence DDL must not join them.
    has_pg_sequence: bool,
}

impl Default for PostgresCatalogCaps {
    fn default() -> Self {
        Self { has_proc_prokind: true, has_pg_sequence: true }
    }
}

/// Catalog-feature probe for object-source queries.
///
/// `to_regclass` is PostgreSQL 9.4+, so it errors on legacy forks such as
/// Redshift (8.0.2) and the failed probe would leave the modern capabilities
/// (including `pg_proc.prokind`, PostgreSQL 11+) enabled. Probe `pg_sequence`
/// through the PostgreSQL 8.0 catalogs instead so those servers actually take
/// the legacy paths (issue #13293).
const POSTGRES_OBJECT_SOURCE_CATALOG_CAPS_SQL: &str = "SELECT EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_attribute \
       WHERE attrelid = 'pg_catalog.pg_proc'::regclass \
         AND attname = 'prokind' \
         AND NOT attisdropped \
     ), \
     EXISTS ( \
       SELECT 1 \
       FROM pg_catalog.pg_class c \
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
       WHERE n.nspname = 'pg_catalog' \
         AND c.relname = 'pg_sequence' \
     )";

/// Probe the catalog features once per object-source fetch. A failed probe
/// (permissions, proxies) stays on the modern queries and lets the existing
/// error-triggered fallbacks handle legacy servers.
async fn postgres_object_source_catalog_caps(pool: &deadpool_postgres::Pool) -> PostgresCatalogCaps {
    match db::postgres::execute_query(pool, POSTGRES_OBJECT_SOURCE_CATALOG_CAPS_SQL).await {
        Ok(result) => {
            let values = result.rows.first().cloned().unwrap_or_default();
            PostgresCatalogCaps {
                has_proc_prokind: values.first().and_then(|value| value.as_bool()).unwrap_or(true),
                has_pg_sequence: values.get(1).and_then(|value| value.as_bool()).unwrap_or(true),
            }
        }
        Err(_) => PostgresCatalogCaps::default(),
    }
}

fn postgres_view_source_fallback_sqls(
    schema: &str,
    name: &str,
    object_type: &db::ObjectSourceKind,
    signature: Option<&str>,
    isolate_view_search_path: bool,
    caps: PostgresCatalogCaps,
    primary_err: &str,
) -> Vec<(&'static str, String)> {
    let mut fallbacks = Vec::new();
    if postgres_missing_relispopulated_error(primary_err) {
        fallbacks.push((
            "relispopulated",
            postgres_object_source_sql_inner(
                schema,
                name,
                object_type,
                signature,
                false,
                false,
                isolate_view_search_path,
                caps,
            ),
        ));
        if isolate_view_search_path {
            fallbacks.push((
                "relispopulated without search_path isolation",
                postgres_object_source_sql_inner(schema, name, object_type, signature, false, false, false, caps),
            ));
        }
    } else if isolate_view_search_path {
        // Distributed/compatible forks (such as Postgres-XL) may reject the CTE
        // `set_config('search_path', '', true)` guard or treat `''` as NULL.
        fallbacks.push((
            "without search_path isolation",
            postgres_object_source_sql_inner(schema, name, object_type, signature, true, false, false, caps),
        ));
    }
    if matches!(object_type, db::ObjectSourceKind::View) {
        if isolate_view_search_path {
            fallbacks.push(("pg_views", postgres_view_source_fallback_sql_inner(schema, name, true)));
            fallbacks.push((
                "pg_views without search_path isolation",
                postgres_view_source_fallback_sql_inner(schema, name, false),
            ));
        } else {
            fallbacks.push(("pg_views", postgres_view_source_fallback_sql_inner(schema, name, false)));
        }
    }
    fallbacks
}

fn postgres_legacy_signature_fallback_trigger(err: &str) -> bool {
    err == "Object source not found" || err.to_ascii_lowercase().contains("pg_get_function_identity_arguments")
}

async fn postgres_object_source(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    name: &str,
    object_type: &db::ObjectSourceKind,
    signature: Option<&str>,
    relation_name: Option<&str>,
    unwrap_opengauss_record: bool,
    isolate_view_search_path: bool,
) -> Result<String, String> {
    let caps = if matches!(
        object_type,
        db::ObjectSourceKind::Procedure | db::ObjectSourceKind::Function | db::ObjectSourceKind::Sequence
    ) {
        postgres_object_source_catalog_caps(pool).await
    } else {
        PostgresCatalogCaps::default()
    };
    let sql = if matches!(object_type, db::ObjectSourceKind::Trigger) {
        postgres_trigger_object_source_sql(schema, name, relation_name)
    } else if unwrap_opengauss_record {
        opengauss_object_source_sql(schema, name, object_type, signature, caps)
    } else if isolate_view_search_path {
        postgres_object_source_sql_inner(schema, name, object_type, signature, true, false, true, caps)
    } else {
        postgres_object_source_sql_inner(schema, name, object_type, signature, true, false, false, caps)
    };
    match db::postgres::execute_query(pool, &sql).await.and_then(first_string_cell) {
        Ok(source) => Ok(source),
        Err(primary_err)
            if matches!(object_type, db::ObjectSourceKind::View | db::ObjectSourceKind::MaterializedView) =>
        {
            let mut errors = vec![primary_err];
            for (label, fallback_sql) in postgres_view_source_fallback_sqls(
                schema,
                name,
                object_type,
                signature,
                isolate_view_search_path,
                caps,
                &errors[0],
            ) {
                match db::postgres::execute_query(pool, &fallback_sql).await.and_then(first_string_cell) {
                    Ok(source) => return Ok(source),
                    Err(fallback_err) => {
                        let retry_without_relispopulated = label == "without search_path isolation"
                            && postgres_missing_relispopulated_error(&fallback_err);
                        errors.push(format!("{label} fallback failed: {fallback_err}"));
                        if retry_without_relispopulated {
                            let compat_sql = postgres_object_source_sql_inner(
                                schema,
                                name,
                                object_type,
                                signature,
                                false,
                                false,
                                false,
                                caps,
                            );
                            match db::postgres::execute_query(pool, &compat_sql).await.and_then(first_string_cell) {
                                Ok(source) => return Ok(source),
                                Err(compat_err) => {
                                    errors.push(format!("relispopulated fallback failed: {compat_err}"));
                                }
                            }
                        }
                    }
                }
            }
            Err(errors.join("; "))
        }
        Err(primary_err)
            if unwrap_opengauss_record
                && matches!(object_type, db::ObjectSourceKind::Sequence)
                && opengauss_sequence_cache_metadata_error(&primary_err) =>
        {
            let fallback_sql = opengauss_sequence_object_source_sql(schema, name, false);
            db::postgres::execute_query(pool, &fallback_sql)
                .await
                .and_then(first_string_cell)
                .map_err(|fallback_err| format!("{primary_err}; sequence cache fallback failed: {fallback_err}"))
        }
        Err(primary_err)
            if unwrap_opengauss_record
                && matches!(object_type, db::ObjectSourceKind::Procedure | db::ObjectSourceKind::Function) =>
        {
            let mut errors = vec![primary_err];
            for (label, fallback_sql) in
                opengauss_routine_source_fallback_sqls(schema, name, object_type, signature, &errors[0])
            {
                match db::postgres::execute_query(pool, &fallback_sql).await.and_then(first_string_cell) {
                    Ok(source) => return Ok(source),
                    Err(fallback_err) => errors.push(format!("{label} fallback failed: {fallback_err}")),
                }
            }
            Err(errors.join("; "))
        }
        Err(primary_err)
            if postgres_missing_prokind_error(&primary_err)
                && matches!(object_type, db::ObjectSourceKind::Function | db::ObjectSourceKind::Procedure) =>
        {
            let fallback_sql = postgres_function_object_source_sql_without_prokind(schema, name, signature, false);
            match db::postgres::execute_query(pool, &fallback_sql).await.and_then(first_string_cell) {
                Ok(source) => Ok(source),
                Err(fallback_err)
                    if signature.is_some() && postgres_legacy_signature_fallback_trigger(&fallback_err) =>
                {
                    let legacy_sql = postgres_function_object_source_sql_with_legacy_signature(
                        schema,
                        name,
                        object_type,
                        signature,
                        false,
                    );
                    db::postgres::execute_query(pool, &legacy_sql).await.and_then(first_string_cell).map_err(
                        |legacy_err| {
                            format!(
                                "{primary_err}; prokind fallback failed: {fallback_err}; legacy signature fallback failed: {legacy_err}"
                            )
                        },
                    )
                }
                Err(fallback_err) => Err(format!("{primary_err}; prokind fallback failed: {fallback_err}")),
            }
        }
        Err(primary_err)
            if !unwrap_opengauss_record
                && postgres_legacy_signature_fallback_trigger(&primary_err)
                && signature.is_some()
                && matches!(object_type, db::ObjectSourceKind::Procedure | db::ObjectSourceKind::Function) =>
        {
            let fallback_sql = postgres_function_object_source_sql_with_legacy_signature(
                schema,
                name,
                object_type,
                signature,
                caps.has_proc_prokind,
            );
            db::postgres::execute_query(pool, &fallback_sql)
                .await
                .and_then(first_string_cell)
                .map_err(|fallback_err| format!("{primary_err}; legacy signature fallback failed: {fallback_err}"))
        }
        Err(err) => Err(err),
    }
}

fn postgres_missing_prokind_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    let mentions_prokind =
        lower.contains("p.prokind") || lower.contains("\"p\".\"prokind\"") || lower.contains("\"prokind\"");
    if !mentions_prokind {
        return false;
    }

    // PostgreSQL localizes the undefined-column message in 20+ server message
    // languages (English "column p.prokind does not exist", Chinese
    // "字段 p.prokind 不存在", Indonesian "kolom p.prokind belum ada", …), so a
    // per-language dictionary can never be complete. Two signals are language
    // independent: the SQLSTATE class, and dbx's own driver position marker —
    // the native postgres driver appends `DBX_SQL_ERROR_POSITION:` to every
    // positioned server error, and an error naming `p.prokind` from this
    // generated query is always the missing-column case (#11161). The exact
    // phrases below just cover the common locales without the marker.
    lower.contains("sqlstate 42703")
        || lower.contains("dbx_sql_error_position")
        || (lower.contains("does not exist") && lower.contains("column"))
        || (err.contains("不存在") && (err.contains("字段") || err.contains("列 p.prokind") || err.contains("欄位")))
        || lower.contains("belum ada")
        || lower.contains("no existe la columna")
        || lower.contains("non esiste")
        || lower.contains("não existe")
        || lower.contains("n'existe pas")
        || lower.contains("existiert nicht")
        || lower.contains("は存在しません")
        || lower.contains("존재하지 않")
        || lower.contains("не существует")
}

fn opengauss_sequence_cache_metadata_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("pg_sequence_last_value") || lower.contains("cache_value")
}

fn postgres_missing_relispopulated_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("does not exist")
        && (lower.contains("column c.relispopulated")
            || lower.contains("column \"c\".\"relispopulated\"")
            || lower.contains("column \"relispopulated\""))
}

#[cfg(test)]
mod object_source_tests {
    use super::*;
    use crate::types::ObjectSourceKind;

    fn opengauss_functiondef_record_hex(headerlines: u32, definition: &[u8]) -> String {
        let mut bytes = Vec::with_capacity(24 + definition.len());
        bytes.extend_from_slice(&2_u32.to_be_bytes());
        bytes.extend_from_slice(&23_u32.to_be_bytes());
        bytes.extend_from_slice(&4_u32.to_be_bytes());
        bytes.extend_from_slice(&headerlines.to_be_bytes());
        bytes.extend_from_slice(&25_u32.to_be_bytes());
        bytes.extend_from_slice(&u32::try_from(definition.len()).unwrap().to_be_bytes());
        bytes.extend_from_slice(definition);
        format!("0x{}", crate::db::hex_encode(&bytes))
    }

    #[tokio::test]
    async fn reads_sqlite_object_source_from_dotted_attached_schema() {
        let pool = db::sqlite::connect_path(":memory:").await.expect("connect primary database");
        db::sqlite::attach_database(&pool, "analytics.db", ":memory:").expect("attach database");
        db::sqlite::execute_query(&pool, "CREATE VIEW \"analytics.db\".active_users AS SELECT 1 AS id")
            .await
            .expect("create attached view");

        let source = sqlite_object_source(&pool, "analytics.db", "active_users", &ObjectSourceKind::View)
            .await
            .expect("read attached view source");

        assert!(source.contains("CREATE VIEW active_users"));
    }

    #[test]
    fn builds_sqlserver_object_source_sql_from_object_id_identity() {
        // 同名前缀对象：请求名原样进入 QUOTENAME 限定名，由 OBJECT_ID 解析为单一
        // object_id，杜绝 F_GetEnumName / F_GetEnumName1 / F_GetEnumName10 这类
        // 名称互为前缀的对象被文本谓词误匹配。
        for name in ["F_GetEnumName", "F_GetEnumName1", "F_GetEnumName10"] {
            assert_eq!(
                sqlserver_object_source_sql("dbo", name, &ObjectSourceKind::Function),
                format!(
                    "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id \
                     WHERE o.object_id = OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'{name}')) \
                     AND o.type IN ('FN','IF','TF','FS','FT')"
                )
            );
        }
    }

    #[test]
    fn builds_sqlserver_object_source_sql_for_schema_scoped_routines() {
        assert_eq!(
            sqlserver_object_source_sql("dbo", "refresh_cache", &ObjectSourceKind::Procedure),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.object_id = OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'refresh_cache')) AND o.type IN ('P')"
        );
    }

    #[test]
    fn sqlserver_object_source_sql_keeps_object_type_filter_per_kind() {
        assert_eq!(
            sqlserver_object_source_sql("dbo", "active_users", &ObjectSourceKind::View),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.object_id = OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'active_users')) AND o.type IN ('V')"
        );
        assert_eq!(
            sqlserver_object_source_sql("dbo", "trg_audit", &ObjectSourceKind::Trigger),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.object_id = OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(N'trg_audit')) AND o.type IN ('TR')"
        );
    }

    #[test]
    fn sqlserver_object_source_sql_scopes_identity_by_schema() {
        // 相同对象名、不同 schema 必须解析到不同 identity（schema 进入限定名）。
        assert_eq!(
            sqlserver_object_source_sql("other_schema", "F_GetEnumName1", &ObjectSourceKind::Function),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.object_id = OBJECT_ID(QUOTENAME(N'other_schema') + N'.' + QUOTENAME(N'F_GetEnumName1')) AND o.type IN ('FN','IF','TF','FS','FT')"
        );
    }

    #[test]
    fn sqlserver_object_source_sql_keeps_historical_empty_schema_semantics() {
        // 空 schema 不落入 OBJECT_ID 的单参数形式（那会按用户默认 schema 解析）：
        // 保持 schema+name 文本等值，空字符串 schema 不可能存在于 sys.schemas，
        // 因此结果恒为“未找到”，与历史行为一致，不引入默认 schema 解析。
        assert_eq!(
            sqlserver_object_source_sql("", "refresh_cache", &ObjectSourceKind::Procedure),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = '' AND o.name = 'refresh_cache' AND o.type IN ('P')"
        );
    }

    #[test]
    fn sqlserver_object_source_sql_escapes_object_identity_literals() {
        // 单引号在 SQL literal 中双写；] 等 identifier 特殊字符交由 QUOTENAME 处理。
        assert_eq!(
            sqlserver_object_source_sql("schema'with-quote", "function]name", &ObjectSourceKind::Function),
            "SELECT m.definition FROM sys.sql_modules m JOIN sys.objects o ON o.object_id = m.object_id WHERE o.object_id = OBJECT_ID(QUOTENAME(N'schema''with-quote') + N'.' + QUOTENAME(N'function]name')) AND o.type IN ('FN','IF','TF','FS','FT')"
        );
    }

    #[test]
    fn builds_postgres_object_source_sql_for_views_and_functions() {
        let view_sql = postgres_object_source_sql("public", "active_users", &ObjectSourceKind::View, None);

        assert!(view_sql
            .starts_with("WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied)"));
        assert!(view_sql.contains("pg_catalog.pg_get_viewdef(c.oid, 0)"));
        assert!(view_sql.contains("CROSS JOIN dbx_search_path path_guard"));
        assert!(view_sql.contains("path_guard.applied IS NOT NULL"));
        assert!(view_sql.contains("CREATE MATERIALIZED VIEW"));
        assert!(view_sql.contains("CREATE OR REPLACE VIEW"));
        assert!(view_sql.contains("CASE WHEN c.relispopulated THEN ' WITH DATA' ELSE ' WITH NO DATA' END"));
        assert!(view_sql.contains("n.nspname = 'public'"));
        assert!(view_sql.contains("c.relname = 'active_users'"));

        assert_eq!(
            postgres_object_source_sql("public", "recalc_score", &ObjectSourceKind::Function, None),
            "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND p.prokind = 'f' ORDER BY p.oid LIMIT 1"
        );

        assert_eq!(
            postgres_object_source_sql("public", "recalc_score", &ObjectSourceKind::Function, Some("integer, integer")),
            "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND p.prokind = 'f' AND pg_get_function_identity_arguments(p.oid) = 'integer, integer' ORDER BY p.oid LIMIT 1"
        );

        assert_eq!(
            postgres_function_object_source_sql_with_legacy_signature(
                "public",
                "recalc_score",
                &ObjectSourceKind::Procedure,
                Some("i_id numeric DEFAULT 0, OUT o_code integer"),
                true,
            ),
            "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND p.prokind = 'p' AND pg_get_function_arguments(p.oid) = 'i_id numeric DEFAULT 0, OUT o_code integer' ORDER BY p.oid LIMIT 1"
        );

        let opengauss_view_sql = opengauss_object_source_sql(
            "public",
            "active_users",
            &ObjectSourceKind::View,
            None,
            PostgresCatalogCaps::default(),
        );
        assert!(!opengauss_view_sql.contains("set_config('search_path'"));

        let compatible_view_sql = postgres_object_source_sql_inner(
            "public",
            "active_users",
            &ObjectSourceKind::View,
            None,
            true,
            false,
            false,
            PostgresCatalogCaps::default(),
        );
        assert!(!compatible_view_sql.contains("set_config('search_path'"));
    }

    #[test]
    fn isolates_view_search_path_only_for_native_postgres() {
        assert!(postgres_view_source_uses_isolated_search_path(Some(&DatabaseType::Postgres)));
        assert!(!postgres_view_source_uses_isolated_search_path(Some(&DatabaseType::Redshift)));
        assert!(!postgres_view_source_uses_isolated_search_path(Some(&DatabaseType::OpenGauss)));
        assert!(!postgres_view_source_uses_isolated_search_path(Some(&DatabaseType::Kingbase)));
        assert!(!postgres_view_source_uses_isolated_search_path(None));
    }

    #[test]
    fn builds_postgres_object_source_sql_for_table_trigger() {
        let sql = postgres_trigger_object_source_sql("audit", "trg_orders_update", Some("orders"));

        assert!(sql.contains("pg_get_triggerdef(t.oid, true)"));
        assert!(sql.contains("n.nspname = 'audit'"));
        assert!(sql.contains("c.relname = 'orders'"));
        assert!(sql.contains("t.tgname = 'trg_orders_update'"));
        assert!(sql.contains("NOT t.tgisinternal"));
    }

    #[test]
    fn builds_postgres_object_source_sql_without_relispopulated_for_legacy_catalogs() {
        let sql = postgres_object_source_sql_inner(
            "public",
            "active_users",
            &ObjectSourceKind::MaterializedView,
            None,
            false,
            false,
            true,
            PostgresCatalogCaps::default(),
        );

        assert!(sql.contains("CREATE MATERIALIZED VIEW"));
        assert!(sql.contains("pg_catalog.pg_get_viewdef(c.oid, 0)"));
        assert!(sql.contains("pg_catalog.set_config('search_path', '', true)"));
        assert!(sql.contains("path_guard.applied IS NOT NULL"));
        assert!(!sql.contains("relispopulated"));
    }

    #[test]
    fn postgres_routine_source_matches_server_prokind_capability() {
        let modern = postgres_object_source_sql_inner(
            "public",
            "recalc_score",
            &ObjectSourceKind::Function,
            None,
            true,
            false,
            true,
            PostgresCatalogCaps::default(),
        );
        assert!(modern.contains("p.prokind = 'f'"));
        assert!(!modern.contains("proisagg"));

        // PostgreSQL 10 and older have no pg_proc.prokind (#11161): the query
        // must filter with the legacy columns instead, otherwise the server
        // rejects it with "column p.prokind does not exist" before it runs.
        let legacy = postgres_object_source_sql_inner(
            "public",
            "recalc_score",
            &ObjectSourceKind::Function,
            None,
            true,
            false,
            true,
            PostgresCatalogCaps { has_proc_prokind: false, has_pg_sequence: true },
        );
        assert!(legacy.contains("NOT p.proisagg AND NOT p.proiswindow"));
        assert!(!legacy.contains("prokind"));

        let legacy_procedure = postgres_object_source_sql_inner(
            "public",
            "refresh_cache",
            &ObjectSourceKind::Procedure,
            Some("integer"),
            true,
            false,
            true,
            PostgresCatalogCaps { has_proc_prokind: false, has_pg_sequence: true },
        );
        assert!(legacy_procedure.contains("NOT p.proisagg AND NOT p.proiswindow"));
        assert!(legacy_procedure.contains("pg_get_function_identity_arguments(p.oid) = 'integer'"));
        assert!(!legacy_procedure.contains("prokind"));
    }

    #[test]
    fn postgres_sequence_source_skips_pg_sequence_catalog_on_legacy_servers() {
        let modern = postgres_object_source_sql_inner(
            "public",
            "order_id_seq",
            &ObjectSourceKind::Sequence,
            None,
            true,
            false,
            true,
            PostgresCatalogCaps::default(),
        );
        assert!(modern.contains("JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid"));
        assert!(modern.contains("'    as ' || pg_catalog.format_type(s.seqtypid, NULL)"));

        // PostgreSQL 9.0–9.6 have neither pg_sequence nor CREATE SEQUENCE ... AS
        // (#11161), and PostgreSQL 9.0 also predates concat_ws() (#16819).
        let legacy = postgres_object_source_sql_inner(
            "public",
            "order_id_seq",
            &ObjectSourceKind::Sequence,
            None,
            true,
            false,
            true,
            PostgresCatalogCaps { has_proc_prokind: false, has_pg_sequence: false },
        );
        assert!(!legacy.contains("pg_sequence"));
        assert!(!legacy.contains("seqtypid"));
        assert!(!legacy.contains("concat_ws("), "PostgreSQL 9.0 has no concat_ws(): {legacy}");
        assert!(!legacy.contains("concat("), "PostgreSQL 9.0 has no concat(): {legacy}");
        assert!(legacy.contains("'create sequence ' || quote_ident(c.relname) || ';'"));
        assert!(legacy.contains("pg_get_userbyid(c.relowner)"));
        assert!(legacy.contains("owned by ' || quote_ident(owned.relname)"));
        assert!(legacy.contains("ELSE '' END"), "{legacy}");
    }

    #[test]
    fn object_source_capability_probe_avoids_post_pg8_catalog_helpers() {
        // Redshift is based on PostgreSQL 8.0.2: to_regclass (9.4+) errors,
        // and the failed probe would keep the modern prokind / pg_sequence
        // queries enabled (#13293).
        let sql = super::POSTGRES_OBJECT_SOURCE_CATALOG_CAPS_SQL;
        assert!(sql.contains("attname = 'prokind'"));
        assert!(sql.contains("FROM pg_catalog.pg_class c"));
        assert!(sql.contains("JOIN pg_catalog.pg_namespace n"));
        assert!(sql.contains("c.relname = 'pg_sequence'"));
        assert!(!sql.contains("to_regclass"));
    }

    #[test]
    fn missing_prokind_gate_matches_localized_undefined_column_errors() {
        // The exact strings from #11161: PostgreSQL reports undefined-column
        // errors in the server's language, so the gate cannot rely on the
        // English wording alone.
        assert!(postgres_missing_prokind_error(
            "ERROR:  kolom p.prokind belum ada\nHINT:  Perhaps you meant to reference the column \"p.probin\".\nDBX_SQL_ERROR_POSITION:162"
        ));
        assert!(postgres_missing_prokind_error(
            "ERROR:  column p.prokind does not exist\nHINT:  Perhaps you meant to reference the column \"p.probin\"."
        ));
        assert!(postgres_missing_prokind_error("ERROR:  字段 p.prokind 不存在"));
        assert!(postgres_missing_prokind_error("ERROR:  欄位 p.prokind 不存在"));
        assert!(postgres_missing_prokind_error("ERROR:  column p.prokind does not exist (SQLSTATE 42703)"));
        assert!(postgres_missing_prokind_error(
            "ERROR:  la colonne p.prokind n'existe pas\nDBX_SQL_ERROR_POSITION:100"
        ));
        // An unrelated error that merely mentions the identifier must not
        // trigger the legacy fallback.
        assert!(!postgres_missing_prokind_error("ERROR:  relation \"p.prokind\" already exists"));
        assert!(!postgres_missing_prokind_error("connection refused"));
    }

    #[test]
    fn builds_postgres_function_source_sql_without_prokind_for_legacy_catalogs() {
        let sql = postgres_function_object_source_sql_without_prokind("public", "recalc_score", None, false);

        assert_eq!(
            sql,
            "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND NOT p.proisagg AND NOT p.proiswindow ORDER BY p.oid LIMIT 1"
        );
    }

    #[test]
    fn builds_opengauss_routine_source_sql_from_record_definition() {
        assert_eq!(
            opengauss_object_source_sql("public", "recalc_score", &ObjectSourceKind::Function, None, PostgresCatalogCaps::default()),
            "SELECT (pg_get_functiondef(p.oid)).definition FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND p.prokind = 'f' ORDER BY p.oid LIMIT 1"
        );
        assert_eq!(
            opengauss_object_source_sql(
                "public",
                "refresh_cache",
                &ObjectSourceKind::Procedure,
                Some("integer"),
                PostgresCatalogCaps::default(),
            ),
            "SELECT (pg_get_functiondef(p.oid)).definition FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'refresh_cache' AND p.prokind = 'p' AND pg_get_function_identity_arguments(p.oid) = 'integer' ORDER BY p.oid LIMIT 1"
        );

        assert_eq!(
            postgres_function_object_source_sql_without_prokind("public", "recalc_score", None, true),
            "SELECT (pg_get_functiondef(p.oid)).definition FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'recalc_score' AND NOT p.proisagg AND NOT p.proiswindow ORDER BY p.oid LIMIT 1"
        );
    }

    #[test]
    fn decodes_opengauss_binary_function_definition_record() {
        let definition = "CREATE OR REPLACE FUNCTION pg_catalog.pg_table_size(regclass)\n RETURNS bigint\n LANGUAGE internal\n STRICT NOT FENCED NOT SHIPPABLE\nAS $function$pg_table_size$function$;\n";
        let encoded = concat!(
            "0x0000000200000017000000040000000400000019000000a8",
            "435245415445204f52205245504c4143452046554e4354494f4e2070675f636174616c6f672e70675f7461626c655f73697a6528726567636c617373290a",
            "2052455455524e5320626967696e740a204c414e475541474520696e7465726e616c0a20535452494354204e4f542046454e434544204e4f5420534849505041424c450a",
            "4153202466756e6374696f6e2470675f7461626c655f73697a652466756e6374696f6e243b0a"
        );

        assert_eq!(decode_opengauss_functiondef_record(encoded).as_deref(), Some(definition));
        assert_eq!(normalize_routine_object_source(encoded.to_string()), definition);
    }

    #[test]
    fn preserves_text_and_malformed_opengauss_function_definitions() {
        let postgres =
            "CREATE OR REPLACE FUNCTION public.recalc_score() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;";
        assert_eq!(normalize_routine_object_source(postgres.to_string()), postgres);

        let ordinary_hex = "0x4352454154452046554e4354494f4e";
        assert_eq!(normalize_routine_object_source(ordinary_hex.to_string()), ordinary_hex);

        let mut truncated = opengauss_functiondef_record_hex(4, postgres.as_bytes());
        truncated.truncate(truncated.len() - 2);
        assert_eq!(normalize_routine_object_source(truncated.clone()), truncated);

        let non_routine = opengauss_functiondef_record_hex(4, b"SELECT 1");
        assert_eq!(normalize_routine_object_source(non_routine.clone()), non_routine);

        let invalid_utf8 = opengauss_functiondef_record_hex(4, &[0xff, 0xfe]);
        assert_eq!(normalize_routine_object_source(invalid_utf8.clone()), invalid_utf8);
    }

    #[test]
    fn builds_opengauss_sequence_source_without_pg_sequence_catalog() {
        let sql = opengauss_object_source_sql(
            "public",
            "order_id_seq",
            &ObjectSourceKind::Sequence,
            None,
            PostgresCatalogCaps::default(),
        );

        assert!(sql.contains("information_schema.sequences"));
        assert!(sql.contains("s.sequence_schema = n.nspname"));
        assert!(sql.contains("s.sequence_name = c.relname"));
        assert!(sql.contains("c.relkind IN ('S','L','z','Z')"));
        assert!(sql.contains("CASE WHEN c.relkind IN ('L','Z') THEN 'large '"));
        assert!(sql.contains("increment by"));
        assert!(sql.contains("start with"));
        assert!(sql.contains("(pg_sequence_last_value(c.oid)).cache_value::text"));
        assert!(sql.contains("cycle;"));
        assert!(!sql.contains("pg_catalog.pg_sequence"));

        let fallback_sql = opengauss_sequence_object_source_sql("public", "order_id_seq", false);
        assert!(fallback_sql.contains("c.relkind IN ('S','L','z','Z')"));
        assert!(fallback_sql.contains("CASE WHEN c.relkind IN ('L','Z') THEN 'large '"));
        assert!(!fallback_sql.contains("pg_sequence_last_value"));
        assert!(!fallback_sql.contains("cache_value"));
    }

    #[test]
    fn detects_opengauss_sequence_cache_metadata_fallback_errors() {
        assert!(opengauss_sequence_cache_metadata_error("cannot execute pg_sequence_last_value() on a standby node"));
        assert!(opengauss_sequence_cache_metadata_error("column notation .cache_value applied to type text"));
        assert!(!opengauss_sequence_cache_metadata_error("permission denied for sequence order_id_seq"));
    }

    #[test]
    fn composes_opengauss_text_return_and_missing_prokind_fallbacks() {
        let text_return = opengauss_routine_source_fallback_sqls(
            "public",
            "recalc_score",
            &ObjectSourceKind::Function,
            None,
            "column notation .definition applied to type text",
        );
        assert_eq!(text_return.len(), 3);
        assert_eq!(text_return[0].0, "text-return");
        assert!(text_return[0].1.contains("p.prokind = 'f'"));
        assert_eq!(text_return[2].0, "text-return without prokind");
        assert!(!text_return[2].1.contains("p.prokind"));
        assert!(!text_return[2].1.contains(".definition"));

        let missing_prokind = opengauss_routine_source_fallback_sqls(
            "public",
            "recalc_score",
            &ObjectSourceKind::Function,
            None,
            "column p.prokind does not exist",
        );
        assert_eq!(missing_prokind.len(), 2);
        assert_eq!(missing_prokind[0].0, "record-return without prokind");
        assert_eq!(missing_prokind[1].0, "text-return without prokind");
    }

    #[test]
    fn routine_source_filters_preserve_empty_and_nonempty_signatures() {
        use rusqlite::OptionalExtension;

        // Check identity selection independently of the server return format.
        // Live GaussDB tests additionally cover A-mode's empty-literal behavior.
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE pg_namespace (oid INTEGER, nspname TEXT);
             INSERT INTO pg_namespace VALUES (1, 'public');
             CREATE TABLE pg_proc (oid INTEGER, pronamespace INTEGER, proname TEXT,
                 prokind TEXT, proisagg BOOLEAN, proiswindow BOOLEAN);
             INSERT INTO pg_proc VALUES
                 (1, 1, 'probe', 'f', false, false),
                 (2, 1, 'probe', 'f', false, false),
                 (3, 1, 'probe', 'f', false, false),
                 (4, 1, 'probe', 'f', false, false),
                 (5, 1, 'probe', 'f', false, false);",
        )
        .unwrap();
        let flags = rusqlite::functions::FunctionFlags::SQLITE_UTF8;
        conn.create_scalar_function("pg_get_functiondef", 1, flags, |ctx| ctx.get::<i64>(0)).unwrap();
        for formatter in ["pg_get_function_identity_arguments", "pg_get_function_arguments"] {
            conn.create_scalar_function(formatter, 1, flags, |ctx| {
                Ok(match ctx.get::<i64>(0)? {
                    1 => Some("value integer"),
                    2 => Some(""),
                    3 => Some("OUT result text"),
                    4 => None,
                    _ => Some("\"it's quoted\" text"),
                })
            })
            .unwrap();
        }
        for (signature, expected) in [
            (None, Some(1)),
            (Some(""), Some(2)),
            (Some("value integer"), Some(1)),
            (Some("OUT result text"), Some(3)),
            (Some("\"it's quoted\" text"), Some(5)),
            (Some(" "), None),
            (Some("value boolean"), None),
        ] {
            let mut queries = vec![
                postgres_object_source_sql("public", "probe", &ObjectSourceKind::Function, signature),
                postgres_function_object_source_sql_with_legacy_signature(
                    "public",
                    "probe",
                    &ObjectSourceKind::Function,
                    signature,
                    true,
                ),
            ];
            for (_, sql) in opengauss_routine_source_fallback_sqls(
                "public",
                "probe",
                &ObjectSourceKind::Function,
                signature,
                "Object source not found",
            ) {
                // SQLite cannot parse the record-return expression. The
                // fallback's identity predicate must still be present there.
                if signature == Some("") {
                    assert!(sql.contains("length(pg_get_function_identity_arguments(p.oid)) = 0"));
                }
                if !sql.contains(".definition") {
                    queries.push(sql);
                }
            }
            for sql in queries {
                assert!(!sql.contains("= ''"), "must not compare against an empty SQL literal: {sql}");
                let actual = conn.query_row(&sql, [], |row| row.get::<_, i64>(0)).optional().unwrap();
                assert_eq!(actual, expected, "{sql}");
            }
        }
        conn.execute("DELETE FROM pg_proc WHERE oid = 2", []).unwrap();
        let sql = postgres_function_object_source_sql_without_prokind("public", "probe", Some(""), false);
        assert_eq!(conn.query_row(&sql, [], |row| row.get::<_, i64>(0)).optional().unwrap(), None);
    }

    #[test]
    fn keeps_legacy_materialized_viewdef_when_it_already_contains_create_statement() {
        let sql = postgres_object_source_sql("public", "active_users", &ObjectSourceKind::MaterializedView, None);

        assert!(
            sql.contains(
                "~* '^[[:space:]]*CREATE[[:space:]]+(OR[[:space:]]+REPLACE[[:space:]]+)?MATERIALIZED[[:space:]]+VIEW[[:space:]]+'"
            )
        );
        assert!(sql.contains(
            "THEN pg_catalog.regexp_replace(pg_catalog.pg_get_viewdef(c.oid, 0), ';[[:space:]]*$', '') ELSE pg_catalog.format('CREATE MATERIALIZED VIEW"
        ));
    }

    #[test]
    fn detects_legacy_postgres_relispopulated_errors() {
        assert!(postgres_missing_relispopulated_error("ERROR: column c.relispopulated does not exist"));
        assert!(!postgres_missing_relispopulated_error("ERROR: relation public.relispopulated does not exist"));
    }

    #[test]
    fn detects_legacy_postgres_prokind_errors() {
        assert!(postgres_missing_prokind_error("ERROR: column p.prokind does not exist"));
        assert!(postgres_missing_prokind_error("ERROR: column \"p\".\"prokind\" does not exist"));
        assert!(postgres_missing_prokind_error("错误: 字段 p.prokind 不存在\n提示: 也许您想要引用列 \"p.probin\"。"));
        assert!(postgres_missing_prokind_error("ERROR: undefined column p.prokind (SQLSTATE 42703)"));
        assert!(!postgres_missing_prokind_error("ERROR: relation public.prokind does not exist"));
        assert!(!postgres_missing_prokind_error("错误: 关系 public.prokind 不存在\n提示: 请检查列 p.probin。"));
        assert!(!postgres_missing_prokind_error("ERROR: permission denied for column p.prokind"));
    }

    #[test]
    fn builds_postgres_view_source_sql_without_regclass_cast() {
        let sql = postgres_object_source_sql("tenant's schema", "active users", &ObjectSourceKind::View, None);

        assert!(!sql.contains("::regclass"));
        assert!(sql.contains("pg_get_viewdef(c.oid, 0)"));
        assert!(sql.contains("format('CREATE OR REPLACE VIEW %I.%I AS ', n.nspname, c.relname)"));
        assert!(sql.contains("n.nspname = 'tenant''s schema'"));
        assert!(sql.contains("c.relname = 'active users'"));
        assert!(sql.contains("c.relkind IN ('v','m')"));
    }

    #[test]
    fn builds_postgres_view_source_fallback_sql_from_pg_views() {
        assert_eq!(
            postgres_view_source_fallback_sql("tenant's schema", "active users"),
            "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) SELECT v.definition FROM pg_catalog.pg_views v CROSS JOIN dbx_search_path path_guard WHERE v.schemaname = 'tenant''s schema' AND v.viewname = 'active users' AND path_guard.applied IS NOT NULL LIMIT 1"
        );
        assert_eq!(
            postgres_view_source_fallback_sql_inner("tenant's schema", "active users", false),
            "SELECT definition FROM pg_catalog.pg_views WHERE schemaname = 'tenant''s schema' AND viewname = 'active users' LIMIT 1"
        );
    }

    #[test]
    fn postgres_view_source_fallbacks_drop_search_path_isolation_for_views_and_materialized_views() {
        let caps = PostgresCatalogCaps::default();

        // When isolated `WITH dbx_search_path ... set_config('search_path', '', true)` fails
        // (e.g. Postgres-XL / compatible forks), fall back to non-isolated `pg_get_viewdef`
        // before trying `pg_views`, and include a non-isolated `pg_views` tier as well.
        let view_fallbacks = postgres_view_source_fallback_sqls(
            "public",
            "v_orders",
            &ObjectSourceKind::View,
            None,
            true,
            caps,
            "Object source not found",
        );
        assert_eq!(view_fallbacks.len(), 3);
        assert_eq!(view_fallbacks[0].0, "without search_path isolation");
        assert!(!view_fallbacks[0].1.contains("set_config"));
        assert!(view_fallbacks[0].1.contains("pg_get_viewdef(c.oid, 0)"));
        assert_eq!(view_fallbacks[1].0, "pg_views");
        assert!(view_fallbacks[1].1.contains("set_config"));
        assert_eq!(view_fallbacks[2].0, "pg_views without search_path isolation");
        assert!(!view_fallbacks[2].1.contains("set_config"));
        assert!(view_fallbacks[2].1.contains("FROM pg_catalog.pg_views"));

        let matview_fallbacks = postgres_view_source_fallback_sqls(
            "public",
            "mv_orders",
            &ObjectSourceKind::MaterializedView,
            None,
            true,
            caps,
            "ERROR: cannot execute set_config in CTE",
        );
        assert_eq!(matview_fallbacks.len(), 1);
        assert_eq!(matview_fallbacks[0].0, "without search_path isolation");
        assert!(!matview_fallbacks[0].1.contains("set_config"));
        assert!(matview_fallbacks[0].1.contains("CREATE MATERIALIZED VIEW"));

        let relispopulated_fallbacks = postgres_view_source_fallback_sqls(
            "public",
            "v_orders",
            &ObjectSourceKind::View,
            None,
            true,
            caps,
            "ERROR: column c.relispopulated does not exist",
        );
        assert_eq!(relispopulated_fallbacks[0].0, "relispopulated");
        assert!(!relispopulated_fallbacks[0].1.contains("relispopulated"));
        assert_eq!(relispopulated_fallbacks[1].0, "relispopulated without search_path isolation");
        assert!(!relispopulated_fallbacks[1].1.contains("set_config"));
        assert!(!relispopulated_fallbacks[1].1.contains("relispopulated"));

        // Non-isolated callers keep only the plain pg_views fallback for regular views.
        let non_isolated = postgres_view_source_fallback_sqls(
            "public",
            "v_orders",
            &ObjectSourceKind::View,
            None,
            false,
            caps,
            "Object source not found",
        );
        assert_eq!(non_isolated.len(), 1);
        assert_eq!(non_isolated[0].0, "pg_views");
        assert!(!non_isolated[0].1.contains("set_config"));
    }

    #[test]
    fn postgres_legacy_signature_fallback_triggers_on_not_found_or_missing_formatter() {
        assert!(postgres_legacy_signature_fallback_trigger("Object source not found"));
        assert!(postgres_legacy_signature_fallback_trigger(
            "ERROR: function pg_get_function_identity_arguments(oid) does not exist"
        ));
        assert!(!postgres_legacy_signature_fallback_trigger("ERROR: permission denied for function f"));
    }

    #[test]
    fn builds_oracle_object_source_sql_using_metadata_api() {
        assert_eq!(
            oracle_object_source_sql("HR", "ACTIVE_USERS", &ObjectSourceKind::View),
            "SELECT DBMS_METADATA.GET_DDL('VIEW', 'ACTIVE_USERS', 'HR') FROM DUAL"
        );
        assert_eq!(
            oracle_object_source_sql("HR", "PAYROLL", &ObjectSourceKind::PackageBody),
            "SELECT DBMS_METADATA.GET_DDL('PACKAGE_BODY', 'PAYROLL', 'HR') FROM DUAL"
        );
        // A package specification must be fetched as PACKAGE_SPEC: plain `PACKAGE`
        // returns the specification and the body together, which the editor and the
        // save path both treat as a single object.
        assert_eq!(
            oracle_object_source_sql("", "PAYROLL", &ObjectSourceKind::Package),
            "SELECT DBMS_METADATA.GET_DDL('PACKAGE_SPEC', 'PAYROLL') FROM DUAL"
        );
        assert_eq!(
            oracle_object_source_sql("HR", "PAYROLL", &ObjectSourceKind::Package),
            "SELECT DBMS_METADATA.GET_DDL('PACKAGE_SPEC', 'PAYROLL', 'HR') FROM DUAL"
        );
        assert_eq!(
            oracle_object_source_sql("HR", "ORDER_SEQ", &ObjectSourceKind::Sequence),
            "SELECT DBMS_METADATA.GET_DDL('SEQUENCE', 'ORDER_SEQ', 'HR') FROM DUAL"
        );
        assert_eq!(oracle_object_source_sql("HR", "NIGHTLY_JOB", &ObjectSourceKind::Job), "");
    }

    #[test]
    fn builds_oracle_list_objects_sql_with_packages() {
        let sql = oracle_list_objects_sql("hr");

        assert!(sql.contains("'PACKAGE'"));
        assert!(sql.contains("'PACKAGE BODY'"));
        assert!(sql.contains("'SEQUENCE'"));
        assert!(sql.contains("CASE o.object_type WHEN 'PACKAGE BODY' THEN 'PACKAGE_BODY'"));
        assert!(sql.contains("owner = 'HR'"));
        assert!(sql.contains("'INDEX'"));
        assert!(sql.contains("i.table_owner AS parent_schema, i.table_name AS parent_name"));
        assert!(sql.contains("o.status AS object_status"));
        assert!(sql.contains("TO_CHAR(o.created, 'YYYY-MM-DD HH24:MI:SS') AS created_at"));
        assert!(sql.contains("TO_CHAR(o.last_ddl_time, 'YYYY-MM-DD HH24:MI:SS') AS updated_at"));
    }

    #[test]
    fn oracle_object_validity_maps_dictionary_status() {
        assert_eq!(oracle_object_validity(Some("VALID")), Some(true));
        assert_eq!(oracle_object_validity(Some("INVALID")), Some(false));
        assert_eq!(oracle_object_validity(Some(" valid ")), Some(true));
        assert_eq!(oracle_object_validity(Some("invalid")), Some(false));
        assert_eq!(oracle_object_validity(Some("UNUSABLE")), None);
        assert_eq!(oracle_object_validity(Some("")), None);
        assert_eq!(oracle_object_validity(None), None);
    }

    #[test]
    fn oracle_object_list_returns_triggers_only_from_the_selected_owner() {
        // Execute the dictionary query against fixture rows so a missing object
        // kind or a widened owner predicate cannot silently empty the transfer list.
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.create_scalar_function("TO_CHAR", 2, rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC, |ctx| {
            ctx.get::<Option<String>>(0)
        })
        .unwrap();
        conn.execute_batch(
            "CREATE TABLE all_objects (owner TEXT, object_name TEXT, object_type TEXT, status TEXT, created TEXT, last_ddl_time TEXT);
             CREATE TABLE all_indexes (owner TEXT, index_name TEXT, table_owner TEXT, table_name TEXT, generated TEXT);
             INSERT INTO all_objects VALUES
               ('APP', 'QR_CODE_MAIL_TEMPLATE', 'TABLE', 'VALID', '2026-01-01 10:00:00', '2026-01-02 11:00:00'),
               ('APP', 'SEQ_QR_CODE_MAIL_TEMPLATE', 'SEQUENCE', 'VALID', '2026-01-01 10:00:00', '2026-01-01 10:00:00'),
               ('APP', 'TRIGGER_QR_CODE_MAIL_TEMPLATE', 'TRIGGER', 'VALID', '2026-01-03 08:00:00', '2026-01-04 09:00:00'),
               ('OTHER', 'TRIGGER_QR_CODE_MAIL_TEMPLATE', 'TRIGGER', 'VALID', '2026-01-05 08:00:00', '2026-01-06 09:00:00');",
        )
        .unwrap();

        for (owner, expected_created, expected_updated) in [
            ("APP", "2026-01-03 08:00:00", "2026-01-04 09:00:00"),
            ("OTHER", "2026-01-05 08:00:00", "2026-01-06 09:00:00"),
        ] {
            let sql = format!(
                "SELECT object_name, owner, created_at, updated_at FROM ({}) WHERE object_type = 'TRIGGER'",
                oracle_list_objects_sql(owner)
            );
            let mut statement = conn.prepare(&sql).unwrap();
            let triggers = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert_eq!(
                triggers,
                vec![(
                    "TRIGGER_QR_CODE_MAIL_TEMPLATE".to_string(),
                    owner.to_string(),
                    Some(expected_created.to_string()),
                    Some(expected_updated.to_string()),
                )]
            );
        }
    }

    #[test]
    fn appends_oracle_table_and_column_comments_to_ddl() {
        let column = db::ColumnInfo {
            name: "DISPLAY\"NAME".to_string(),
            data_type: "VARCHAR2(100)".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            extra: None,
            comment: Some("User's display name".to_string()),
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        };
        let mut ignored = column.clone();
        ignored.name = "EMPTY_COMMENT".to_string();
        ignored.comment = Some(" ".to_string());

        let ddl = append_oracle_comments_to_ddl(
            "CREATE TABLE \"HR\".\"USERS\" (\n  \"ID\" NUMBER\n);\n",
            "HR",
            "USERS",
            Some("User table"),
            &[column, ignored],
        );

        assert!(ddl.contains("CREATE TABLE \"HR\".\"USERS\""));
        assert!(ddl.contains("COMMENT ON TABLE \"HR\".\"USERS\" IS 'User table';"));
        assert!(ddl.contains("COMMENT ON COLUMN \"HR\".\"USERS\".\"DISPLAY\"\"NAME\" IS 'User''s display name';"));
        assert!(!ddl.contains("EMPTY_COMMENT\" IS"));
    }

    #[test]
    fn dameng_view_ddl_comments_on_the_view() {
        let ddl = append_oracle_style_comments_to_ddl(
            "CREATE VIEW \"APP\".\"ACTIVE\" AS SELECT 1 AS ID;",
            "VIEW",
            "APP",
            "ACTIVE",
            Some("Active orders"),
            &[],
        );
        assert!(ddl.ends_with("\nCOMMENT ON VIEW \"APP\".\"ACTIVE\" IS 'Active orders';"), "{ddl}");
        let again = append_oracle_style_comments_to_ddl(&ddl, "VIEW", "APP", "ACTIVE", Some("Active orders"), &[]);
        assert_eq!(again, ddl);
    }

    #[test]
    fn appends_oracle_comments_to_view_ddl() {
        let column = db::ColumnInfo {
            name: "STATUS".to_string(),
            data_type: "VARCHAR2(20)".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            extra: None,
            comment: Some("Order status".to_string()),
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        };

        let ddl = append_oracle_comments_to_ddl(
            "CREATE OR REPLACE VIEW \"HR\".\"ACTIVE_ORDERS\" AS\nSELECT \"STATUS\" FROM \"HR\".\"ORDERS\"",
            "HR",
            "ACTIVE_ORDERS",
            Some("Open orders view"),
            &[column],
        );

        assert!(ddl.contains("CREATE OR REPLACE VIEW \"HR\".\"ACTIVE_ORDERS\" AS"));
        assert!(ddl.contains("COMMENT ON TABLE \"HR\".\"ACTIVE_ORDERS\" IS 'Open orders view';"));
        assert!(ddl.contains("COMMENT ON COLUMN \"HR\".\"ACTIVE_ORDERS\".\"STATUS\" IS 'Order status';"));
    }

    #[test]
    fn oracle_view_comment_ddl_preserves_statement_boundaries() {
        use crate::object_source_sql::{build_view_ddl_sql, BuildViewDdlInput};
        use crate::sql::split_sql_statements_for_database;

        let column =
            db::ColumnInfo { name: "ID".into(), comment: Some("Column's comment".into()), ..Default::default() };
        for (source, terminated) in [
            ("SELECT 1 FROM DUAL", "SELECT 1 FROM DUAL;"),
            ("SELECT 1 FROM DUAL;", "SELECT 1 FROM DUAL;"),
            ("SELECT 1 FROM DUAL -- tail", "SELECT 1 FROM DUAL -- tail\n;"),
            ("SELECT 1 FROM DUAL -- tail;\n", "SELECT 1 FROM DUAL -- tail;\n;"),
            ("SELECT 1 FROM DUAL -- tail /", "SELECT 1 FROM DUAL -- tail /\n;"),
            ("SELECT 1 FROM DUAL; -- tail;", "SELECT 1 FROM DUAL; -- tail;"),
            ("SELECT 1 FROM DUAL; /* tail; */", "SELECT 1 FROM DUAL; /* tail; */"),
            ("SELECT 1 FROM DUAL /* tail; */", "SELECT 1 FROM DUAL /* tail; */;"),
            ("SELECT '--;' AS \"--ID\" FROM DUAL -- tail", "SELECT '--;' AS \"--ID\" FROM DUAL -- tail\n;"),
        ] {
            for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Dameng] {
                for full_source in [false, true] {
                    let prefix = "CREATE VIEW \"HR\".\"ACTIVE_ORDERS\" AS\n";
                    let ddl = build_view_ddl_sql(BuildViewDdlInput {
                        database_type: Some(database_type),
                        schema: Some("HR".into()),
                        name: "ACTIVE_ORDERS".into(),
                        source: if full_source { format!("{prefix}{source}") } else { source.to_string() },
                        identifier_quote: None,
                    });
                    let expected_base = format!("{prefix}{terminated}");
                    assert_eq!(ddl, expected_base, "{database_type:?}: {source}");
                    for table_comment in [None, Some("View's comment")] {
                        for columns in [&[][..], std::slice::from_ref(&column)] {
                            let comment_target = oracle_style_comment_target(Some(database_type), &ddl);
                            let enriched = append_oracle_style_comments_to_ddl(
                                &ddl,
                                comment_target,
                                "HR",
                                "ACTIVE_ORDERS",
                                table_comment,
                                columns,
                            );
                            let mut expected = expected_base.clone();
                            if table_comment.is_some() {
                                let expected_target =
                                    if database_type == DatabaseType::Dameng { "VIEW" } else { "TABLE" };
                                expected.push_str(&format!(
                                    "\nCOMMENT ON {expected_target} \"HR\".\"ACTIVE_ORDERS\" IS 'View''s comment';"
                                ));
                            }
                            if !columns.is_empty() {
                                expected.push_str(
                                    "\nCOMMENT ON COLUMN \"HR\".\"ACTIVE_ORDERS\".\"ID\" IS 'Column''s comment';",
                                );
                            }
                            assert_eq!(enriched, expected);
                            let statements = split_sql_statements_for_database(&enriched, database_type);
                            assert_eq!(
                                statements.len(),
                                1 + usize::from(table_comment.is_some()) + columns.len(),
                                "{enriched}"
                            );
                            assert!(!statements[0].contains("COMMENT ON"), "{enriched}");
                        }
                    }
                }
            }
        }
        assert_eq!(append_oracle_comments_to_ddl("", "HR", "EMPTY", Some("ignored"), &[column]), "");
    }

    #[test]
    fn does_not_duplicate_existing_oracle_comment_ddl() {
        let column = db::ColumnInfo {
            name: "DISPLAY_NAME".to_string(),
            data_type: "VARCHAR2(100)".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            extra: None,
            comment: Some("New column comment".to_string()),
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        };

        let ddl = append_oracle_comments_to_ddl(
            "CREATE TABLE \"HR\".\"USERS\" (\"ID\" NUMBER);\nCOMMENT ON TABLE \"HR\".\"USERS\" IS 'Existing';\nCOMMENT ON COLUMN \"HR\".\"USERS\".\"ID\" IS 'Existing';",
            "HR",
            "USERS",
            Some("New table comment"),
            &[column],
        );

        assert_eq!(ddl.matches("COMMENT ON TABLE").count(), 1);
        assert_eq!(ddl.matches("COMMENT ON COLUMN").count(), 1);
        assert!(!ddl.contains("New table comment"));
        assert!(!ddl.contains("New column comment"));
    }

    #[test]
    fn appends_oracle_comments_to_table_ddl_when_missing() {
        let column = db::ColumnInfo {
            name: "USER_NAME".to_string(),
            data_type: "VARCHAR2(50)".to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            extra: None,
            comment: Some("User name comment".to_string()),
            ..Default::default()
        };

        let ddl = append_oracle_comments_to_ddl(
            "CREATE TABLE \"SYSDBA\".\"USERS\" (\n  \"USER_NAME\" VARCHAR(50)\n);",
            "SYSDBA",
            "USERS",
            Some("Users table"),
            &[column],
        );

        assert!(ddl.contains("CREATE TABLE \"SYSDBA\".\"USERS\""));
        assert!(ddl.contains("COMMENT ON TABLE \"SYSDBA\".\"USERS\" IS 'Users table';"));
        assert!(ddl.contains("COMMENT ON COLUMN \"SYSDBA\".\"USERS\".\"USER_NAME\" IS 'User name comment';"));
    }
}

#[cfg(test)]
mod ddl_tests {
    use super::*;

    /// Ctrl/Cmd+click on a routine, trigger or package sends its object kind to
    /// the DDL endpoint. Those requests must be answered from the object source:
    /// the table renderer can only fabricate `CREATE TABLE <name> ()` for them.
    #[test]
    fn ddl_object_kinds_that_need_the_object_source() {
        for kind in [
            db::ObjectSourceKind::Procedure,
            db::ObjectSourceKind::Function,
            db::ObjectSourceKind::Trigger,
            db::ObjectSourceKind::Event,
            db::ObjectSourceKind::Sequence,
            db::ObjectSourceKind::Synonym,
            db::ObjectSourceKind::Job,
            db::ObjectSourceKind::Package,
            db::ObjectSourceKind::PackageBody,
            db::ObjectSourceKind::Type,
            db::ObjectSourceKind::TypeBody,
        ] {
            assert!(ddl_kind_uses_object_source(&kind), "{kind:?} must use the object source");
        }
        // Views and materialized views keep their dedicated branches.
        assert!(!ddl_kind_uses_object_source(&db::ObjectSourceKind::View));
        assert!(!ddl_kind_uses_object_source(&db::ObjectSourceKind::MaterializedView));
    }

    fn column(name: &str, data_type: &str) -> db::ColumnInfo {
        db::ColumnInfo {
            name: name.to_string(),
            data_type: data_type.to_string(),
            is_nullable: true,
            column_default: None,
            is_primary_key: false,
            extra: None,
            comment: None,
            numeric_precision: None,
            numeric_scale: None,
            character_maximum_length: None,
            enum_values: None,
            ..Default::default()
        }
    }

    fn assert_table_ddl_options(
        options: TableDdlOptions,
        include_partitions: bool,
        portable_oracle: bool,
        include_postgres_access: bool,
        citus: CitusDdl,
    ) {
        assert_eq!(options.citus, citus);
        assert_eq!(options.include_partitions, include_partitions);
        assert_eq!(options.portable_oracle, portable_oracle);
        assert_eq!(options.include_postgres_access, include_postgres_access);
    }

    #[test]
    fn postgres_metadata_batch_runs_serially_on_single_connection_pools() {
        let postgres_pool = |max_size: usize| {
            let manager = deadpool_postgres::Manager::new(tokio_postgres::Config::new(), tokio_postgres::NoTls);
            deadpool_postgres::Pool::builder(manager)
                .runtime(deadpool_postgres::Runtime::Tokio1)
                .max_size(max_size)
                .build()
                .expect("build PostgreSQL test pool")
        };
        // 会话级池（导出元数据池）只有一条连接：批量元数据必须顺序执行，
        // 否则队尾 checkout 会排在同一个连接后面并超时（issue #10018）。
        assert!(postgres_pool_serves_one_request_at_a_time(&postgres_pool(1)));
        // 基础池是多连接池，保留并发批量取元数据的既有行为。
        assert!(!postgres_pool_serves_one_request_at_a_time(&postgres_pool(10)));
    }

    #[test]
    fn table_structure_export_includes_partition_tree() {
        assert_table_ddl_options(TableDdlOptions::SINGLE_RELATION, false, false, false, CitusDdl::HashOnly);
        assert_table_ddl_options(TableDdlOptions::EXPORT, true, true, false, CitusDdl::HashOnly);
        assert_table_ddl_options(TableDdlOptions::RELATION_EXPORT, false, true, false, CitusDdl::Skip);
        assert_table_ddl_options(TableDdlOptions::DISPLAY, true, false, true, CitusDdl::HashOnly);
    }

    #[test]
    fn table_transfer_requests_portable_oracle_ddl_for_one_relation() {
        // Reused Oracle DDL must not carry source tablespaces into the target (#11939).
        assert_table_ddl_options(TableDdlOptions::TRANSFER, false, true, false, CitusDdl::Skip);
    }

    #[test]
    fn postgres_citus_ddl_quotes_the_regclass_and_raw_column_separately() {
        let ddl = append_citus_distribution_ddl(
            "CREATE TABLE t ();\n".into(),
            "A'B",
            "Order\"Items",
            &db::postgres::CitusDistribution::Hash(" Key'\\x ".into()),
        );
        assert_eq!(
            ddl,
            r#"CREATE TABLE t ();

SELECT pg_catalog.create_distributed_table('"A''B"."Order""Items"', E' Key''\\x ');"#
        );
    }

    #[test]
    fn postgres_citus_reference_ddl_uses_only_the_quoted_relation() {
        let ddl = append_citus_distribution_ddl(
            "CREATE TABLE t ();".into(),
            "A'B",
            "Region\"Names",
            &db::postgres::CitusDistribution::Reference,
        );
        assert!(ddl.ends_with(r#"SELECT pg_catalog.create_reference_table('"A''B"."Region""Names"');"#));
    }

    #[test]
    fn postgres_table_ddl_includes_column_comments() {
        let mut display_name = column("display_name", "text");
        display_name.comment = Some("User's display name".to_string());
        let columns = vec![display_name];

        let ddl = render_postgres_table_ddl("public", "users", &columns, &[], &[], None);

        assert!(ddl.contains("COMMENT ON COLUMN \"public\".\"users\".\"display_name\" IS 'User''s display name';"));
    }

    #[test]
    fn postgres_table_ddl_includes_table_comment() {
        let columns = vec![column("id", "integer")];

        let ddl = render_postgres_table_ddl("public", "users", &columns, &[], &[], Some("User table"));

        assert!(ddl.contains("COMMENT ON TABLE \"public\".\"users\" IS 'User table';"));
    }

    #[test]
    fn postgres_display_ddl_preserves_owner_revokes_and_grant_chain() {
        use db::postgres::{PostgresTableAccessInfo, PostgresTablePrivilegeInfo};

        let privilege =
            |grantor: &str, grantee: &str, privilege_type: &str, is_grantable: bool, column_name: Option<&str>| {
                PostgresTablePrivilegeInfo {
                    grantor: grantor.to_string(),
                    grantee: grantee.to_string(),
                    privilege_type: privilege_type.to_string(),
                    is_grantable,
                    column_name: column_name.map(str::to_string),
                }
            };
        let access = PostgresTableAccessInfo {
            owner: "table\"owner".to_string(),
            owner_default_privileges: vec!["DELETE", "INSERT", "SELECT", "UPDATE"]
                .into_iter()
                .map(str::to_string)
                .collect(),
            privileges: vec![
                privilege("table\"owner", "table\"owner", "SELECT", false, None),
                privilege("table\"owner", "z manager", "SELECT", true, None),
                privilege("table\"owner", "z manager", "SELECT", true, Some("customer_name")),
                privilege("z manager", "a delegate", "SELECT", true, None),
                privilege("a delegate", "reader role", "SELECT", false, Some("customer_name")),
                privilege("z manager", "reader role", "SELECT", false, Some("customer_name")),
                privilege("table\"owner", "PUBLIC", "INSERT", false, Some("customer_name")),
                privilege("table\"owner", "PUBLIC", "INSERT", false, Some("amount")),
            ],
        };

        let ddl = append_postgres_access_ddl(
            "CREATE TABLE \"app\".\"orders\" (\n  \"id\" bigint\n);\n".to_string(),
            "app",
            "orders",
            &access,
        );

        assert!(ddl.contains("ALTER TABLE \"app\".\"orders\" OWNER TO \"table\"\"owner\";"));
        assert!(ddl.contains("REVOKE DELETE, INSERT, UPDATE ON TABLE \"app\".\"orders\" FROM \"table\"\"owner\";"));
        assert!(ddl.contains("GRANT INSERT (\"amount\", \"customer_name\") ON TABLE \"app\".\"orders\" TO PUBLIC;"));
        assert!(ddl.contains("GRANT SELECT (\"customer_name\") ON TABLE \"app\".\"orders\" TO \"reader role\";"));

        let owner_role = ddl.find("SET ROLE \"table\"\"owner\";").unwrap();
        let manager_role = ddl.find("SET ROLE \"z manager\";").unwrap();
        let delegate_role = ddl.find("SET ROLE \"a delegate\";").unwrap();
        assert!(owner_role < manager_role && manager_role < delegate_role, "ddl: {ddl}");
        assert!(ddl[owner_role..manager_role]
            .contains("GRANT SELECT ON TABLE \"app\".\"orders\" TO \"z manager\" WITH GRANT OPTION;"));
        assert!(ddl[owner_role..manager_role].contains(
            "GRANT SELECT (\"customer_name\") ON TABLE \"app\".\"orders\" TO \"z manager\" WITH GRANT OPTION;"
        ));
        assert!(ddl[manager_role..delegate_role]
            .contains("GRANT SELECT ON TABLE \"app\".\"orders\" TO \"a delegate\" WITH GRANT OPTION;"));
        assert!(ddl[delegate_role..]
            .contains("GRANT SELECT (\"customer_name\") ON TABLE \"app\".\"orders\" TO \"reader role\";"));
    }

    #[test]
    fn postgres_display_ddl_can_revoke_all_owner_ordinary_privileges() {
        let access = db::postgres::PostgresTableAccessInfo {
            owner: "locked_owner".to_string(),
            owner_default_privileges: vec!["INSERT", "SELECT", "UPDATE"].into_iter().map(str::to_string).collect(),
            privileges: vec![],
        };

        let ddl = append_postgres_access_ddl(
            "CREATE TABLE \"app\".\"locked\" (\"id\" bigint);".to_string(),
            "app",
            "locked",
            &access,
        );

        assert!(ddl.contains("SET ROLE \"locked_owner\";"));
        assert!(ddl.contains("REVOKE INSERT, SELECT, UPDATE ON TABLE \"app\".\"locked\" FROM \"locked_owner\";"));
        assert!(ddl.ends_with("RESET ROLE;"));
    }

    #[test]
    fn postgres_table_ddl_omits_table_comment_when_empty() {
        let columns = vec![column("id", "integer")];

        let ddl = render_postgres_table_ddl("public", "users", &columns, &[], &[], Some(""));

        assert!(!ddl.contains("COMMENT ON TABLE"));
    }

    #[test]
    fn postgres_table_ddl_preserves_table_comment_whitespace() {
        let columns = vec![column("id", "integer")];

        let ddl = render_postgres_table_ddl("public", "users", &columns, &[], &[], Some("  User table  "));

        assert!(ddl.contains("COMMENT ON TABLE \"public\".\"users\" IS '  User table  ';"));
    }

    #[test]
    fn postgres_table_ddl_includes_generated_identity() {
        let mut id = column("id", "integer");
        id.is_nullable = false;
        id.is_primary_key = true;
        id.extra = Some("generated by default as identity".to_string());

        let ddl = render_postgres_table_ddl("public", "users", &[id], &[], &[], None);

        assert!(ddl.contains("\"id\" integer generated by default as identity NOT NULL"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_preserves_named_unique_and_primary_constraints() {
        let mut id = column("id", "bigint");
        id.is_nullable = false;
        id.is_primary_key = true;
        let indexes = vec![
            db::IndexInfo {
                owner: None,
                key_directions: Vec::new(),
                visibility: None,
                key_metadata_complete: false,
                name: "pk_accounts".to_string(),
                columns: vec!["id".to_string()],
                is_unique: true,
                is_primary: true,
                filter: None,
                index_type: Some("btree".to_string()),
                included_columns: None,
                comment: None,
                key_is_expression: Vec::new(),
                column_opclasses: Vec::new(),
                key_options: Vec::new(),
                constraint_backed: true,
                primary_key_constraint_name: None,
            },
            db::IndexInfo {
                owner: None,
                key_directions: Vec::new(),
                visibility: None,
                key_metadata_complete: false,
                name: "uq_accounts_code".to_string(),
                columns: vec!["code".to_string()],
                is_unique: true,
                is_primary: false,
                filter: None,
                index_type: Some("btree".to_string()),
                included_columns: None,
                comment: None,
                key_is_expression: Vec::new(),
                column_opclasses: Vec::new(),
                key_options: Vec::new(),
                constraint_backed: true,
                primary_key_constraint_name: None,
            },
            db::IndexInfo {
                owner: None,
                key_directions: Vec::new(),
                visibility: None,
                key_metadata_complete: false,
                name: "idx_accounts_display_name".to_string(),
                columns: vec!["display_name".to_string()],
                is_unique: true,
                is_primary: false,
                filter: None,
                index_type: Some("btree".to_string()),
                included_columns: None,
                comment: None,
                key_is_expression: Vec::new(),
                column_opclasses: Vec::new(),
                key_options: Vec::new(),
                constraint_backed: false,
                primary_key_constraint_name: None,
            },
        ];
        let constraints = vec![
            db::ConstraintInfo {
                name: "pk_accounts".to_string(),
                constraint_type: "PRIMARY KEY".to_string(),
                definition: "PRIMARY KEY (id)".to_string(),
                columns: vec!["id".to_string()],
                ref_schema: None,
                ref_table: None,
                ref_columns: Vec::new(),
                match_type: None,
                on_update: None,
                on_delete: None,
                deferrable: Some(false),
                initially_deferred: Some(false),
                enabled: Some(true),
                valid: Some(true),
                oracle_metadata: None,
            },
            db::ConstraintInfo {
                name: "uq_accounts_code".to_string(),
                constraint_type: "UNIQUE".to_string(),
                definition: "UNIQUE (code) DEFERRABLE INITIALLY DEFERRED".to_string(),
                columns: vec!["code".to_string()],
                ref_schema: None,
                ref_table: None,
                ref_columns: Vec::new(),
                match_type: None,
                on_update: None,
                on_delete: None,
                deferrable: Some(true),
                initially_deferred: Some(true),
                enabled: Some(true),
                valid: Some(true),
                oracle_metadata: None,
            },
        ];

        let ddl = render_postgres_table_ddl_with_constraints_and_partition_info(
            "public",
            "accounts",
            &[id],
            &indexes,
            &[],
            &constraints,
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo::default(),
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert!(ddl.contains("CONSTRAINT \"pk_accounts\" PRIMARY KEY (id)"), "ddl: {ddl}");
        assert!(
            ddl.contains("CONSTRAINT \"uq_accounts_code\" UNIQUE (code) DEFERRABLE INITIALLY DEFERRED"),
            "ddl: {ddl}"
        );
        assert!(!ddl.contains("CREATE UNIQUE INDEX \"pk_accounts\""), "ddl: {ddl}");
        assert!(!ddl.contains("CREATE UNIQUE INDEX \"uq_accounts_code\""), "ddl: {ddl}");
        assert!(ddl.contains("CREATE UNIQUE INDEX \"idx_accounts_display_name\""), "ddl: {ddl}");

        // A full catalog definition remains authoritative even if index/column
        // metadata has a different order or omits constraint options.
        let mut constraints = constraints;
        constraints[0].name = "Primary\"Key".to_string();
        constraints[0].definition =
            "PRIMARY KEY (\"from_store_no\", \"id\", \"bh\") INCLUDE (payload) DEFERRABLE".to_string();
        let ddl = render_postgres_table_ddl_with_constraints_and_partition_info(
            "public",
            "psckdmx",
            &postgres_primary_key_columns(),
            &[postgres_primary_index(&["bh", "from_store_no", "id"])],
            &[],
            &constraints,
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo::default(),
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );
        assert!(ddl.contains("CONSTRAINT \"Primary\"\"Key\" PRIMARY KEY (\"from_store_no\", \"id\", \"bh\") INCLUDE (payload) DEFERRABLE"), "ddl: {ddl}");
        assert_eq!(ddl.matches("PRIMARY KEY").count(), 1);
    }

    #[test]
    fn postgres_table_ddl_renders_owned_serial_markers_without_external_defaults() {
        for (column_name, data_type, serial_type) in [
            ("small\"id", "smallint", "smallserial"),
            ("regular\"id", "integer", "serial"),
            ("large\"id", "bigint", "bigserial"),
        ] {
            let mut id = column(column_name, data_type);
            id.is_nullable = false;
            let sequence_name = format!("{column_name}_seq").replace('"', "\"\"");
            id.column_default = Some(format!("nextval('\"tenant\"\"schema\".\"{sequence_name}\"'::regclass)"));
            id.extra = Some(serial_type.to_string());

            let ddl = render_postgres_table_ddl("tenant\"schema", "order\"items", &[id], &[], &[], None);

            assert!(ddl.contains(&format!("{} {serial_type} NOT NULL", pg_ident(column_name))), "ddl: {ddl}");
            assert!(!ddl.contains("nextval("), "ddl: {ddl}");
            assert!(ddl.starts_with("CREATE TABLE \"tenant\"\"schema\".\"order\"\"items\""), "ddl: {ddl}");
        }
    }

    #[test]
    fn postgres_table_ddl_preserves_unmarked_nextval_defaults() {
        let mut id = column("id", "bigint");
        id.column_default = Some("nextval('shared.custom_id_source'::regclass)".to_string());

        let ddl = render_postgres_table_ddl("public", "orders", &[id], &[], &[], None);

        assert!(ddl.contains("\"id\" bigint DEFAULT nextval('shared.custom_id_source'::regclass)"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_export_ddl_infers_standard_serial_defaults() {
        // #13058: a standalone export must not keep `bigint DEFAULT nextval(...)`
        // for the standard serial sequence, because restoring the SQL would
        // reference a sequence that was never created.
        for (data_type, serial_type) in [("smallint", "smallserial"), ("integer", "serial"), ("bigint", "bigserial")] {
            let ddl = format!(
                "CREATE TABLE \"public\".\"ceshi\" (\n  \"ID\" {data_type} DEFAULT nextval('\"ceshi_ID_seq\"'::regclass) NOT NULL,\n  \"name\" text\n)"
            );
            let rewritten = rewrite_postgres_standard_serial_defaults(&ddl, "public");
            assert!(rewritten.contains(&format!("\"ID\" {serial_type} NOT NULL")), "ddl: {rewritten}");
            assert!(!rewritten.contains("nextval("), "ddl: {rewritten}");
        }

        // A schema-qualified standard sequence name is also recognized.
        let ddl = "CREATE TABLE \"app\".\"ceshi\" (\n  \"ID\" bigint DEFAULT nextval('\"app\".\"ceshi_ID_seq\"'::regclass)\n)";
        let rewritten = rewrite_postgres_standard_serial_defaults(ddl, "app");
        assert!(rewritten.contains("\"ID\" bigserial"), "ddl: {rewritten}");
        assert!(!rewritten.contains("nextval("), "ddl: {rewritten}");

        // Custom/shared sequences keep the explicit default.
        let custom = "CREATE TABLE \"public\".\"orders\" (\n  \"id\" bigint DEFAULT nextval('shared.custom_id_source'::regclass) NOT NULL\n)";
        assert_eq!(rewrite_postgres_standard_serial_defaults(custom, "public"), custom);

        // A standard-looking sequence name that lives in another schema belongs to
        // a shared or manually attached sequence: keep the explicit default, or a
        // restore would re-bind the column to a fresh sequence.
        let shared = "CREATE TABLE \"public\".\"ceshi\" (\n  \"ID\" bigint DEFAULT nextval('\"app\".\"ceshi_ID_seq\"'::regclass) NOT NULL\n)";
        assert_eq!(rewrite_postgres_standard_serial_defaults(shared, "public"), shared);
    }

    #[test]
    fn postgres_table_ddl_keeps_generated_columns_distinct_from_serial_markers() {
        let mut generated = column("total", "numeric");
        generated.column_default = Some("should_not_be_rendered".to_string());
        generated.extra = Some("generated always as (price * quantity) stored".to_string());

        let ddl = render_postgres_table_ddl("public", "orders", &[generated], &[], &[], None);

        assert!(ddl.contains("\"total\" numeric generated always as (price * quantity) stored"), "ddl: {ddl}");
        assert!(!ddl.contains("should_not_be_rendered"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_includes_partition_key_for_parent_only() {
        for partition_key in [
            "RANGE (created_at)",
            "LIST (\"Tenant ID\")",
            "HASH ((lower(code)))",
            "RANGE (date_trunc('month'::text, created_at))",
        ] {
            let ddl = render_postgres_table_ddl_with_partition_info(
                "public",
                "events",
                &[column("created_at", "timestamp without time zone")],
                &[],
                &[],
                &[],
                None,
                &db::postgres::PostgresTablePartitionInfo {
                    key: Some(partition_key.to_string()),
                    ..Default::default()
                },
                &db::postgres::PostgresTablePartitionLocalObjects::default(),
            );

            assert!(ddl.ends_with(&format!(") PARTITION BY {partition_key};\n")), "ddl: {ddl}");
            assert!(!ddl.contains("PARTITION OF"));
        }
    }

    #[test]
    fn postgres_table_ddl_keeps_ordinary_table_unchanged() {
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "users",
            &[column("id", "integer")],
            &[],
            &[],
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo::default(),
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert!(ddl.ends_with(");\n"), "ddl: {ddl}");
        assert!(!ddl.contains("PARTITION BY"));
    }

    #[test]
    fn postgres_table_ddl_appends_opclass_to_expression_index_key() {
        // The per-column `pg_get_indexdef(indexrelid, colno, pretty)` returns only the
        // bare expression (PostgreSQL sets `attrsOnly = (colno != 0)`, so the opclass
        // block is skipped — see `ruleutils.c`). The opclass is read separately from
        // `indclass` into `column_opclasses`, so table DDL must append it to an
        // expression key just like a real column.
        let id = column("id", "integer");
        let indexes = vec![db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "users_lower_email_trgm_idx".to_string(),
            columns: vec!["lower(email)".to_string()],
            is_unique: false,
            is_primary: false,
            filter: None,
            index_type: Some("gin".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: vec![true],
            column_opclasses: vec![Some("gin_trgm_ops".to_string())],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        }];

        let ddl = render_postgres_table_ddl("public", "users", &[id], &indexes, &[], None);

        assert!(
            ddl.contains("USING gin (lower(email) gin_trgm_ops)"),
            "expected expression key with appended opclass, got: {ddl}"
        );
    }

    #[test]
    fn postgres_table_ddl_preserves_btree_key_order_and_nulls_position() {
        let id = column("id", "bigint");
        let indexes = vec![db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "users_id_order_idx".to_string(),
            columns: vec!["id".to_string(), "id".to_string()],
            is_unique: false,
            is_primary: false,
            filter: None,
            index_type: Some("btree".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: vec![false, false],
            column_opclasses: vec![None, None],
            key_options: vec![0, 3],
            constraint_backed: false,
            primary_key_constraint_name: None,
        }];

        let ddl = render_postgres_table_ddl("public", "users", &[id], &indexes, &[], None);

        assert!(
            ddl.contains("USING btree (\"id\" ASC NULLS LAST, \"id\" DESC NULLS FIRST)"),
            "expected per-key ordering and NULLS placement, got: {ddl}"
        );
    }

    fn postgres_primary_index(keys: &[&str]) -> db::IndexInfo {
        db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "psckdmx_pkey".to_string(),
            columns: keys.iter().map(|key| (*key).to_string()).collect(),
            is_unique: true,
            is_primary: true,
            filter: None,
            index_type: Some("btree".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: Vec::new(),
            key_options: Vec::new(),
            constraint_backed: true,
            primary_key_constraint_name: None,
        }
    }

    fn postgres_primary_key_columns() -> Vec<db::ColumnInfo> {
        let mut columns = vec![
            column("id", "integer"),
            column("bh", "character varying"),
            column("from_store_no", "character varying"),
        ];
        for column in &mut columns {
            column.is_primary_key = true;
            column.is_nullable = false;
        }
        columns[0].extra = Some("serial".to_string());
        columns[0].column_default = Some("nextval('psckdmx_id_seq'::regclass)".to_string());
        columns
    }

    fn postgres_ddl_tree_node(oid: i64, table: &str) -> db::postgres::PostgresPartitionTreeNode {
        db::postgres::PostgresPartitionTreeNode {
            oid,
            schema: "public".to_string(),
            table: table.to_string(),
            parent_oid: None,
            parent_schema: None,
            parent_table: None,
            partition_info: db::postgres::PostgresTablePartitionInfo::default(),
        }
    }

    // Exercise the batched tree renderer used by pg_ddl_with_partitions / View DDL.
    fn postgres_render_test_tree(
        nodes: &[db::postgres::PostgresPartitionTreeNode],
        columns: &HashMap<i64, Vec<db::ColumnInfo>>,
        indexes: &HashMap<i64, Vec<db::IndexInfo>>,
        local_objects: &HashMap<i64, db::postgres::PostgresTablePartitionLocalObjects>,
    ) -> String {
        let mut children = HashMap::<_, Vec<_>>::new();
        for node in nodes {
            if let Some(parent) = node.parent_oid {
                children.entry(parent).or_default().push(node);
            }
        }
        let mut ddl = String::new();
        render_postgres_partition_tree_node(
            &nodes[0],
            &children,
            columns,
            indexes,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            local_objects,
            &mut ddl,
        );
        ddl
    }

    #[test]
    fn postgres_partition_tree_ddl_preserves_unique_constraint_without_duplicating_its_index() {
        let mut index = postgres_primary_index(&["tenant", "login"]);
        index.is_primary = false;
        index.name = "uq_login".to_string();
        let mut local = db::postgres::PostgresTablePartitionLocalObjects::default();
        local.unique_constraints.insert(index.name.clone());
        local
            .unique_constraint_definitions
            .insert(index.name.clone(), "UNIQUE (tenant, login) DEFERRABLE INITIALLY DEFERRED".to_string());
        let ddl = postgres_render_test_tree(
            &[postgres_ddl_tree_node(1, "accounts")],
            &HashMap::from([(1, vec![column("tenant", "integer"), column("login", "text")])]),
            &HashMap::from([(1, vec![index])]),
            &HashMap::from([(1, local)]),
        );
        assert!(ddl.contains(r#"CONSTRAINT "uq_login" UNIQUE (tenant, login) DEFERRABLE INITIALLY DEFERRED"#), "{ddl}");
        assert_eq!(ddl.matches("uq_login").count(), 1, "{ddl}");
    }

    #[test]
    fn postgres_partition_tree_ddl_preserves_primary_key_order() {
        for partition_key in [None, Some("LIST (from_store_no)")] {
            for (keys, expected) in [
                (["from_store_no", "bh", "id"], "PRIMARY KEY (\"from_store_no\", \"bh\", \"id\")"),
                (["bh", "from_store_no", "id"], "PRIMARY KEY (\"bh\", \"from_store_no\", \"id\")"),
            ] {
                let mut root = postgres_ddl_tree_node(1, "psckdmx");
                root.partition_info.key = partition_key.map(str::to_string);
                let ddl = postgres_render_test_tree(
                    &[root],
                    &HashMap::from([(1, postgres_primary_key_columns())]),
                    &HashMap::from([(1, vec![postgres_primary_index(&keys)])]),
                    &HashMap::new(),
                );
                assert!(ddl.contains(expected), "ddl: {ddl}");
                assert!(
                    ddl.starts_with(concat!(
                        "CREATE TABLE \"public\".\"psckdmx\" (\n",
                        "  \"id\" serial NOT NULL,\n",
                        "  \"bh\" character varying NOT NULL,\n",
                        "  \"from_store_no\" character varying NOT NULL,\n",
                    )),
                    "physical columns changed: {ddl}"
                );
                assert!(!ddl.contains("nextval"), "serial default duplicated: {ddl}");
                assert_eq!(ddl.contains("PARTITION BY LIST (from_store_no)"), partition_key.is_some());
                assert_eq!(ddl.matches("PRIMARY KEY").count(), 1);
                assert!(!ddl.contains("CREATE UNIQUE INDEX"), "primary index duplicated: {ddl}");
            }
        }
    }

    #[test]
    fn postgres_partition_tree_ddl_preserves_nested_primary_key_locality() {
        let mut root = postgres_ddl_tree_node(1, "psckdmx");
        root.partition_info.key = Some("LIST (from_store_no)".to_string());
        let mut child = postgres_ddl_tree_node(2, "psckdmx_store");
        child.parent_oid = Some(1);
        child.partition_info = db::postgres::PostgresTablePartitionInfo {
            is_partition: true,
            parent_schema: Some("public".to_string()),
            parent_table: Some(root.table.clone()),
            bound: Some("FOR VALUES IN ('store')".to_string()),
            key: Some("HASH (bh)".to_string()),
            ..Default::default()
        };
        let mut leaf = postgres_ddl_tree_node(3, "psckdmx_store_0");
        leaf.parent_oid = Some(2);
        leaf.partition_info = db::postgres::PostgresTablePartitionInfo {
            is_partition: true,
            parent_schema: Some("public".to_string()),
            parent_table: Some(child.table.clone()),
            bound: Some("FOR VALUES WITH (modulus 2, remainder 0)".to_string()),
            ..Default::default()
        };
        let nodes = [root, child, leaf];
        let mut columns = (1..=3).map(|oid| (oid, postgres_primary_key_columns())).collect::<HashMap<_, _>>();
        let mut indexes = (1..=3)
            .map(|oid| (oid, vec![postgres_primary_index(&["bh", "from_store_no", "id"])]))
            .collect::<HashMap<_, _>>();
        let mut local_objects = HashMap::new();
        for local_child_key in [false, true] {
            if local_child_key {
                // A parent without a PK can have a partition with its own PK;
                // the grandchild inherits that constraint.
                for column in columns.get_mut(&1).unwrap() {
                    column.is_primary_key = false;
                }
                indexes.remove(&1);
                local_objects.insert(
                    2,
                    db::postgres::PostgresTablePartitionLocalObjects { has_primary_key: true, ..Default::default() },
                );
            }
            let ddl = postgres_render_test_tree(&nodes, &columns, &indexes, &local_objects);
            let statements = ddl.split("\n\n").collect::<Vec<_>>();
            assert_eq!(statements.len(), 3, "ddl: {ddl}");
            assert_eq!(ddl.matches("PRIMARY KEY (\"bh\", \"from_store_no\", \"id\")").count(), 1, "ddl: {ddl}");
            assert_eq!(statements[0].contains("PRIMARY KEY"), !local_child_key);
            assert_eq!(statements[1].contains("PRIMARY KEY"), local_child_key);
            assert!(!statements[2].contains("PRIMARY KEY"));
            assert!(statements[1]
                .starts_with("CREATE TABLE \"public\".\"psckdmx_store\" PARTITION OF \"public\".\"psckdmx\""));
            assert!(statements[1].contains("FOR VALUES IN ('store') PARTITION BY HASH (bh);"));
            assert!(statements[2]
                .contains("PARTITION OF \"public\".\"psckdmx_store\" FOR VALUES WITH (modulus 2, remainder 0);"));
            assert_eq!(ddl.matches("\"id\" serial NOT NULL").count(), 1);

            // View DDL can also start at a partition whose parent is outside the tree.
            let subtree = postgres_render_test_tree(&nodes[1..], &columns, &indexes, &local_objects);
            assert_eq!(subtree.matches("PRIMARY KEY").count(), usize::from(local_child_key));
        }
    }

    #[test]
    fn postgres_partition_tree_ddl_primary_key_excludes_include_and_quotes_names() {
        let mut root = postgres_ddl_tree_node(1, "Order\"Lines");
        root.schema = "Sales".to_string();
        let mut columns = vec![column("Id", "integer"), column("Store\"No", "text"), column("payload", "text")];
        columns[0].is_primary_key = true;
        columns[1].is_primary_key = true;
        columns[2].column_default = Some("'unchanged'::text".to_string());
        let mut primary = postgres_primary_index(&["Store\"No", "Id"]);
        primary.included_columns = Some(vec!["payload".to_string()]);
        let mut unique = postgres_primary_index(&["Id", "Store\"No"]);
        unique.name = "other_unique".to_string();
        unique.is_primary = false;
        unique.constraint_backed = false;
        let ddl = postgres_render_test_tree(
            &[root],
            &HashMap::from([(1, columns)]),
            &HashMap::from([(1, vec![unique, primary])]),
            &HashMap::new(),
        );
        assert!(ddl.contains("PRIMARY KEY (\"Store\"\"No\", \"Id\")"), "ddl: {ddl}");
        assert!(ddl.contains("\"payload\" text DEFAULT 'unchanged'::text"));
        assert!(ddl.contains("CREATE UNIQUE INDEX \"other_unique\" ON \"Sales\".\"Order\"\"Lines\" USING btree (\"Id\", \"Store\"\"No\");"));
    }

    #[test]
    fn postgres_partition_tree_ddl_primary_key_metadata_fallback() {
        let mut unique = postgres_primary_index(&["bh", "id"]);
        unique.is_primary = false;
        unique.constraint_backed = false;
        for indexes in [vec![], vec![postgres_primary_index(&[])], vec![unique.clone()]] {
            let ddl = postgres_render_test_tree(
                &[postgres_ddl_tree_node(1, "psckdmx")],
                &HashMap::from([(1, postgres_primary_key_columns())]),
                &HashMap::from([(1, indexes)]),
                &HashMap::new(),
            );
            assert!(ddl.contains("PRIMARY KEY (\"id\", \"bh\", \"from_store_no\")"), "ddl: {ddl}");
        }
        for has_key in [false, true] {
            let mut id = column("id", "integer");
            id.is_primary_key = has_key;
            for indexes in [vec![], if has_key { vec![postgres_primary_index(&["id"])] } else { vec![unique.clone()] }]
            {
                let ddl = postgres_render_test_tree(
                    &[postgres_ddl_tree_node(1, "psckdmx")],
                    &HashMap::from([(1, vec![id.clone()])]),
                    &HashMap::from([(1, indexes)]),
                    &HashMap::new(),
                );
                assert_eq!(ddl.contains("PRIMARY KEY (\"id\")"), has_key, "ddl: {ddl}");
            }
        }
    }

    #[tokio::test]
    async fn postgres_partition_tree_ddl_propagates_metadata_errors() {
        // No host/user is configured, so checkout fails without contacting a
        // database. Metadata failures must not produce a successful empty DDL.
        let manager = deadpool_postgres::Manager::new(tokio_postgres::Config::new(), tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager)
            .runtime(deadpool_postgres::Runtime::Tokio1)
            .max_size(1)
            .build()
            .unwrap();
        let error = pg_ddl_with_partitions(&pool, "public", "psckdmx").await.unwrap_err();
        assert!(!error.is_empty());
    }

    #[test]
    fn postgres_table_ddl_renders_partition_children_and_subpartitions() {
        let mut id = column("id", "integer");
        id.is_primary_key = true;
        let indexes = vec![db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "events_payload_idx".to_string(),
            columns: vec!["payload".to_string()],
            is_unique: false,
            is_primary: false,
            filter: None,
            index_type: Some("btree".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        }];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            is_partition: true,
            parent_schema: Some("public".to_string()),
            parent_table: Some("events".to_string()),
            bound: Some("FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')".to_string()),
            key: Some("HASH (payload)".to_string()),
            ..Default::default()
        };
        let partition_local_objects = db::postgres::PostgresTablePartitionLocalObjects {
            has_primary_key: true,
            foreign_keys: BTreeSet::new(),
            indexes: BTreeSet::from(["events_payload_idx".to_string()]),
            ..Default::default()
        };

        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_2026",
            &[id, column("payload", "text")],
            &indexes,
            &[],
            &[],
            None,
            &partition_info,
            &partition_local_objects,
        );

        assert!(ddl.starts_with(
            "CREATE TABLE \"public\".\"events_2026\" PARTITION OF \"public\".\"events\" (\n  PRIMARY KEY (\"id\")\n)"
        ));
        assert!(ddl.contains("FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') PARTITION BY HASH (payload);"));
        assert!(ddl.contains("CREATE INDEX \"events_payload_idx\""));
        assert!(!ddl.contains("\"payload\" text"));
    }

    #[test]
    fn postgres_partition_ddl_preserves_local_unique_without_local_primary_key() {
        let indexes = vec![db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "events_2026_code_key".to_string(),
            columns: vec!["code".to_string()],
            is_unique: true,
            is_primary: false,
            filter: None,
            index_type: Some("btree".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: Vec::new(),
            key_options: Vec::new(),
            constraint_backed: true,
            primary_key_constraint_name: None,
        }];
        let constraints = vec![db::ConstraintInfo {
            name: "events_2026_code_key".to_string(),
            constraint_type: "UNIQUE".to_string(),
            definition: "UNIQUE (code)".to_string(),
            columns: vec!["code".to_string()],
            ref_schema: None,
            ref_table: None,
            ref_columns: Vec::new(),
            match_type: None,
            on_update: None,
            on_delete: None,
            deferrable: Some(false),
            initially_deferred: Some(false),
            enabled: Some(true),
            valid: Some(true),
            oracle_metadata: None,
        }];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            is_partition: true,
            parent_schema: Some("public".to_string()),
            parent_table: Some("events".to_string()),
            bound: Some("DEFAULT".to_string()),
            ..Default::default()
        };
        let partition_local_objects = db::postgres::PostgresTablePartitionLocalObjects {
            unique_constraints: BTreeSet::from(["events_2026_code_key".to_string()]),
            indexes: BTreeSet::from(["events_2026_code_key".to_string()]),
            ..Default::default()
        };

        let ddl = render_postgres_table_ddl_with_constraints_and_partition_info(
            "public",
            "events_2026",
            &[column("code", "text")],
            &indexes,
            &[],
            &constraints,
            &[],
            None,
            &partition_info,
            &partition_local_objects,
        );

        assert!(ddl.contains("CONSTRAINT \"events_2026_code_key\" UNIQUE (code)"), "ddl: {ddl}");
        assert!(!ddl.contains("CREATE UNIQUE INDEX"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_partition_ddl_skips_inherited_constraints_and_indexes() {
        let mut id = column("id", "integer");
        id.is_primary_key = true;
        let indexes = vec![db::IndexInfo {
            owner: None,
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            name: "events_2026_pkey".to_string(),
            columns: vec!["id".to_string()],
            is_unique: true,
            is_primary: true,
            filter: None,
            index_type: Some("btree".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            column_opclasses: vec![],
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        }];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            is_partition: true,
            parent_schema: Some("public".to_string()),
            parent_table: Some("events".to_string()),
            bound: Some("DEFAULT".to_string()),
            key: None,
            ..Default::default()
        };

        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_default",
            &[id],
            &indexes,
            &[],
            &[],
            None,
            &partition_info,
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert_eq!(ddl, "CREATE TABLE \"public\".\"events_default\" PARTITION OF \"public\".\"events\" DEFAULT;\n");
    }

    #[test]
    fn postgres_table_ddl_renders_column_collations() {
        let mut key = column("sort_key", "character varying(10)");
        key.collation = Some("\"C\"".into());
        key.is_nullable = false;
        key.column_default = Some("'a'".into());
        let mut generated = column("label", "text");
        generated.collation = Some("\"sort.rules\".\"sort\"\"order\"".into());
        generated.extra = Some("generated always as (sort_key) stored".into());

        let ddl = render_postgres_table_ddl("public", "t", &[key, generated, column("plain", "text")], &[], &[], None);
        assert!(ddl.contains("\"sort_key\" character varying(10) COLLATE \"C\" NOT NULL DEFAULT 'a'"), "{ddl}");
        assert!(ddl.contains("\"label\" text COLLATE \"sort.rules\".\"sort\"\"order\" generated always as"), "{ddl}");
        assert_eq!(ddl.matches(" COLLATE ").count(), 2);
    }

    #[test]
    fn postgres_table_ddl_renders_check_constraints_for_ordinary_tables() {
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "users",
            &[column("age", "integer")],
            &[],
            &[],
            &[("users_age_check".to_string(), "CHECK (age >= 0)".to_string())],
            None,
            &db::postgres::PostgresTablePartitionInfo::default(),
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert!(ddl.contains("CONSTRAINT \"users_age_check\" CHECK (age >= 0)"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_partition_ddl_only_renders_local_check_constraints() {
        let mut partition_local_objects = db::postgres::PostgresTablePartitionLocalObjects::default();
        partition_local_objects.check_constraints.insert("child_only_check".to_string());

        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_2026",
            &[column("payload", "text")],
            &[],
            &[],
            &[
                ("parent_check".to_string(), "CHECK (payload IS NOT NULL)".to_string()),
                ("child_only_check".to_string(), "CHECK (payload <> '')".to_string()),
            ],
            None,
            &db::postgres::PostgresTablePartitionInfo {
                is_partition: true,
                parent_schema: Some("public".to_string()),
                parent_table: Some("events".to_string()),
                bound: Some("DEFAULT".to_string()),
                ..Default::default()
            },
            &partition_local_objects,
        );

        assert!(ddl.contains("CONSTRAINT \"child_only_check\" CHECK (payload <> '')"), "ddl: {ddl}");
        assert!(!ddl.contains("parent_check"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_partition_ddl_overrides_local_column_default() {
        let mut status = column("status", "text");
        status.column_default = Some("'archived'::text".to_string());
        let mut partition_local_objects = db::postgres::PostgresTablePartitionLocalObjects::default();
        partition_local_objects
            .column_defaults
            .insert("status".to_string(), db::postgres::PostgresColumnDefaultState::Overridden);

        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_2026",
            &[status],
            &[],
            &[],
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo {
                is_partition: true,
                parent_schema: Some("public".to_string()),
                parent_table: Some("events".to_string()),
                bound: Some("DEFAULT".to_string()),
                ..Default::default()
            },
            &partition_local_objects,
        );

        assert!(ddl.contains("\"status\" WITH OPTIONS DEFAULT 'archived'::text"), "ddl: {ddl}");
        // The partition's own column list is otherwise omitted (inherited
        // from the parent), so a plain (non-override) column declaration
        // must not appear alongside the WITH OPTIONS clause.
        assert!(!ddl.contains("\"status\" text"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_partition_ddl_emits_drop_default_for_locally_dropped_column() {
        // A partition that ran `ALTER TABLE ONLY child ALTER COLUMN status
        // DROP DEFAULT` has no default of its own to report here — the
        // column's `column_default` is `None`, distinct from the
        // "overridden" case (which has its own, different, Some value).
        let status = column("status", "text");
        let mut partition_local_objects = db::postgres::PostgresTablePartitionLocalObjects::default();
        partition_local_objects
            .column_defaults
            .insert("status".to_string(), db::postgres::PostgresColumnDefaultState::Dropped);

        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_2026",
            &[status],
            &[],
            &[],
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo {
                is_partition: true,
                parent_schema: Some("public".to_string()),
                parent_table: Some("events".to_string()),
                bound: Some("DEFAULT".to_string()),
                ..Default::default()
            },
            &partition_local_objects,
        );

        assert!(
            ddl.contains("ALTER TABLE ONLY \"public\".\"events_2026\" ALTER COLUMN \"status\" DROP DEFAULT;"),
            "ddl: {ddl}"
        );
        assert!(!ddl.contains("WITH OPTIONS DEFAULT"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_renders_foreign_table_with_server_and_options() {
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "remote_users",
            &[column("id", "integer")],
            &[],
            &[],
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo {
                is_foreign: true,
                foreign_server: Some("loopback".to_string()),
                foreign_options: vec![("schema_name".to_string(), "public".to_string())],
                ..Default::default()
            },
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert!(ddl.starts_with("CREATE FOREIGN TABLE \"public\".\"remote_users\""), "ddl: {ddl}");
        assert!(ddl.contains("SERVER \"loopback\""), "ddl: {ddl}");
        assert!(ddl.contains("OPTIONS (\"schema_name\" 'public')"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_partition_ddl_uses_foreign_table_syntax_for_foreign_partitions() {
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "events_remote",
            &[column("id", "integer")],
            &[],
            &[],
            &[],
            None,
            &db::postgres::PostgresTablePartitionInfo {
                is_partition: true,
                parent_schema: Some("public".to_string()),
                parent_table: Some("events".to_string()),
                bound: Some("FOR VALUES FROM ('2027-01-01') TO ('2028-01-01')".to_string()),
                is_foreign: true,
                foreign_server: Some("loopback".to_string()),
                ..Default::default()
            },
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );

        assert!(ddl.starts_with("CREATE FOREIGN TABLE \"public\".\"events_remote\" PARTITION OF"), "ddl: {ddl}");
        assert!(ddl.contains("SERVER \"loopback\""), "ddl: {ddl}");
        assert!(!ddl.contains("CREATE TABLE \"public\".\"events_remote\""), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_emits_inherits_for_traditional_child() {
        // A traditional-inheritance child is neither a declarative partition
        // nor a foreign table: it renders as a plain `CREATE TABLE` with an
        // `INHERITS (parent...)` clause so the dependency survives a structure
        // transfer (issue #10803).
        let columns = vec![column("id", "integer"), column("name", "text")];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            inherits_parents: vec![db::postgres::PostgresInheritsParent {
                schema: "public".to_string(),
                table: "person".to_string(),
            }],
            ..Default::default()
        };
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "employee",
            &columns,
            &[],
            &[],
            &[],
            None,
            &partition_info,
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );
        assert!(ddl.contains("CREATE TABLE \"public\".\"employee\""), "ddl: {ddl}");
        assert!(ddl.contains(" INHERITS (\"public\".\"person\")"), "ddl: {ddl}");
        assert!(!ddl.contains("PARTITION OF"), "ddl: {ddl}");
        assert!(!ddl.contains("PARTITION BY"), "ddl: {ddl}");
        // The clause sits between the column list and the closing semicolon.
        let head = ddl.find("CREATE TABLE").unwrap();
        let inherits = ddl.find("INHERITS").unwrap();
        let semi = ddl.rfind(';').unwrap();
        assert!(head < inherits && inherits < semi, "INHERITS must follow columns and precede ';': {ddl}");
    }

    #[test]
    fn postgres_table_ddl_emits_inherits_with_multiple_parents() {
        let columns = vec![column("id", "integer")];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            inherits_parents: vec![
                db::postgres::PostgresInheritsParent { schema: "public".to_string(), table: "p1".to_string() },
                db::postgres::PostgresInheritsParent { schema: "public".to_string(), table: "p2".to_string() },
            ],
            ..Default::default()
        };
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "child",
            &columns,
            &[],
            &[],
            &[],
            None,
            &partition_info,
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );
        assert!(ddl.contains(" INHERITS (\"public\".\"p1\", \"public\".\"p2\")"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_emits_inherits_with_cross_schema_parent() {
        // Cross-schema ancestry: the parent lives in a different schema, so
        // the `INHERITS` clause must schema-qualify it (issue #10803).
        let columns = vec![column("id", "integer")];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            inherits_parents: vec![db::postgres::PostgresInheritsParent {
                schema: "archive".to_string(),
                table: "person".to_string(),
            }],
            ..Default::default()
        };
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "employee",
            &columns,
            &[],
            &[],
            &[],
            None,
            &partition_info,
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );
        assert!(ddl.contains(" INHERITS (\"archive\".\"person\")"), "ddl: {ddl}");
        assert!(ddl.contains("CREATE TABLE \"public\".\"employee\""), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_skips_inherits_for_foreign_table() {
        // A foreign table never takes `INHERITS` (PostgreSQL rejects it); even
        // if inherits_parents were populated, the clause is suppressed.
        let columns = vec![column("id", "integer")];
        let partition_info = db::postgres::PostgresTablePartitionInfo {
            is_foreign: true,
            foreign_server: Some("loopback".to_string()),
            inherits_parents: vec![db::postgres::PostgresInheritsParent {
                schema: "public".to_string(),
                table: "person".to_string(),
            }],
            ..Default::default()
        };
        let ddl = render_postgres_table_ddl_with_partition_info(
            "public",
            "remote_emp",
            &columns,
            &[],
            &[],
            &[],
            None,
            &partition_info,
            &db::postgres::PostgresTablePartitionLocalObjects::default(),
        );
        assert!(ddl.starts_with("CREATE FOREIGN TABLE"), "ddl: {ddl}");
        assert!(!ddl.contains("INHERITS"), "ddl: {ddl}");
    }

    #[test]
    fn postgres_table_ddl_keeps_composite_foreign_key_together() {
        let columns = vec![column("a", "integer"), column("b", "integer"), column("c", "integer")];
        let foreign_keys = vec![
            db::ForeignKeyInfo {
                name: "aaa_1".to_string(),
                column: "a".to_string(),
                ref_schema: Some("public".to_string()),
                ref_table: "aaa_2".to_string(),
                ref_column: "a".to_string(),
                on_update: None,
                on_delete: None,
            },
            db::ForeignKeyInfo {
                name: "aaa_1".to_string(),
                column: "b".to_string(),
                ref_schema: Some("public".to_string()),
                ref_table: "aaa_2".to_string(),
                ref_column: "b".to_string(),
                on_update: None,
                on_delete: None,
            },
            db::ForeignKeyInfo {
                name: "aaa_1".to_string(),
                column: "c".to_string(),
                ref_schema: Some("public".to_string()),
                ref_table: "aaa_2".to_string(),
                ref_column: "c".to_string(),
                on_update: None,
                on_delete: None,
            },
        ];

        let ddl = render_postgres_table_ddl("public", "aaa_1", &columns, &[], &foreign_keys, None);

        assert!(ddl.contains(
            "CONSTRAINT \"aaa_1\" FOREIGN KEY (\"a\", \"b\", \"c\") REFERENCES \"public\".\"aaa_2\"(\"a\", \"b\", \"c\")"
        ));
        assert_eq!(ddl.matches("CONSTRAINT \"aaa_1\" FOREIGN KEY").count(), 1);
    }

    #[test]
    fn postgres_table_ddl_preserves_foreign_key_actions_without_native_definition() {
        let foreign_key = db::ForeignKeyInfo {
            name: "fk_parent".to_string(),
            column: "parent_id".to_string(),
            ref_schema: Some("other".to_string()),
            ref_table: "parent".to_string(),
            ref_column: "id".to_string(),
            on_update: Some("RESTRICT".to_string()),
            on_delete: Some("CASCADE".to_string()),
        };
        let ddl = render_postgres_table_ddl("public", "child", &[], &[], &[foreign_key], None);
        assert!(
            ddl.contains("REFERENCES \"other\".\"parent\"(\"id\") ON UPDATE RESTRICT ON DELETE CASCADE"),
            "ddl: {ddl}"
        );
    }

    #[test]
    fn postgres_table_ddl_appends_trigger_definitions() {
        let ddl = append_postgres_trigger_definitions(
            render_postgres_table_ddl("public", "users", &[column("id", "integer")], &[], &[], None),
            &[r#"CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON "public"."users" FOR EACH ROW EXECUTE FUNCTION set_updated_at()"#
                .to_string()],
        );

        assert!(ddl.contains("CREATE TABLE \"public\".\"users\""));
        assert!(ddl.contains(
            "\n\nCREATE TRIGGER users_set_updated_at BEFORE UPDATE ON \"public\".\"users\" FOR EACH ROW EXECUTE FUNCTION set_updated_at();"
        ));
    }

    #[test]
    fn postgres_table_ddl_does_not_duplicate_trigger_statement_terminators() {
        let ddl = append_postgres_trigger_definitions(
            render_postgres_table_ddl("public", "users", &[column("id", "integer")], &[], &[], None),
            &[r#"CREATE TRIGGER users_audit AFTER INSERT ON "public"."users" FOR EACH ROW EXECUTE FUNCTION audit_user();"#.to_string()],
        );

        assert!(!ddl.contains("audit_user();;"), "ddl: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_renders_computed_columns_with_their_definition() {
        let mut columns = vec![column("id", "nvarchar(100)"), column("code", "binary(32)")];
        columns[1].is_nullable = false;
        columns[1].extra = Some("computed".to_string());
        let computed = HashMap::from([(
            "code".to_string(),
            "AS (CONVERT([binary](32),hashbytes('SHA2_256',[id]))) PERSISTED".to_string(),
        )]);

        let ddl = render_sqlserver_table_ddl_with_computed("dbo", "authorization", &columns, &computed, &[], &[], None);

        assert!(
            ddl.contains("\n  [code] AS (CONVERT([binary](32),hashbytes('SHA2_256',[id]))) PERSISTED NOT NULL"),
            "computed column keeps its definition: {ddl}"
        );
        // The derived result type must not be rendered as a storable column.
        assert!(!ddl.contains("[code] binary(32)"), "derived result type must be dropped: {ddl}");
        assert!(ddl.contains("[id] nvarchar(100)"), "plain columns are unchanged: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_ignores_computed_clauses_for_other_columns() {
        let columns = vec![column("id", "int")];
        let computed = HashMap::from([("other".to_string(), "AS (1)".to_string())]);

        let ddl = render_sqlserver_table_ddl_with_computed("dbo", "users", &columns, &computed, &[], &[], None);

        assert_eq!(ddl, render_sqlserver_table_ddl("dbo", "users", &columns, &[], &[], None));
        assert!(ddl.contains("[id] int"), "ddl: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_skips_blank_computed_clauses() {
        let mut columns = vec![column("code", "binary(32)")];
        columns[0].is_nullable = false;
        let computed = HashMap::from([("code".to_string(), "   ".to_string())]);

        let ddl = render_sqlserver_table_ddl_with_computed("dbo", "users", &columns, &computed, &[], &[], None);

        assert!(ddl.contains("[code] binary(32) NOT NULL"), "blank clause falls back to the type: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_includes_column_comments() {
        let mut display_name = column("display]name", "nvarchar(100)");
        display_name.comment = Some("User's display name".to_string());
        let columns = vec![display_name];

        let ddl = render_sqlserver_table_ddl("dbo", "users", &columns, &[], &[], None);

        assert!(ddl.contains("CREATE TABLE [dbo].[users] (\n  [display]]name] nvarchar(100)\n);"));
        assert!(ddl.contains(
            "EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'User''s display name', @level0type=N'SCHEMA', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'users', @level2type=N'COLUMN', @level2name=N'display]name';"
        ));
    }

    #[test]
    fn sqlserver_table_ddl_includes_table_comment() {
        let columns = vec![column("id", "int")];

        let ddl = render_sqlserver_table_ddl("dbo", "users", &columns, &[], &[], Some("User table"));

        assert!(ddl.contains(
            "EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'User table', @level0type=N'SCHEMA', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'users';"
        ));
    }

    #[test]
    fn sqlserver_table_ddl_omits_table_comment_when_empty() {
        let columns = vec![column("id", "int")];

        let ddl = render_sqlserver_table_ddl("dbo", "users", &columns, &[], &[], Some(""));

        assert!(!ddl.contains("MS_Description"));
    }

    #[test]
    fn sqlserver_table_ddl_preserves_table_comment_whitespace() {
        let columns = vec![column("id", "int")];

        let ddl = render_sqlserver_table_ddl("dbo", "users", &columns, &[], &[], Some("  User table  "));

        assert!(ddl.contains("@value=N'  User table  '"));
    }

    #[test]
    fn sqlserver_table_ddl_renders_referential_actions_once_per_constraint() {
        let fk_with_actions = |name: &str, columns: &[(&str, &str)]| db::ForeignKeyInfo {
            name: name.to_string(),
            column: columns[0].0.to_string(),
            ref_schema: Some("dbo".to_string()),
            ref_table: "parent".to_string(),
            ref_column: columns[0].1.to_string(),
            on_update: Some("SET NULL".to_string()),
            on_delete: Some("CASCADE".to_string()),
        };
        let composite = [
            fk_with_actions("fk_pair", &[("a", "pa")]),
            db::ForeignKeyInfo {
                column: "b".to_string(),
                ref_column: "pb".to_string(),
                ..fk_with_actions("fk_pair", &[("a", "pa")])
            },
        ];
        let ddl = render_sqlserver_table_ddl("dbo", "child", &[column("a", "int")], &[], &composite, None);
        assert!(
            ddl.contains("REFERENCES [dbo].[parent]([pa], [pb]) ON DELETE CASCADE ON UPDATE SET NULL"),
            "actions once at constraint tail: {ddl}"
        );
        assert_eq!(ddl.matches("ON DELETE").count(), 1, "ddl: {ddl}");
        assert_eq!(ddl.matches("ON UPDATE").count(), 1, "ddl: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_qualifies_cross_schema_references() {
        let cross_schema = db::ForeignKeyInfo {
            name: "fk_other".to_string(),
            column: "ref_id".to_string(),
            ref_schema: Some("other".to_string()),
            ref_table: "target".to_string(),
            ref_column: "id".to_string(),
            on_update: Some("NO ACTION".to_string()),
            on_delete: None,
        };
        let ddl = render_sqlserver_table_ddl("dbo", "child", &[column("ref_id", "int")], &[], &[cross_schema], None);
        assert!(ddl.contains("REFERENCES [other].[target]([id])"), "cross-schema reference qualified: {ddl}");
        assert!(!ddl.contains("ON UPDATE"), "NO ACTION omitted: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_includes_identity_clause() {
        let mut id = column("FIDS", "int");
        id.is_nullable = false;
        id.is_primary_key = true;
        id.extra = Some("identity(1,1)".to_string());

        let ddl = render_sqlserver_table_ddl("dbo", "ZHLSBS", &[id], &[], &[], None);

        assert!(ddl.contains("[FIDS] int IDENTITY(1,1) NOT NULL"), "ddl: {ddl}");
    }

    #[test]
    fn sqlserver_table_ddl_groups_composite_foreign_key_columns() {
        let fk = |name: &str, column: &str, ref_table: &str, ref_column: &str| db::ForeignKeyInfo {
            name: name.to_string(),
            column: column.to_string(),
            ref_schema: Some("dbo".to_string()),
            ref_table: ref_table.to_string(),
            ref_column: ref_column.to_string(),
            on_update: None,
            on_delete: None,
        };
        let fkeys = [
            fk("FK_TRIGGERS_JOB", "sched_name", "JOB_DETAILS", "sched_name"),
            fk("FK_TRIGGERS_JOB", "job_name", "JOB_DETAILS", "job_name"),
            fk("FK_TRIGGERS_JOB", "job_group", "JOB_DETAILS", "job_group"),
            fk("FK_TRIGGERS_CAL", "calendar_name", "CALENDARS", "calendar_name"),
        ];

        let ddl = render_sqlserver_table_ddl("dbo", "TRIGGERS", &[column("sched_name", "nvarchar")], &[], &fkeys, None);

        assert!(
            ddl.contains(
                "CONSTRAINT [FK_TRIGGERS_JOB] FOREIGN KEY ([sched_name], [job_name], [job_group]) REFERENCES [dbo].[JOB_DETAILS]([sched_name], [job_name], [job_group])"
            ),
            "ddl: {ddl}"
        );
        assert_eq!(ddl.matches("CONSTRAINT [FK_TRIGGERS_JOB]").count(), 1, "ddl: {ddl}");
        assert!(
            ddl.contains(
                "CONSTRAINT [FK_TRIGGERS_CAL] FOREIGN KEY ([calendar_name]) REFERENCES [dbo].[CALENDARS]([calendar_name])"
            ),
            "ddl: {ddl}"
        );
    }

    #[test]
    fn sqlserver_table_ddl_preserves_index_key_sort_direction() {
        let columns = vec![column("CustomerID", "int"), column("CreateDate", "datetime2")];
        let index = db::IndexInfo {
            owner: None,
            name: "IX_xxx_CustomerID_CreateDate".to_string(),
            columns: vec!["CustomerID".to_string(), "CreateDate".to_string()],
            is_unique: false,
            is_primary: false,
            filter: None,
            index_type: Some("NONCLUSTERED".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            key_directions: vec!["ASC".to_string(), "DESC".to_string()],
            visibility: None,
            key_metadata_complete: false,
            column_opclasses: Vec::new(),
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        };

        let ddl = render_sqlserver_table_ddl("dbo", "xxx", &columns, &[index], &[], None);

        assert!(
            ddl.contains("CREATE NONCLUSTERED INDEX [IX_xxx_CustomerID_CreateDate] ON [dbo].[xxx] ([CustomerID], [CreateDate] DESC);"),
            "ddl: {ddl}"
        );
    }

    #[test]
    fn sqlserver_table_ddl_omits_direction_when_key_directions_are_absent() {
        let columns = vec![column("CustomerID", "int"), column("CreateDate", "datetime2")];
        let index = db::IndexInfo {
            owner: None,
            name: "IX_plain".to_string(),
            columns: vec!["CustomerID".to_string(), "CreateDate".to_string()],
            is_unique: false,
            is_primary: false,
            filter: None,
            index_type: Some("NONCLUSTERED".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            key_directions: Vec::new(),
            visibility: None,
            key_metadata_complete: false,
            column_opclasses: Vec::new(),
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        };

        let ddl = render_sqlserver_table_ddl("dbo", "xxx", &columns, &[index], &[], None);

        assert!(
            ddl.contains("CREATE NONCLUSTERED INDEX [IX_plain] ON [dbo].[xxx] ([CustomerID], [CreateDate]);"),
            "ddl: {ddl}"
        );
    }

    #[test]
    fn sqlserver_table_ddl_preserves_primary_key_sort_direction() {
        let mut columns = vec![column("TenantID", "int"), column("OrderID", "int")];
        columns[0].is_primary_key = true;
        columns[1].is_primary_key = true;
        let primary = db::IndexInfo {
            owner: None,
            name: "PK_orders".to_string(),
            columns: vec!["TenantID".to_string(), "OrderID".to_string()],
            is_unique: true,
            is_primary: true,
            filter: None,
            index_type: Some("CLUSTERED".to_string()),
            included_columns: None,
            comment: None,
            key_is_expression: Vec::new(),
            key_directions: vec!["ASC".to_string(), "DESC".to_string()],
            visibility: None,
            key_metadata_complete: false,
            column_opclasses: Vec::new(),
            key_options: Vec::new(),
            constraint_backed: false,
            primary_key_constraint_name: None,
        };

        let ddl = render_sqlserver_table_ddl("dbo", "orders", &columns, &[primary], &[], None);

        assert!(ddl.contains("PRIMARY KEY ([TenantID], [OrderID] DESC)"), "ddl: {ddl}");
        assert_eq!(ddl.matches("CREATE ").count(), 1, "primary index stays in the constraint: {ddl}");
    }

    #[test]
    fn opengauss_table_ddl_uses_native_tabledef_function() {
        assert_eq!(
            opengauss_table_ddl_sql("tenant's schema", "active users"),
            "SELECT pg_get_tabledef('\"tenant''s schema\".\"active users\"')"
        );
    }

    #[test]
    fn opengauss_interval_partition_snapshot_targets_a_qualified_table() {
        let sql = opengauss_partition_snapshot_sql("App's", "a\\b", 20);
        assert!(sql.contains(r#"n.nspname = E'App''s' AND c.relname = E'a\\b'"#));
        assert!(sql.contains("p.parentid = c.oid AND p.parttype = 'p'"));
        assert!(sql.ends_with("LIMIT 20"));
    }

    #[test]
    fn opengauss_interval_partition_snapshot_quotes_catalog_values_in_comments() {
        let rows = vec![
            vec![serde_json::json!("sys_p1"), serde_json::json!("2024-07-01")],
            vec![serde_json::json!("p\"\r\nnext"), serde_json::json!("2024-08-01\nextra")],
        ];
        let output = render_opengauss_partition_snapshot(&rows, false);
        assert!(output.contains(r#"PARTITION "sys_p1" VALUES LESS THAN ('2024-07-01')"#));
        assert!(output.contains(r#"p"""#));
        assert!(output.lines().all(|line| line.starts_with("-- ")));
        assert!(render_opengauss_partition_snapshot(&[], false).is_empty());
    }

    #[test]
    fn opengauss_snapshot_sorts_temporal_keys_and_preserves_null_elements() {
        let sql = opengauss_partition_snapshot_sql("app", "orders", 20);
        assert!(sql.contains("a.attnum = ANY(pt.partkey)"));
        assert!(sql.contains("p.boundaries[1]::timestamptz"));
        assert!(sql.contains("p.boundaries[1]::timestamp END"));
        assert!(sql.contains("NULLS LAST, p.oid"));
        assert!(sql.contains("array_length(p.boundaries, 1) = 1 THEN COALESCE(p.boundaries[1], 'MAXVALUE')"));
        assert!(!sql.contains("array_to_string"));
    }

    #[test]
    fn opengauss_snapshot_labels_initial_partitions_and_renders_maxvalue() {
        let rows = vec![
            vec![serde_json::json!("p0"), serde_json::json!("2024-03-01")],
            vec![serde_json::json!("sys_p1"), serde_json::json!("2024-04-01 00:00:00+08")],
            vec![serde_json::json!("last"), serde_json::json!("MAXVALUE")],
        ];
        let output = render_opengauss_partition_snapshot(&rows, false);
        assert!(output.contains("-- 当前一级分区快照（含初始分区）"));
        assert!(output.contains(r#"PARTITION "sys_p1" VALUES LESS THAN ('2024-04-01 00:00:00+08')"#));
        assert!(output.ends_with(r#"PARTITION "last" VALUES LESS THAN (MAXVALUE)"#));
    }

    #[test]
    fn opengauss_snapshot_marks_and_excludes_rows_beyond_the_limit() {
        let limit = OPENGAUSS_PARTITION_SNAPSHOT_MAX_ROWS;
        let mut rows = vec![vec![serde_json::json!("p"), serde_json::json!("2024-07-01")]; limit];
        rows.push(vec![serde_json::json!("beyond_limit"), serde_json::json!("2024-08-01")]);

        let output = render_opengauss_partition_snapshot(&rows, false);
        assert!(output.contains(&format!("仅显示前 {limit} 个一级分区")));
        assert_eq!(output.lines().filter(|line| line.starts_with("-- PARTITION ")).count(), limit);
        assert!(!output.contains("beyond_limit"));

        let output = render_opengauss_partition_snapshot(&rows[..1], true);
        assert!(output.contains("仅显示前 1 个一级分区"));
    }

    #[test]
    fn opengauss_table_ddl_appends_trigger_definitions() {
        let ddl = append_opengauss_trigger_definitions(
            "CREATE TABLE \"public\".\"users\" (\n  \"id\" integer\n);".to_string(),
            &[r#"CREATE TRIGGER users_bi BEFORE INSERT ON "public"."users" FOR EACH ROW EXECUTE PROCEDURE fill_created_at()"#
                .to_string()],
        );

        assert!(ddl.contains("CREATE TABLE \"public\".\"users\""));
        assert!(ddl.contains(
            "\n\nCREATE TRIGGER users_bi BEFORE INSERT ON \"public\".\"users\" FOR EACH ROW EXECUTE PROCEDURE fill_created_at();"
        ));
    }

    #[test]
    fn opengauss_ddl_comment_normalization_escapes_unescaped_quotes() {
        // openGauss 6.x pg_get_tabledef concatenates the stored comment into
        // the COMMENT ON literal verbatim; embedded single quotes make the
        // statement invalid. Everything downstream (transfer table creation,
        // export, UI display) executes this DDL, so the quotes must be doubled.
        let ddl = concat!(
            "SET search_path = public;\n",
            "CREATE TABLE \"public\".\"dpms_doctor_surgery_record\" (\"del_flag\" char(1));\n",
            "COMMENT ON COLUMN \"public\".\"dpms_doctor_surgery_record\".\"del_flag\" IS '逻辑删除标志：'0'-未删除，'1'-已删除';"
        );

        assert_eq!(
            normalize_opengauss_table_ddl_comments(ddl),
            concat!(
                "SET search_path = public;\n",
                "CREATE TABLE \"public\".\"dpms_doctor_surgery_record\" (\"del_flag\" char(1));\n",
                "COMMENT ON COLUMN \"public\".\"dpms_doctor_surgery_record\".\"del_flag\" IS '逻辑删除标志：''0''-未删除，''1''-已删除';"
            )
        );
    }

    #[test]
    fn opengauss_ddl_comment_normalization_leaves_valid_ddl_unchanged() {
        let ddl = concat!(
            "SET search_path = public;\n",
            "CREATE TABLE \"public\".\"notes\" (\"body\" text DEFAULT 'O''Hara');\n",
            "COMMENT ON TABLE \"public\".\"notes\" IS 'owner''s note';\n",
            "GRANT SELECT ON TABLE \"public\".\"notes\" TO \"auditor's role\";"
        );

        assert_eq!(normalize_opengauss_table_ddl_comments(ddl), ddl);
    }

    #[test]
    fn opengauss_table_ddl_appends_missing_table_and_column_comments() {
        let ddl = "SET search_path = public;\nCREATE TABLE \"public\".\"orders\" (\n  \"id\" integer NOT NULL,\n  \"title\" varchar(64)\n)\nWITH (orientation=row, compression=no);";
        let mut id = column("id", "integer");
        id.is_nullable = false;
        id.is_primary_key = true;
        id.comment = Some("owner's 主键".to_string());
        let mut title = column("title", "varchar(64)");
        title.comment = Some("   ".to_string());
        let columns = vec![id, title];

        let enriched =
            append_opengauss_missing_comments_to_ddl(ddl, "public", "orders", Some("table's 订单表"), &columns);

        assert_eq!(
            enriched,
            format!(
                "{ddl}\nCOMMENT ON TABLE \"public\".\"orders\" IS 'table''s 订单表';\nCOMMENT ON COLUMN \"public\".\"orders\".\"id\" IS 'owner''s 主键';"
            )
        );
    }

    #[test]
    fn opengauss_table_ddl_does_not_duplicate_existing_or_inline_comments() {
        let with_comment_on = concat!(
            "SET search_path = public;\n",
            "CREATE TABLE \"public\".\"orders\" (\"id\" integer);\n",
            "COMMENT ON TABLE \"public\".\"orders\" IS '已有表注释';\n",
            "COMMENT ON COLUMN \"public\".\"orders\".\"id\" IS '已有列注释';"
        );
        let with_inline_comments = concat!(
            "CREATE TABLE \"public\".\"orders\" (\n",
            "  \"id\" integer COMMENT '内联列注释'\n",
            ") COMMENT = '内联表注释';"
        );
        let mut id = column("id", "integer");
        id.comment = Some("目录列注释".to_string());
        let columns = vec![id];

        assert_eq!(
            append_opengauss_missing_comments_to_ddl(with_comment_on, "public", "orders", Some("目录表注释"), &columns),
            with_comment_on
        );
        assert_eq!(
            append_opengauss_missing_comments_to_ddl(
                with_inline_comments,
                "public",
                "orders",
                Some("目录表注释"),
                &columns
            ),
            with_inline_comments
        );
    }

    #[test]
    fn opengauss_table_ddl_appends_only_the_missing_comment_kind_and_ignores_comment_literals() {
        let table_comment_only = concat!(
            "CREATE TABLE \"public\".\"notes\" (\n",
            "  comment text DEFAULT 'COMMENT ON COLUMN \"public\".\"notes\".\"comment\" IS ''fake'''\n",
            ");\n",
            "-- COMMENT ON COLUMN \"public\".\"notes\".\"comment\" IS 'commented out';\n",
            "COMMENT ON TABLE \"public\".\"notes\" IS '已有表注释';"
        );
        let mut col = column("comment", "text");
        col.comment = Some("真实列注释".to_string());
        let columns = vec![col];

        let enriched = append_opengauss_missing_comments_to_ddl(
            table_comment_only,
            "public",
            "notes",
            Some("不应重复的表注释"),
            &columns,
        );

        assert_eq!(enriched.matches("COMMENT ON TABLE").count(), 1, "{enriched}");
        assert!(
            enriched.ends_with("\nCOMMENT ON COLUMN \"public\".\"notes\".\"comment\" IS '真实列注释';"),
            "{enriched}"
        );
    }

    #[test]
    fn opengauss_table_ddl_merges_partial_column_comments_by_qualified_name() {
        let ddl = r#"SET search_path = "app.prod";
CREATE TABLE "app.prod"."Order" ("Case" numeric(5,2), "case" text, "a.b" text, "it""s" text)
WITH (orientation=row, compression=no);
COMMENT ON COLUMN "app.prod"."Order"."Case" IS 'keep';
COMMENT ON COLUMN "Order"."it""s" IS 'keep this too';
COMMENT ON COLUMN other."Order"."case" IS 'other schema';
COMMENT ON TABLE "app.prod".other IS 'other table';"#;
        let columns = ["Case", "case", "a.b", "it\"s"].map(|name| {
            let mut col = column(name, "text");
            col.comment = Some(format!("catalog {name}"));
            col
        });
        let result = append_opengauss_missing_comments_to_ddl(ddl, "app.prod", "Order", Some("orders"), &columns);
        assert_eq!(
            result,
            format!(
                r#"{ddl}
COMMENT ON TABLE "app.prod"."Order" IS 'orders';
COMMENT ON COLUMN "app.prod"."Order"."case" IS 'catalog case';
COMMENT ON COLUMN "app.prod"."Order"."a.b" IS 'catalog a.b';"#
            )
        );
    }

    #[test]
    fn opengauss_table_ddl_tracks_inline_comments_across_nested_defaults_and_quoted_identifiers() {
        let ddl = r#"CREATE TABLE IF NOT EXISTS `app`.`orders` (
  `my``key` numeric(8, 2) COMMENT 'first',
  `a.b` text DEFAULT 'COMMENT text',
  LABEL text COMMENT = 'third'
) COMMENT='orders';"#;
        let columns = ["my`key", "a.b", "label"].map(|name| {
            let mut col = column(name, "text");
            col.comment = Some("catalog".into());
            col
        });
        let result = append_opengauss_missing_comments_to_ddl(ddl, "app", "orders", Some("other"), &columns);
        assert_eq!(
            result,
            format!(
                r#"{ddl}
COMMENT ON COLUMN "app"."orders"."a.b" IS 'catalog';"#
            )
        );
    }

    #[test]
    fn opengauss_foreign_table_ddl_uses_foreign_table_comment_syntax_and_unqualified_fallback() {
        let foreign_ddl = "CREATE FOREIGN TABLE \"ext_orders\" (\n  \"id\" integer\n) SERVER fs_srv";
        let mut id = column("id", "integer");
        id.comment = Some("外表主键".to_string());
        let columns = vec![id];

        let enriched =
            append_opengauss_missing_comments_to_ddl(foreign_ddl, "", "ext_orders", Some("外部表说明"), &columns);

        assert_eq!(
            enriched,
            "CREATE FOREIGN TABLE \"ext_orders\" (\n  \"id\" integer\n) SERVER fs_srv;\nCOMMENT ON FOREIGN TABLE \"ext_orders\" IS '外部表说明';\nCOMMENT ON COLUMN \"ext_orders\".\"id\" IS '外表主键';"
        );
    }

    #[test]
    fn mysql_display_ddl_gets_statement_terminator() {
        let ddl = "CREATE TABLE `users` (\n  `id` int NOT NULL\n) ENGINE=InnoDB";

        assert_eq!(
            ensure_display_ddl_terminated(ddl.to_string()),
            "CREATE TABLE `users` (\n  `id` int NOT NULL\n) ENGINE=InnoDB;"
        );
    }

    #[test]
    fn mysql_display_ddl_does_not_duplicate_existing_terminator() {
        let ddl = "CREATE TABLE `users` (`id` int);\n";

        assert_eq!(ensure_display_ddl_terminated(ddl.to_string()), ddl);
    }

    #[test]
    fn mysql_display_ddl_repairs_double_encoded_comments() {
        let ddl = "CREATE TABLE `订单` (\n  `id` bigint COMMENT 'è®¢åID',\n  `reviewed_at` datetime COMMENT 'å®¡æ ¸æ¶é´'\n) COMMENT='订单表'";

        assert_eq!(
            normalize_mysql_display_ddl(ddl.to_string()),
            "CREATE TABLE `订单` (\n  `id` bigint COMMENT '订单ID',\n  `reviewed_at` datetime COMMENT '审核时间'\n) COMMENT='订单表';"
        );
    }

    #[test]
    fn mysql_display_ddl_preserves_valid_text() {
        let ddl = "CREATE TABLE `orders` (`id` bigint COMMENT '订单ID') ENGINE=InnoDB";

        assert_eq!(
            normalize_mysql_display_ddl(ddl.to_string()),
            "CREATE TABLE `orders` (`id` bigint COMMENT '订单ID') ENGINE=InnoDB;"
        );
    }

    #[test]
    fn mysql_display_ddl_only_repairs_comment_clauses() {
        let ddl = "CREATE TABLE `comment` (\n  `comment` varchar(64) DEFAULT 'è®¢åID',\n  `kind` enum('comment', 'å®¡æ ¸æ¶é´') COMMENT 'å®¡æ ¸æ¶é´'\n) /* COMMENT 'è®¢åID' */";

        assert_eq!(
            normalize_mysql_display_ddl(ddl.to_string()),
            "CREATE TABLE `comment` (\n  `comment` varchar(64) DEFAULT 'è®¢åID',\n  `kind` enum('comment', 'å®¡æ ¸æ¶é´') COMMENT '审核时间'\n) /* COMMENT 'è®¢åID' */;"
        );
    }

    #[test]
    fn mysql_display_ddl_preserves_unterminated_literals() {
        let ddl = "CREATE TABLE `orders` (`note` varchar(64) DEFAULT 'unfinished COMMENT 'è®¢åID'";

        assert_eq!(normalize_mysql_display_ddl(ddl.to_string()), format!("{ddl};"));
    }

    struct FakeMysqlDdlExecutor {
        selected_database: Option<&'static str>,
        outcomes: std::collections::VecDeque<Result<String, MysqlDdlQueryError>>,
        executed: Vec<String>,
    }

    impl MysqlDdlQueryExecutor for FakeMysqlDdlExecutor {
        fn targets_database(&self, database: &str) -> bool {
            self.selected_database == Some(database)
        }

        async fn execute_isolated(&mut self, database: &str, sql: &str) -> Result<String, MysqlDdlQueryError> {
            self.executed.push(format!("isolated:{database}"));
            self.execute(sql).await
        }

        async fn execute(&mut self, sql: &str) -> Result<String, MysqlDdlQueryError> {
            self.executed.push(sql.to_string());
            self.outcomes.pop_front().expect("test outcome for DDL query")
        }
    }

    fn mysql_server_error(code: u16, message: &str) -> MysqlDdlQueryError {
        MysqlDdlQueryError::Query(mysql_async::Error::Server(mysql_async::ServerError {
            code,
            message: message.to_string(),
            state: "HY000".to_string(),
        }))
    }

    #[test]
    fn doris_view_definition_requires_native_view_denial() {
        let view = db::ObjectSourceKind::View;
        let refused = mysql_server_error(1142, "SHOW CREATE TABLE command denied");
        for (db_type, profile, expected) in [
            (DatabaseType::Doris, None, true),
            (DatabaseType::Mysql, Some("doris"), true),
            (DatabaseType::Mysql, Some("selectdb"), false),
            (DatabaseType::Mysql, None, false),
        ] {
            let native = db::doris::is_native_profile(&db_type, profile);
            assert_eq!(doris_view_definition_needed(native, &view, &refused), expected);
        }
        assert!(!doris_view_definition_needed(true, &db::ObjectSourceKind::MaterializedView, &refused));
        assert!(!doris_view_definition_needed(true, &view, &mysql_server_error(1146, "not found")));
        assert!(!doris_view_definition_needed(true, &view, &MysqlDdlQueryError::Result("1142".into())));
    }

    #[test]
    fn doris_view_definition_preserves_original_denial_without_visible_definition() {
        let denied = || mysql_server_error(1142, "SHOW CREATE TABLE command denied");
        for fallback in [
            Err(mysql_server_error(1142, "SELECT command denied")),
            Err(MysqlDdlQueryError::Result("not found".into())),
            Ok(String::new()),
            Ok("NULL".into()),
            Ok("(SELECT".into()),
        ] {
            assert_eq!(doris_view_definition_result("v", denied(), fallback), Err(denied().to_string()));
        }
        assert_eq!(
            doris_view_definition_result("v", denied(), Ok("(SELECT 1)".into())),
            Ok("CREATE VIEW `v` AS\n(SELECT 1)".into())
        );
    }

    async fn mysql_ddl_with_executor(
        executor: &mut impl MysqlDdlQueryExecutor,
        database: &str,
        table: &str,
    ) -> Result<String, String> {
        mysql_exact_ddl_with_executor(executor, database, table).await.map(normalize_mysql_display_ddl)
    }

    #[tokio::test]
    async fn mysql_ddl_uses_one_qualified_query_on_success() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Ok("CREATE TABLE `users` (`id` int)".to_string())].into(),
            executed: Vec::new(),
        };

        let ddl = mysql_ddl_with_executor(&mut executor, "app", "users").await.unwrap();

        assert_eq!(ddl, "CREATE TABLE `users` (`id` int);");
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `app`.`users`"]);
    }

    #[tokio::test]
    async fn mysql_ddl_retries_unqualified_after_no_such_table() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("retail`fas"),
            outcomes: [
                Err(mysql_server_error(1146, "Table 'retail`fas.account`details' doesn't exist")),
                Ok("CREATE TABLE `account``details` (`id` int)".to_string()),
            ]
            .into(),
            executed: Vec::new(),
        };

        let ddl = mysql_ddl_with_executor(&mut executor, "retail`fas", "account`details").await.unwrap();

        assert_eq!(ddl, "CREATE TABLE `account``details` (`id` int);");
        assert_eq!(
            executor.executed,
            ["SHOW CREATE TABLE `retail``fas`.`account``details`", "SHOW CREATE TABLE `account``details`",]
        );
    }

    /// Doris answers `SHOW CREATE TABLE <mv>` with a pointer to
    /// `SHOW CREATE MATERIALIZED VIEW`; the DDL request must follow that hint.
    #[tokio::test]
    async fn mysql_ddl_falls_back_to_materialized_view_after_a_doris_refusal() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [
                Err(mysql_server_error(
                    1105,
                    "errCode = 2, detailMessage = not support async materialized view, please use `show create materialized view`",
                )),
                Ok("CREATE MATERIALIZED VIEW `mv_daily` (id)".to_string()),
            ]
            .into(),
            executed: Vec::new(),
        };

        let ddl = mysql_ddl_with_executor(&mut executor, "dbx_test", "mv_daily").await.unwrap();

        assert_eq!(ddl, "CREATE MATERIALIZED VIEW `mv_daily` (id);");
        assert_eq!(
            executor.executed,
            ["SHOW CREATE TABLE `dbx_test`.`mv_daily`", "SHOW CREATE MATERIALIZED VIEW `dbx_test`.`mv_daily`"]
        );
    }

    /// Without a database the materialized view statement stays unqualified,
    /// matching the qualifier used for the table probe.
    #[tokio::test]
    async fn mysql_ddl_falls_back_to_materialized_view_without_a_database() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [
                Err(mysql_server_error(
                    1105,
                    "not support async materialized view, please use `show create materialized view`",
                )),
                Ok("CREATE MATERIALIZED VIEW `mv_daily` (id)".to_string()),
            ]
            .into(),
            executed: Vec::new(),
        };

        let ddl = mysql_ddl_with_executor(&mut executor, "", "mv_daily").await.unwrap();

        assert_eq!(ddl, "CREATE MATERIALIZED VIEW `mv_daily` (id);");
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `mv_daily`", "SHOW CREATE MATERIALIZED VIEW `mv_daily`"]);
    }

    /// Engines without `SHOW CREATE MATERIALIZED VIEW` answer the retry with a
    /// syntax error; the original table error is what the user should still see.
    #[tokio::test]
    async fn mysql_ddl_preserves_the_table_error_when_the_materialized_view_probe_fails() {
        let refusal = mysql_server_error(
            1105,
            "errCode = 2, detailMessage = not support async materialized view, please use `show create materialized view`",
        );
        let expected = refusal.to_string();
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Err(refusal), Err(mysql_server_error(1064, "You have an error in your SQL syntax"))].into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "app", "missing").await.unwrap_err();

        assert_eq!(error, expected);
        assert_eq!(
            executor.executed,
            ["SHOW CREATE TABLE `app`.`missing`", "SHOW CREATE MATERIALIZED VIEW `app`.`missing`"]
        );
    }

    /// Unrelated failures must not trigger an extra probe, even when the server
    /// reports them with the same generic error code Doris uses.
    #[tokio::test]
    async fn mysql_ddl_does_not_probe_materialized_views_for_unrelated_failures() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Err(mysql_server_error(1105, "errCode = 2, detailMessage = table is broken"))].into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "app", "missing").await.unwrap_err();

        assert_eq!(error, "Server error: `ERROR 1105 (HY000): errCode = 2, detailMessage = table is broken'");
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `app`.`missing`"]);
    }

    #[tokio::test]
    async fn mysql_ddl_preserves_qualified_error_when_fallback_fails() {
        let first_error = mysql_server_error(1146, "qualified table doesn't exist");
        let expected = first_error.to_string();
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Err(first_error), Err(mysql_server_error(1146, "unqualified table doesn't exist"))].into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "app", "missing").await.unwrap_err();

        assert_eq!(error, expected);
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `app`.`missing`", "SHOW CREATE TABLE `missing`"]);
    }

    #[tokio::test]
    async fn mysql_ddl_never_returns_a_same_named_table_from_a_different_database() {
        for selected_database in [None, Some("other")] {
            let error = mysql_server_error(1146, "app.users doesn't exist");
            let expected = error.to_string();
            let mut executor = FakeMysqlDdlExecutor {
                selected_database,
                outcomes: [Err(error), Ok("CREATE TABLE users (wrong_db int)".to_string())].into(),
                executed: Vec::new(),
            };
            assert_eq!(mysql_ddl_with_executor(&mut executor, "app", "users").await.unwrap_err(), expected);
            assert_eq!(executor.executed.len(), 1);
        }
    }

    #[tokio::test]
    async fn mysql_ddl_retries_unsupported_qualified_show_only_in_target_database() {
        for code in [1046, 1064, 1235] {
            let mut executor = FakeMysqlDdlExecutor {
                selected_database: Some("other"),
                outcomes: [
                    Err(mysql_server_error(code, "qualified SHOW unsupported")),
                    Ok("CREATE TABLE `users` (id int)".into()),
                ]
                .into(),
                executed: Vec::new(),
            };
            assert_eq!(
                mysql_ddl_with_executor(&mut executor, "app", "users").await.unwrap(),
                "CREATE TABLE `users` (id int);"
            );
            assert_eq!(
                executor.executed,
                ["SHOW CREATE TABLE `app`.`users`", "isolated:app", "SHOW CREATE TABLE `users`"]
            );
        }
    }

    #[tokio::test]
    async fn mysql_ddl_does_not_retry_other_server_errors() {
        let first_error = mysql_server_error(1044, "access denied");
        let expected = first_error.to_string();
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Err(first_error), Ok("unexpected fallback".to_string())].into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "app", "users").await.unwrap_err();

        assert_eq!(error, expected);
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `app`.`users`"]);
    }

    #[tokio::test]
    async fn mysql_ddl_does_not_retry_without_a_database() {
        let first_error = mysql_server_error(1146, "table doesn't exist");
        let expected = first_error.to_string();
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [Err(first_error), Ok("unexpected fallback".to_string())].into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "", "missing").await.unwrap_err();

        assert_eq!(error, expected);
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `missing`"]);
    }

    #[tokio::test]
    async fn mysql_ddl_does_not_retry_result_parsing_errors() {
        let mut executor = FakeMysqlDdlExecutor {
            selected_database: Some("app"),
            outcomes: [
                Err(MysqlDdlQueryError::Result("DDL not found".to_string())),
                Ok("unexpected fallback".to_string()),
            ]
            .into(),
            executed: Vec::new(),
        };

        let error = mysql_ddl_with_executor(&mut executor, "app", "users").await.unwrap_err();

        assert_eq!(error, "DDL not found");
        assert_eq!(executor.executed, ["SHOW CREATE TABLE `app`.`users`"]);
    }
}

#[derive(Debug)]
enum MysqlDdlQueryError {
    Query(mysql_async::Error),
    Result(String),
}

impl MysqlDdlQueryError {
    fn is_no_such_table(&self) -> bool {
        matches!(self, Self::Query(mysql_async::Error::Server(error)) if error.code == 1146)
    }

    /// Doris exposes asynchronous materialized views as base tables and then
    /// refuses `SHOW CREATE TABLE` / `SHOW CREATE VIEW` on them with a pointer
    /// to another statement:
    /// `ERROR 1105 (HY000): errCode = 2, detailMessage = not support async
    /// materialized view, please use `show create materialized view``.
    /// Recognize that refusal so the DDL request can be retried with the
    /// statement the server asked for instead of failing outright.
    fn is_materialized_view_ddl_refusal(&self) -> bool {
        matches!(
            self,
            Self::Query(mysql_async::Error::Server(error))
                if error.message.to_ascii_lowercase().contains("materialized view")
        )
    }
}

impl std::fmt::Display for MysqlDdlQueryError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Query(error) => error.fmt(formatter),
            Self::Result(error) => error.fmt(formatter),
        }
    }
}

trait MysqlDdlQueryExecutor {
    fn targets_database(&self, database: &str) -> bool;
    async fn execute_isolated(&mut self, database: &str, sql: &str) -> Result<String, MysqlDdlQueryError>;
    async fn execute(&mut self, sql: &str) -> Result<String, MysqlDdlQueryError>;
}

struct MysqlDdlConnection<'a> {
    conn: &'a mut mysql_async::Conn,
}

impl MysqlDdlQueryExecutor for MysqlDdlConnection<'_> {
    fn targets_database(&self, database: &str) -> bool {
        db::mysql::metadata_connection_targets_database(self.conn, database)
    }

    async fn execute_isolated(&mut self, database: &str, sql: &str) -> Result<String, MysqlDdlQueryError> {
        let mut isolated = db::mysql::open_show_fallback_connection(self.conn.opts(), database)
            .await
            .map_err(MysqlDdlQueryError::Result)?;
        let result = MysqlDdlConnection { conn: &mut isolated }.execute(sql).await;
        db::mysql::disconnect_conn_best_effort(isolated).await;
        result
    }

    async fn execute(&mut self, sql: &str) -> Result<String, MysqlDdlQueryError> {
        use mysql_async::prelude::*;

        let result = self.conn.query_iter(sql).await.map_err(MysqlDdlQueryError::Query)?;
        let rows: Vec<mysql_async::Row> = result.collect_and_drop().await.map_err(MysqlDdlQueryError::Query)?;
        let row = rows.first().ok_or_else(|| MysqlDdlQueryError::Result("DDL not found".to_string()))?;
        row.get_opt::<String, usize>(1)
            .and_then(|result| result.ok())
            .or_else(|| {
                row.get_opt::<Vec<u8>, usize>(1)
                    .and_then(|result| result.ok())
                    .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
            })
            .ok_or_else(|| MysqlDdlQueryError::Result("Failed to read DDL".to_string()))
    }
}

/// The definition as the server returns it.
async fn mysql_exact_ddl_with_executor(
    executor: &mut impl MysqlDdlQueryExecutor,
    database: &str,
    table: &str,
) -> Result<String, String> {
    let sql = format!("SHOW CREATE TABLE {}", mysql_qualified_name(database, table));
    let qualified_error = match executor.execute(&sql).await {
        Ok(ddl) => return Ok(ensure_display_ddl_terminated(ddl)),
        Err(error) => error,
    };
    if qualified_error.is_materialized_view_ddl_refusal() {
        let name = mysql_qualified_name(database, table);
        return mysql_materialized_view_ddl(executor, &name, qualified_error).await;
    }
    if database.trim().is_empty() {
        return Err(qualified_error.to_string());
    }

    // Mycat may report 1146 for a logical qualifier. Only retry that response
    // on an already selected target. A syntax refusal also permits an isolated
    // retry for proxies that cannot address a database in SHOW at all.
    let selected = executor.targets_database(database);
    let unsupported =
        matches!(&qualified_error, MysqlDdlQueryError::Query(err) if db::mysql::qualified_show_unsupported(err));
    if !(unsupported || selected && qualified_error.is_no_such_table()) {
        return Err(qualified_error.to_string());
    }
    let fallback_sql = format!("SHOW CREATE TABLE {}", mysql_ident(table));
    let retry = if selected {
        executor.execute(&fallback_sql).await
    } else {
        executor.execute_isolated(database, &fallback_sql).await
    };
    match retry {
        Ok(ddl) => Ok(ensure_display_ddl_terminated(ddl)),
        Err(_) => Err(qualified_error.to_string()),
    }
}

/// Reads the definition of a materialized view that the server refused to
/// describe as a table.
///
/// The fallback only replaces the original error when the statement actually
/// returns a definition: engines without `SHOW CREATE MATERIALIZED VIEW`
/// (plain MySQL, MariaDB) answer with a syntax error, so the caller still sees
/// the error it would have seen before this fallback existed.
async fn mysql_materialized_view_ddl(
    executor: &mut impl MysqlDdlQueryExecutor,
    qualified_name: &str,
    original_error: MysqlDdlQueryError,
) -> Result<String, String> {
    let sql = format!("SHOW CREATE MATERIALIZED VIEW {qualified_name}");
    match executor.execute(&sql).await {
        Ok(ddl) => Ok(ensure_display_ddl_terminated(ddl)),
        Err(_) => Err(original_error.to_string()),
    }
}

pub async fn mysql_ddl(pool: &db::mysql::MySqlPool, database: &str, table: &str) -> Result<String, String> {
    mysql_exact_ddl(pool, database, table).await.map(normalize_mysql_display_ddl)
}

async fn mysql_exact_ddl(pool: &db::mysql::MySqlPool, database: &str, table: &str) -> Result<String, String> {
    // Use the health-checked getter so a stale pooled connection (server closed
    // it after an idle timeout, NAT/firewall dropped the TCP state, etc.) is
    // detected and replaced before issuing the query. Without this, the first
    // DDL request after a period of inactivity could surface a low-level
    // connection error that a manual refresh would have masked.
    let mut conn = db::mysql::get_conn_with_health_check(pool).await?;
    mysql_exact_ddl_with_executor(&mut MysqlDdlConnection { conn: &mut conn }, database, table).await
}

async fn external_driver_mysql_ddl(
    session: std::sync::Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
    repair_comments: bool,
) -> Result<String, String> {
    let result: db::QueryResult = session
        .invoke_with_timeout(
            "executeQuery",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "sql": mysql_external_driver_ddl_sql(database, schema, table),
                "maxRows": 1
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await?;
    mysql_external_driver_ddl_from_query_result(result, "Create Table", repair_comments)
}

async fn external_driver_oracle_ddl(
    session: std::sync::Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    let result: serde_json::Value = session
        .invoke_with_timeout(
            "getObjectSource",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "name": table,
                "object_type": "TABLE",
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await?;
    let ddl = result
        .get("source")
        .and_then(serde_json::Value::as_str)
        .filter(|source| !source.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| "JDBC Oracle plugin returned no table DDL".to_string())?;
    let schema = result
        .get("schema")
        .and_then(serde_json::Value::as_str)
        .filter(|schema| !schema.trim().is_empty())
        .unwrap_or(schema);

    // DBMS_METADATA.GET_DDL omits dictionary comments; append COMMENT ON like the native agent path.
    let columns = session
        .invoke_with_timeout::<Vec<db::ColumnInfo>>(
            "getColumns",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "table": table,
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await
        .unwrap_or_else(|error| {
            log::debug!(
                "[schema][jdbc-oracle:get_table_ddl:columns-for-comments-failed] schema={} table={} error={}",
                schema,
                table,
                error
            );
            Vec::new()
        });
    let table_comment = match external_driver_oracle_table_comment(session, config, database, schema, table).await {
        Ok(comment) => comment,
        Err(error) => {
            log::debug!(
                "[schema][jdbc-oracle:get_table_ddl:table-comment-failed] schema={} table={} error={}",
                schema,
                table,
                error
            );
            None
        }
    };
    Ok(append_oracle_comments_to_ddl(&ddl, schema, table, table_comment.as_deref(), &columns))
}

/// External JDBC connections that match no vendor DDL dialect (JDBCX wrappers,
/// custom protocol drivers, …) have table DDL rendered by the plugin from
/// plain `DatabaseMetaData` via `getObjectSource`, mirroring the agent-side
/// `DdlBuilder` output.
fn external_driver_uses_generic_ddl(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Jdbc
        && !is_oracle_external_driver_config(config)
        && !external_driver_uses_mysql_ddl(config)
}

async fn external_driver_jdbc_ddl(
    session: std::sync::Arc<crate::plugins::PluginDriverSession>,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    let result: serde_json::Value = session
        .invoke_with_timeout(
            "getObjectSource",
            serde_json::json!({
                "connection": config,
                "database": database,
                "schema": schema,
                "name": table,
                "object_type": "TABLE",
            }),
            agent_metadata_timeout(Some(config)),
        )
        .await?;
    result
        .get("source")
        .and_then(serde_json::Value::as_str)
        .filter(|source| !source.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| "JDBC plugin returned no table DDL".to_string())
}

fn normalize_mysql_display_ddl(sql: String) -> String {
    ensure_display_ddl_terminated(repair_mysql_ddl_comments(&sql))
}

fn repair_mysql_ddl_comments(sql: &str) -> String {
    let mut repaired = String::with_capacity(sql.len());
    let mut cursor = 0;

    while let Some((comment_start, value_start, value_end)) = next_mysql_ddl_comment_literal(sql, cursor) {
        repaired.push_str(&sql[cursor..comment_start]);
        repaired.push_str(&sql[comment_start..value_start]);
        repaired.push_str(&db::mysql::fix_potential_double_encoding(&sql[value_start..value_end]));
        repaired.push('\'');
        cursor = value_end + 1;
    }

    repaired.push_str(&sql[cursor..]);
    repaired
}

fn next_mysql_ddl_comment_literal(sql: &str, from: usize) -> Option<(usize, usize, usize)> {
    let bytes = sql.as_bytes();
    let mut index = from;
    while index + 7 <= bytes.len() {
        match bytes[index] {
            b'\'' | b'"' | b'`' => {
                index = mysql_quoted_value_end(bytes, index)?;
                continue;
            }
            b'#' => {
                index = mysql_line_comment_end(bytes, index + 1);
                continue;
            }
            b'-' if bytes.get(index + 1) == Some(&b'-') => {
                index = mysql_line_comment_end(bytes, index + 2);
                continue;
            }
            b'/' if bytes.get(index + 1) == Some(&b'*') => {
                index = mysql_block_comment_end(bytes, index + 2)?;
                continue;
            }
            _ => {}
        }

        if bytes[index..index + 7].eq_ignore_ascii_case(b"COMMENT")
            && (index == 0 || !is_mysql_identifier_byte(bytes[index - 1]))
            && (index + 7 == bytes.len() || !is_mysql_identifier_byte(bytes[index + 7]))
        {
            let comment_start = index;
            let mut quote = index + 7;
            while quote < bytes.len() && (bytes[quote].is_ascii_whitespace() || bytes[quote] == b'=') {
                quote += 1;
            }
            if bytes.get(quote) == Some(&b'\'') {
                let value_end = mysql_quoted_value_end(bytes, quote)?.saturating_sub(1);
                return Some((comment_start, quote + 1, value_end));
            }
            index += 7;
            continue;
        }
        index += 1;
    }
    None
}

fn is_mysql_identifier_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

fn mysql_quoted_value_end(bytes: &[u8], quote: usize) -> Option<usize> {
    let delimiter = *bytes.get(quote)?;
    let mut index = quote + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index = (index + 2).min(bytes.len()),
            value if value == delimiter && bytes.get(index + 1) == Some(&delimiter) => index += 2,
            value if value == delimiter => return Some(index + 1),
            _ => index += 1,
        }
    }
    None
}

fn mysql_line_comment_end(bytes: &[u8], from: usize) -> usize {
    bytes[from..].iter().position(|byte| *byte == b'\n').map_or(bytes.len(), |offset| from + offset + 1)
}

fn mysql_block_comment_end(bytes: &[u8], from: usize) -> Option<usize> {
    bytes[from..].windows(2).position(|window| window == b"*/").map(|offset| from + offset + 2)
}

fn ensure_display_ddl_terminated(sql: String) -> String {
    let trimmed = sql.trim_end();
    // SHOW CREATE TABLE returns a table definition, not a runnable script; DBX
    // displays/copies it as SQL, so include the default statement terminator.
    if trimmed.ends_with(';') {
        sql
    } else {
        format!("{trimmed};")
    }
}

/// 该 PostgreSQL 池一次只服务一条请求（会话级池只有一个物理连接）。
///
/// 这类池上并发 checkout 不会带来任何并行度，只会把请求排到同一条连接后面；
/// 队尾等待时间随并发数线性增长，超过 checkout 超时后整批元数据都会以
/// "DBX metadata pool is busy; please retry" 失败（issue #10018）。
fn postgres_pool_serves_one_request_at_a_time(pool: &deadpool_postgres::Pool) -> bool {
    pool.status().max_size <= 1
}

/// 在一个 PostgreSQL 池上批量取元数据：多连接池并发、单连接池顺序执行。
///
/// 两个分支返回同一组结果的元组，调用方无需关心池的形状。单连接池上顺序执行
/// 与并发执行的端到端耗时相同（一条连接本来也只能串行处理），但不会产生排队
/// 导致的 checkout 超时。
macro_rules! postgres_metadata_batch {
    // Labeled form first: `("columns", future)` is also a valid tuple expression,
    // so the unlabeled arm below would otherwise swallow it. A vendor kernel can
    // reject one facet with an opaque message (`db error`), and an unlabeled batch
    // gives the user nothing to act on.
    ($pool:expr, $(($facet:literal, $call:expr)),+ $(,)?) => {{
        postgres_metadata_batch!(@limited $pool, false, $(($facet, $call)),+)
    }};
    (@limited $pool:expr, $serial:expr, $(($facet:literal, $call:expr)),+ $(,)?) => {{
        if $serial || postgres_pool_serves_one_request_at_a_time($pool) {
            Ok(($(
                $call.await.map_err(|error| format!("{}: {error}", $facet))?,
            )+))
        } else {
            tokio::try_join!($(
                async { $call.await.map_err(|error| format!("{}: {error}", $facet)) }
            ),+)
        }
    }};
    ($pool:expr, $($call:expr),+ $(,)?) => {{
        if postgres_pool_serves_one_request_at_a_time($pool) {
            Ok(($($call.await?,)+))
        } else {
            tokio::try_join!($($call),+)
        }
    }};
}

pub mod metadata_batch;

/// DDL for a single relation. Callers that already iterate a relation set
/// themselves (database export, table transfer) must use this rather than
/// `pg_ddl_with_partitions` — recursing into partition children here would
/// duplicate every partition's `CREATE TABLE` (once from the parent's DDL,
/// once from the caller's own loop over that same child relation).
pub async fn pg_ddl(pool: &deadpool_postgres::Pool, schema: &str, table: &str) -> Result<String, String> {
    pg_ddl_with_column_tier(pool, schema, table, false).await
}

pub(in crate::schema) async fn pg_ddl_compat_first(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    pg_ddl_with_column_tier(pool, schema, table, true).await
}

async fn pg_ddl_with_column_tier(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    compat_first: bool,
) -> Result<String, String> {
    let (columns, indexes, fkeys, constraints, table_comment, partition_info, trigger_definitions, check_constraints) =
        postgres_metadata_batch!(
            pool,
            ("columns", async {
                if compat_first {
                    db::postgres::get_columns_compat_first(pool, schema, table).await
                } else {
                    db::postgres::get_columns(pool, schema, table).await
                }
            }),
            ("indexes", db::postgres::list_indexes(pool, schema, table)),
            ("foreign keys", db::postgres::list_foreign_keys(pool, schema, table)),
            ("constraints", db::postgres::list_constraints(pool, schema, table)),
            ("table comment", db::postgres::get_table_comment(pool, schema, table)),
            ("partition info", db::postgres::get_table_partition_info(pool, schema, table)),
            ("triggers", db::postgres::list_trigger_definitions(pool, schema, table)),
            ("check constraints", db::postgres::list_check_constraints(pool, schema, table)),
        )?;
    let partition_local_objects = if partition_info.is_partition {
        db::postgres::get_table_partition_local_objects(pool, schema, table).await?
    } else {
        db::postgres::PostgresTablePartitionLocalObjects::default()
    };

    Ok(append_postgres_trigger_definitions(
        render_postgres_table_ddl_with_constraints_and_partition_info(
            schema,
            table,
            &columns,
            &indexes,
            &fkeys,
            &constraints,
            &check_constraints,
            table_comment.as_deref(),
            &partition_info,
            &partition_local_objects,
        ),
        &trigger_definitions,
    ))
}

/// Like `pg_ddl`, but for a partitioned table also emits `CREATE TABLE ...
/// PARTITION OF` for every existing partition, at any depth. Used by selected
/// table structure exports and interactive "view DDL" paths — callers that
/// iterate relations themselves must use `pg_ddl` instead (see its doc
/// comment). Fetches the whole tree's metadata via a handful of batched,
/// tree-wide queries (see `db::postgres::fetch_postgres_partition_tree` and
/// its `_for_relations` siblings) instead of recursing per relation, which
/// would rerun the full metadata query chain once per node and scale request
/// count linearly with the number of partitions.
pub async fn pg_ddl_with_partitions(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    let tree = db::postgres::fetch_postgres_partition_tree(pool, schema, table).await?;
    render_fetched_postgres_partition_tree_ddl(pool, schema, table, tree).await
}

pub(crate) enum SelectedPartitionDdl<'a> {
    Export(Option<&'a str>),
    Transfer,
}

/// A selected parent already supplies the rows of its partitions. Include their
/// definitions together when the caller is not handling any of them separately.
pub(crate) async fn get_postgres_selected_partition_ddl(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    separately_handled_tables: &[String],
    purpose: SelectedPartitionDdl<'_>,
) -> Result<Option<String>, String> {
    let client_session_id = match purpose {
        SelectedPartitionDdl::Export(session) => session,
        SelectedPartitionDdl::Transfer => None,
    };
    if !connection_config(state, connection_id).await.as_ref().is_some_and(is_native_postgres_config) {
        return Ok(None);
    }
    let pool_key =
        state.get_or_create_metadata_pool_for_session(connection_id, Some(database), client_session_id).await?;
    let Some(PoolKind::Postgres(pool)) = clone_metadata_pool(state, &pool_key).await else { return Ok(None) };
    let schema = if schema.is_empty() { "public" } else { schema };
    let tree = db::postgres::fetch_postgres_partition_tree(&pool, schema, table).await?;
    if tree.len() < 2
        || tree.iter().any(|node| {
            node.schema != schema
                || node.partition_info.is_foreign
                || (node.table != table && separately_handled_tables.contains(&node.table))
        })
    {
        return Ok(None);
    }
    render_fetched_postgres_partition_tree_ddl(&pool, schema, table, tree).await.map(Some)
}

async fn render_fetched_postgres_partition_tree_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    tree: Vec<db::postgres::PostgresPartitionTreeNode>,
) -> Result<String, String> {
    let tree_oids: HashSet<i64> = tree.iter().map(|node| node.oid).collect();
    // The requested relation is the tree root: it's the only node whose parent
    // (if it has one at all — it may itself be a partition of a table outside
    // this tree) isn't also a node we fetched.
    let Some(root) =
        tree.iter().find(|node| !node.parent_oid.is_some_and(|parent_oid| tree_oids.contains(&parent_oid)))
    else {
        // The tree query only matches relkind IN ('r','p','f'), so an empty
        // tree could mean the relation doesn't exist at all, or that it
        // exists but is a view/sequence/other non-table object. Look up its
        // relkind (if any) to tell those two cases apart in the error.
        return Err(match db::postgres::postgres_relation_relkind(pool, schema, table).await {
            Ok(Some(relkind)) => format!(
                "relation \"{schema}\".\"{table}\" is a {}, not a table/partition/foreign table",
                db::postgres::postgres_owner_object_type(&relkind)
            ),
            _ => format!("relation \"{schema}\".\"{table}\" was not found or is not a table/partition/foreign table"),
        });
    };

    let oids: Vec<i64> = tree.iter().map(|node| node.oid).collect();
    let relations: Vec<(i64, String, String)> =
        tree.iter().map(|node| (node.oid, node.schema.clone(), node.table.clone())).collect();
    let relation_pairs: Vec<(String, String)> =
        tree.iter().map(|node| (node.schema.clone(), node.table.clone())).collect();

    let (
        columns_by_oid,
        indexes_by_oid,
        fkeys_by_relation,
        comments_by_oid,
        triggers_by_oid,
        checks_by_oid,
        local_objects_by_oid,
    ) = postgres_metadata_batch!(
        pool,
        ("columns", db::postgres::get_columns_for_relations(pool, &relations)),
        ("indexes", db::postgres::list_indexes_for_relations(pool, &relations)),
        ("foreign keys", db::postgres::list_foreign_keys_for_relations(pool, &relation_pairs)),
        ("table comment", db::postgres::get_table_comments_for_relations(pool, &oids)),
        ("triggers", db::postgres::list_trigger_definitions_for_relations(pool, &oids)),
        ("check constraints", db::postgres::list_check_constraints_for_relations(pool, &oids)),
        ("partition info", db::postgres::get_table_partition_local_objects_for_relations(pool, &oids)),
    )?;

    // `list_foreign_keys_for_relations` is keyed by (schema, table) since its
    // query is information_schema-based, unlike every other *_by_oid map
    // here. Remap it once so the render loop below can look fkeys up by oid
    // like everything else, instead of cloning a fresh (schema, table) key
    // on every node it renders.
    let relation_oid_by_pair: HashMap<(String, String), i64> =
        relations.into_iter().map(|(oid, schema, table)| ((schema, table), oid)).collect();
    let fkeys_by_oid: HashMap<i64, Vec<db::ForeignKeyInfo>> = fkeys_by_relation
        .into_iter()
        .filter_map(|(key, fkeys)| relation_oid_by_pair.get(&key).map(|oid| (*oid, fkeys)))
        .collect();

    // Group children by parent oid, each group ordered by relname to match
    // `list_table_partitions`' `ORDER BY c.relname` (today's traversal order).
    let mut children_by_parent: HashMap<i64, Vec<&db::postgres::PostgresPartitionTreeNode>> = HashMap::new();
    for node in &tree {
        if let Some(parent_oid) = node.parent_oid {
            children_by_parent.entry(parent_oid).or_default().push(node);
        }
    }
    for children in children_by_parent.values_mut() {
        children.sort_by(|a, b| a.table.cmp(&b.table));
    }

    let mut ddl = String::new();
    render_postgres_partition_tree_node(
        root,
        &children_by_parent,
        &columns_by_oid,
        &indexes_by_oid,
        &fkeys_by_oid,
        &comments_by_oid,
        &triggers_by_oid,
        &checks_by_oid,
        &local_objects_by_oid,
        &mut ddl,
    );
    Ok(ddl)
}

/// Renders `root` and every descendant reachable through `children_by_parent`.
/// Iterative (an explicit stack, not function-call recursion) so that a
/// pathologically deep partition hierarchy can't overflow the stack; `visited`
/// additionally guards against a corrupted catalog (or non-PostgreSQL fork)
/// whose `pg_inherits` data forms a cycle, which would otherwise loop forever.
#[allow(clippy::too_many_arguments)]
fn render_postgres_partition_tree_node(
    root: &db::postgres::PostgresPartitionTreeNode,
    children_by_parent: &HashMap<i64, Vec<&db::postgres::PostgresPartitionTreeNode>>,
    columns_by_oid: &HashMap<i64, Vec<db::ColumnInfo>>,
    indexes_by_oid: &HashMap<i64, Vec<db::IndexInfo>>,
    fkeys_by_oid: &HashMap<i64, Vec<db::ForeignKeyInfo>>,
    comments_by_oid: &HashMap<i64, Option<String>>,
    triggers_by_oid: &HashMap<i64, Vec<String>>,
    checks_by_oid: &HashMap<i64, Vec<(String, String)>>,
    local_objects_by_oid: &HashMap<i64, db::postgres::PostgresTablePartitionLocalObjects>,
    ddl: &mut String,
) {
    let empty_columns = Vec::new();
    let empty_indexes = Vec::new();
    let empty_fkeys = Vec::new();
    let empty_triggers = Vec::new();
    let empty_checks = Vec::new();
    let empty_local_objects = db::postgres::PostgresTablePartitionLocalObjects::default();

    let mut visited: HashSet<i64> = HashSet::new();
    let mut stack: Vec<&db::postgres::PostgresPartitionTreeNode> = vec![root];
    while let Some(node) = stack.pop() {
        if !visited.insert(node.oid) {
            continue;
        }

        let columns = columns_by_oid.get(&node.oid).unwrap_or(&empty_columns);
        let indexes = indexes_by_oid.get(&node.oid).unwrap_or(&empty_indexes);
        let fkeys = fkeys_by_oid.get(&node.oid).unwrap_or(&empty_fkeys);
        let comment = comments_by_oid.get(&node.oid).and_then(|comment| comment.as_deref());
        let triggers = triggers_by_oid.get(&node.oid).unwrap_or(&empty_triggers);
        let checks = checks_by_oid.get(&node.oid).unwrap_or(&empty_checks);
        let local_objects = local_objects_by_oid.get(&node.oid).unwrap_or(&empty_local_objects);

        if !ddl.is_empty() {
            ddl.push('\n');
        }
        ddl.push_str(&append_postgres_trigger_definitions(
            render_postgres_table_ddl_with_partition_info(
                &node.schema,
                &node.table,
                columns,
                indexes,
                fkeys,
                checks,
                comment,
                &node.partition_info,
                local_objects,
            ),
            triggers,
        ));

        if let Some(children) = children_by_parent.get(&node.oid) {
            // Push in reverse so children are popped (and rendered) in their
            // original relname-sorted order.
            for child in children.iter().rev() {
                stack.push(child);
            }
        }
    }
}

fn append_citus_distribution_ddl(
    mut ddl: String,
    schema: &str,
    table: &str,
    distribution: &db::postgres::CitusDistribution,
) -> String {
    use db::postgres::CitusDistribution;
    use dbx_sql::value_literals::quote_postgres_string_literal;

    let relation = quote_postgres_string_literal(&format!("{}.{}", pg_ident(schema), pg_ident(table)));
    ddl.truncate(ddl.trim_end().len());
    match distribution {
        CitusDistribution::Hash(column) => ddl.push_str(&format!(
            "\n\nSELECT pg_catalog.create_distributed_table({relation}, {});",
            quote_postgres_string_literal(column),
        )),
        CitusDistribution::Reference => {
            ddl.push_str(&format!("\n\nSELECT pg_catalog.create_reference_table({relation});"))
        }
    }
    ddl
}

async fn enrich_citus_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    ddl: String,
    mode: CitusDdl,
) -> String {
    if mode == CitusDdl::Skip {
        return ddl;
    }
    let schema = if schema.is_empty() { "public" } else { schema };
    match db::postgres::get_citus_distribution(pool, schema, table).await {
        Ok(Some(distribution @ db::postgres::CitusDistribution::Hash(_))) => {
            append_citus_distribution_ddl(ddl, schema, table, &distribution)
        }
        Ok(Some(db::postgres::CitusDistribution::Reference) | None) => ddl,
        Err(error) => {
            log::debug!("[schema][postgres:citus-ddl-fallback] schema={schema} table={table} error={error}");
            ddl
        }
    }
}

async fn pg_native_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    options: TableDdlOptions,
) -> Result<String, String> {
    let ddl = async {
        let ddl = pg_ddl_for_options(pool, schema, table, options.include_partitions).await?;
        // Distribute the root once, after creating its partitions but before transferring ownership.
        Ok(enrich_citus_ddl(pool, schema, table, ddl, options.citus).await)
    };
    if !options.include_postgres_access {
        return ddl.await;
    }
    let (ddl, access) = tokio::join!(ddl, db::postgres::get_table_access(pool, schema, table));
    let ddl = ddl?;
    match access {
        Ok(access) => Ok(append_postgres_access_ddl(ddl, schema, table, &access)),
        Err(error) => {
            log::warn!(
                "[schema][postgres:table-access-ddl-fallback] schema={} table={} error={}",
                schema,
                table,
                error
            );
            Ok(ddl)
        }
    }
}

fn append_postgres_access_ddl(
    mut ddl: String,
    schema: &str,
    table: &str,
    access: &db::postgres::PostgresTableAccessInfo,
) -> String {
    let table_name = format!("{}.{}", pg_ident(schema), pg_ident(table));
    ddl = ddl.trim_end().to_string();
    if !ddl.ends_with(';') {
        ddl.push(';');
    }
    ddl.push_str(&format!("\n\nALTER TABLE {table_name} OWNER TO {};", pg_ident(&access.owner)));

    let owner_privileges = access
        .privileges
        .iter()
        .filter(|privilege| {
            privilege.grantor == access.owner && privilege.grantee == access.owner && privilege.column_name.is_none()
        })
        .map(|privilege| privilege.privilege_type.clone())
        .collect::<BTreeSet<_>>();
    let owner_revokes = access
        .owner_default_privileges
        .iter()
        .filter(|privilege| !owner_privileges.contains(*privilege))
        .cloned()
        .collect::<BTreeSet<_>>();
    let grants = normalized_postgres_grants(access);
    let grantor_order = postgres_grantor_order(&access.owner, !owner_revokes.is_empty(), &grants);

    // PostgreSQL records the active granting role, so each batch must run in that role's context.
    for grantor in grantor_order {
        ddl.push_str(&format!("\n\nSET ROLE {};", pg_ident(&grantor)));
        if grantor == access.owner && !owner_revokes.is_empty() {
            ddl.push_str(&format!(
                "\nREVOKE {} ON TABLE {table_name} FROM {};",
                owner_revokes.iter().cloned().collect::<Vec<_>>().join(", "),
                pg_ident(&access.owner)
            ));
        }
        append_postgres_grants_for_role(&mut ddl, &table_name, &grantor, &grants);
        ddl.push_str("\nRESET ROLE;");
    }

    ddl
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresGrant {
    grantor: String,
    grantee: String,
    privilege_type: String,
    is_grantable: bool,
    column_name: Option<String>,
}

fn normalized_postgres_grants(access: &db::postgres::PostgresTableAccessInfo) -> Vec<PostgresGrant> {
    let mut grants = BTreeMap::<(String, String, String, Option<String>), bool>::new();
    for privilege in &access.privileges {
        if privilege.grantor == access.owner && privilege.grantee == access.owner && privilege.column_name.is_none() {
            continue;
        }
        *grants
            .entry((
                privilege.grantor.clone(),
                privilege.grantee.clone(),
                privilege.privilege_type.clone(),
                privilege.column_name.clone(),
            ))
            .or_default() |= privilege.is_grantable;
    }
    grants
        .into_iter()
        .map(|((grantor, grantee, privilege_type, column_name), is_grantable)| PostgresGrant {
            grantor,
            grantee,
            privilege_type,
            is_grantable,
            column_name,
        })
        .collect()
}

fn postgres_grant_scope_covers(parent: &PostgresGrant, child: &PostgresGrant) -> bool {
    if parent.privilege_type != child.privilege_type {
        return false;
    }
    match (&parent.column_name, &child.column_name) {
        (None, _) => true,
        (Some(parent), Some(child)) => parent == child,
        (Some(_), None) => false,
    }
}

fn postgres_grantor_order(owner: &str, include_owner: bool, grants: &[PostgresGrant]) -> Vec<String> {
    let mut remaining = grants.iter().map(|grant| grant.grantor.clone()).collect::<BTreeSet<_>>();
    if include_owner {
        remaining.insert(owner.to_string());
    }

    let mut dependencies = BTreeMap::<String, BTreeSet<String>>::new();
    for child in grants.iter().filter(|grant| grant.grantor != owner) {
        for parent in grants.iter().filter(|grant| {
            grant.grantee == child.grantor
                && grant.is_grantable
                && grant.grantor != child.grantor
                && postgres_grant_scope_covers(grant, child)
        }) {
            dependencies.entry(child.grantor.clone()).or_default().insert(parent.grantor.clone());
        }
    }

    let mut order = Vec::with_capacity(remaining.len());
    if remaining.remove(owner) {
        order.push(owner.to_string());
    }
    while !remaining.is_empty() {
        let ready = remaining
            .iter()
            .filter(|grantor| {
                dependencies.get(*grantor).is_none_or(|required| required.iter().all(|role| !remaining.contains(role)))
            })
            .cloned()
            .collect::<Vec<_>>();
        if ready.is_empty() {
            order.extend(remaining);
            break;
        }
        for grantor in ready {
            remaining.remove(&grantor);
            order.push(grantor);
        }
    }
    order
}

fn append_postgres_grants_for_role(ddl: &mut String, table_name: &str, grantor: &str, grants: &[PostgresGrant]) {
    let mut table_grants = BTreeMap::<(String, bool), BTreeSet<String>>::new();
    let mut column_grants = BTreeMap::<(String, bool), BTreeMap<String, BTreeSet<String>>>::new();
    for grant in grants.iter().filter(|grant| grant.grantor == grantor) {
        if let Some(column) = &grant.column_name {
            column_grants
                .entry((grant.grantee.clone(), grant.is_grantable))
                .or_default()
                .entry(grant.privilege_type.clone())
                .or_default()
                .insert(column.clone());
        } else {
            table_grants
                .entry((grant.grantee.clone(), grant.is_grantable))
                .or_default()
                .insert(grant.privilege_type.clone());
        }
    }

    for ((grantee, is_grantable), privileges) in table_grants {
        append_postgres_grant_statement(
            ddl,
            table_name,
            &grantee,
            is_grantable,
            privileges.into_iter().collect::<Vec<_>>().join(", "),
        );
    }
    for ((grantee, is_grantable), privileges) in column_grants {
        let privileges = privileges
            .into_iter()
            .map(|(privilege, columns)| {
                format!(
                    "{} ({})",
                    privilege,
                    columns.into_iter().map(|column| pg_ident(&column)).collect::<Vec<_>>().join(", ")
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        append_postgres_grant_statement(ddl, table_name, &grantee, is_grantable, privileges);
    }
}

fn append_postgres_grant_statement(
    ddl: &mut String,
    table_name: &str,
    grantee: &str,
    is_grantable: bool,
    privileges: String,
) {
    let grantee = if grantee == "PUBLIC" { grantee.to_string() } else { pg_ident(grantee) };
    let grant_option = if is_grantable { " WITH GRANT OPTION" } else { "" };
    ddl.push_str(&format!("\nGRANT {privileges} ON TABLE {table_name} TO {grantee}{grant_option};"));
}

pub async fn opengauss_table_ddl(pool: &deadpool_postgres::Pool, schema: &str, table: &str) -> Result<String, String> {
    let (ddl, trigger_definitions) = postgres_metadata_batch!(
        pool,
        async { first_string_cell(db::postgres::execute_query(pool, &opengauss_table_ddl_sql(schema, table)).await?) },
        db::postgres::list_trigger_definitions(pool, schema, table),
    )?;

    // Repair the server's comment literals before anything downstream executes
    // this DDL: every consumer (transfer table creation, export, UI display)
    // must receive executable SQL, not the raw pg_get_tabledef output.
    let ddl = normalize_opengauss_table_ddl_comments(&ddl);
    // Some openGauss-derived kernels (e.g. PanWeiDB or older openGauss builds)
    // return CREATE TABLE from pg_get_tabledef without COMMENT ON statements.
    // Query only the missing comment metadata and fall back cleanly if catalog
    // access is restricted so DDL viewing never breaks.
    let presence = opengauss_ddl_comment_presence(&ddl, schema, table);
    let table_comment = if presence.has_table_comment {
        None
    } else {
        db::postgres::get_table_comment(pool, schema, table).await.ok().flatten()
    };
    let columns = if !presence.declared.is_empty() && presence.declared.is_subset(&presence.commented) {
        Vec::new()
    } else {
        db::postgres::get_columns_compat_first(pool, schema, table).await.unwrap_or_default()
    };
    let ddl = append_opengauss_missing_comments_with_presence(
        &ddl,
        presence,
        schema,
        table,
        table_comment.as_deref(),
        &columns,
    );
    Ok(append_opengauss_trigger_definitions(ddl, &trigger_definitions))
}

/// Read volatile partition metadata separately from the cacheable table definition.
pub async fn get_opengauss_interval_partition_snapshot_core(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    if schema.is_empty()
        || table.is_empty()
        || !connection_config(state, connection_id).await.as_ref().is_some_and(is_opengauss_family_config)
    {
        return Ok(String::new());
    }
    retry_metadata_connection(state, connection_id, Some(database), || async {
        let pool_key = state.get_or_create_metadata_pool_for_session(connection_id, Some(database), None).await?;
        let Some(PoolKind::Postgres(pool)) = clone_metadata_pool(state, &pool_key).await else {
            return Ok(String::new());
        };
        // One extra row distinguishes a complete snapshot from one at the display limit.
        let fetch_limit = OPENGAUSS_PARTITION_SNAPSHOT_MAX_ROWS + 1;
        let sql = opengauss_partition_snapshot_sql(schema, table, fetch_limit);
        let result = db::postgres::execute_query_with_max_rows(&pool, &sql, Some(fetch_limit)).await?;
        if !result.deferred_large_value_cells.is_empty() {
            return Err("Incomplete openGauss interval partition snapshot".to_owned());
        }
        Ok(render_opengauss_partition_snapshot(&result.rows, result.truncated || result.has_more))
    })
    .await
}

const OPENGAUSS_PARTITION_SNAPSHOT_MAX_ROWS: usize = 10_000;

fn opengauss_partition_snapshot_sql(schema: &str, table: &str, fetch_limit: usize) -> String {
    let literal = |value: &str| format!("E{}", sql_string(&value.replace('\\', "\\\\")));
    // openGauss 间隔分区限定为单个日期或时间键。按实际时间类型排序，保留时区偏移的含义。
    format!(
        "SELECT p.relname::text, \
                CASE WHEN array_length(p.boundaries, 1) = 1 THEN COALESCE(p.boundaries[1], 'MAXVALUE') END \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         JOIN pg_catalog.pg_partition pt ON pt.parentid = c.oid AND pt.parttype = 'r' AND pt.partstrategy = 'i' \
         JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(pt.partkey) \
         JOIN pg_catalog.pg_partition p ON p.parentid = c.oid AND p.parttype = 'p' \
         WHERE n.nspname = {} AND c.relname = {} \
         ORDER BY CASE WHEN a.atttypid = 'timestamptz'::regtype THEN p.boundaries[1]::timestamptz END NULLS LAST, \
                  CASE WHEN a.atttypid <> 'timestamptz'::regtype THEN p.boundaries[1]::timestamp END NULLS LAST, p.oid \
         LIMIT {fetch_limit}",
        literal(schema),
        literal(table)
    )
}

fn render_opengauss_partition_snapshot(rows: &[Vec<serde_json::Value>], truncated: bool) -> String {
    // 目录信息只作为单行注释展示，不把自动生成的分区写入可执行的初始定义。
    let single_line = |value: &str| value.replace(['\r', '\n', '\u{2028}', '\u{2029}'], " ");
    if rows.is_empty() && !truncated {
        return String::new();
    }
    let mut snapshot = "-- 当前一级分区快照（含初始分区）".to_owned();
    let visible_rows = rows.len().min(OPENGAUSS_PARTITION_SNAPSHOT_MAX_ROWS);
    if truncated || visible_rows < rows.len() {
        snapshot.push_str(&format!("\n-- 快照不完整，仅显示前 {visible_rows} 个一级分区"));
    }
    for row in &rows[..visible_rows] {
        let Some(name) = row.first().and_then(serde_json::Value::as_str) else { continue };
        snapshot.push_str("\n-- PARTITION ");
        snapshot.push_str(&pg_ident(&single_line(name)));
        if let Some(bound) = row.get(1).and_then(serde_json::Value::as_str).filter(|value| !value.is_empty()) {
            snapshot.push_str(" VALUES LESS THAN (");
            if bound == "MAXVALUE" {
                snapshot.push_str("MAXVALUE");
            } else {
                snapshot.push_str(&sql_string(&single_line(bound)));
            }
            snapshot.push(')');
        }
    }
    snapshot
}

#[derive(Default)]
struct OpengaussDdlCommentPresence {
    has_table_comment: bool,
    declared: HashSet<String>,
    commented: HashSet<String>,
    is_foreign_table: bool,
}

fn opengauss_ddl_comment_presence(ddl: &str, schema: &str, table: &str) -> OpengaussDdlCommentPresence {
    use sqlparser::dialect::GenericDialect;
    use sqlparser::tokenizer::{Token, Tokenizer};

    fn keyword(token: Option<&Token>, expected: &str) -> bool {
        matches!(token, Some(Token::Word(w)) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case(expected))
    }

    fn identifier(token: Option<&Token>) -> Option<String> {
        let Token::Word(word) = token? else { return None };
        Some(if word.quote_style.is_some() { word.value.clone() } else { word.value.to_ascii_lowercase() })
    }

    fn qualified_name(tokens: &[Token], cursor: &mut usize) -> Vec<String> {
        let mut names = Vec::new();
        while let Some(name) = identifier(tokens.get(*cursor)) {
            names.push(name);
            *cursor += 1;
            if tokens.get(*cursor) != Some(&Token::Period) {
                break;
            }
            *cursor += 1;
        }
        names
    }

    fn inline_comment(tokens: &[Token], index: usize) -> bool {
        if !keyword(tokens.get(index), "COMMENT") {
            return false;
        }
        let literal = index + if tokens.get(index + 1) == Some(&Token::Eq) { 2 } else { 1 };
        matches!(
            tokens.get(literal),
            Some(
                Token::SingleQuotedString(_)
                    | Token::EscapedStringLiteral(_)
                    | Token::NationalStringLiteral(_)
                    | Token::DollarQuotedString(_)
            )
        )
    }

    let matches_table = |names: &[String]| match names {
        [name] => name == table,
        [owner, name] => name == table && (schema.is_empty() || owner == schema),
        _ => false,
    };
    let mut presence = OpengaussDdlCommentPresence::default();
    // Vendor CREATE TABLE tails are not portable ASTs. Retain quoted dots,
    // case, and both identifier styles when matching the catalog names.
    for statement in crate::sql::split_sql_statements_for_database(ddl, DatabaseType::OpenGauss) {
        let Ok(mut tokens) = Tokenizer::new(&GenericDialect {}, &statement).tokenize() else { continue };
        tokens.retain(|token| !matches!(token, Token::Whitespace(_)));
        if keyword(tokens.first(), "COMMENT") && keyword(tokens.get(1), "ON") {
            let mut cursor = 2;
            if keyword(tokens.get(cursor), "FOREIGN") {
                cursor += 1;
            }
            let column = keyword(tokens.get(cursor), "COLUMN");
            if !column && !keyword(tokens.get(cursor), "TABLE") {
                continue;
            }
            cursor += 1;
            let mut names = qualified_name(&tokens, &mut cursor);
            if !keyword(tokens.get(cursor), "IS") {
                continue;
            }
            if column {
                if let Some(name) = names.pop().filter(|_| matches_table(&names)) {
                    presence.commented.insert(name);
                }
            } else if matches_table(&names) {
                presence.has_table_comment = true;
            }
            continue;
        }
        if !keyword(tokens.first(), "CREATE") {
            continue;
        }
        let mut cursor = 1;
        let mut foreign = false;
        while ["OR", "REPLACE", "TEMP", "TEMPORARY", "UNLOGGED", "GLOBAL", "LOCAL", "PARTITIONED", "FOREIGN"]
            .iter()
            .any(|modifier| keyword(tokens.get(cursor), modifier))
        {
            foreign |= keyword(tokens.get(cursor), "FOREIGN");
            cursor += 1;
        }
        if !keyword(tokens.get(cursor), "TABLE") {
            continue;
        }
        cursor += 1;
        if keyword(tokens.get(cursor), "IF")
            && keyword(tokens.get(cursor + 1), "NOT")
            && keyword(tokens.get(cursor + 2), "EXISTS")
        {
            cursor += 3;
        }
        if !matches_table(&qualified_name(&tokens, &mut cursor)) {
            continue;
        }
        presence.is_foreign_table = foreign;
        if tokens.get(cursor) != Some(&Token::LParen) {
            continue;
        }
        let mut depth = 1usize;
        let mut field_start = cursor + 1;
        for (index, token) in tokens.iter().enumerate().skip(field_start) {
            match token {
                Token::LParen | Token::LBracket => depth += 1,
                Token::RParen | Token::RBracket => depth = depth.saturating_sub(1),
                Token::Comma if depth == 1 => field_start = index + 1,
                _ if depth == 1 && index == field_start => {
                    if let Some(name) = identifier(Some(token)) {
                        presence.declared.insert(name);
                    }
                }
                _ if depth == 1 && inline_comment(&tokens, index) => {
                    if let Some(name) = identifier(tokens.get(field_start)) {
                        presence.commented.insert(name);
                    }
                }
                _ if depth == 0 && inline_comment(&tokens, index) => presence.has_table_comment = true,
                _ => {}
            }
        }
    }
    presence
}

#[cfg(test)]
fn append_opengauss_missing_comments_to_ddl(
    ddl: &str,
    schema: &str,
    table: &str,
    table_comment: Option<&str>,
    columns: &[db::ColumnInfo],
) -> String {
    let presence = opengauss_ddl_comment_presence(ddl, schema, table);
    append_opengauss_missing_comments_with_presence(ddl, presence, schema, table, table_comment, columns)
}

fn append_opengauss_missing_comments_with_presence(
    ddl: &str,
    presence: OpengaussDdlCommentPresence,
    schema: &str,
    table: &str,
    table_comment: Option<&str>,
    columns: &[db::ColumnInfo],
) -> String {
    if ddl.trim().is_empty() {
        return ddl.to_string();
    }
    let table_ref =
        if schema.trim().is_empty() { pg_ident(table) } else { format!("{}.{}", pg_ident(schema), pg_ident(table)) };

    let mut extra = Vec::new();
    if !presence.has_table_comment {
        if let Some(comment) = table_comment.filter(|comment| !comment.trim().is_empty()) {
            let target_kind = if presence.is_foreign_table { "FOREIGN TABLE" } else { "TABLE" };
            extra.push(format!("COMMENT ON {target_kind} {table_ref} IS {};", sql_string(comment)));
        }
    }
    for column in columns {
        if !presence.commented.contains(&column.name) {
            if let Some(comment) = column.comment.as_deref().filter(|comment| !comment.trim().is_empty()) {
                extra.push(format!(
                    "COMMENT ON COLUMN {table_ref}.{} IS {};",
                    pg_ident(&column.name),
                    sql_string(comment)
                ));
            }
        }
    }

    if extra.is_empty() {
        return ddl.to_string();
    }

    let mut result = ddl.trim_end().to_string();
    if !result.ends_with(';') {
        result.push(';');
    }
    for statement in extra {
        result.push('\n');
        result.push_str(&statement);
    }
    result
}

pub fn opengauss_table_ddl_sql(schema: &str, table: &str) -> String {
    let qualified_name = format!("{}.{}", pg_ident(schema), pg_ident(table));
    format!("SELECT pg_get_tabledef({})", sql_string(&qualified_name))
}

/// openGauss 6.x `pg_get_tabledef` can concatenate comment text into a
/// `COMMENT ON` literal without escaping embedded single quotes. Normalize
/// only those generated comment statements; all other DDL text remains
/// untouched.
pub(crate) fn normalize_opengauss_table_ddl_comments(ddl: &str) -> String {
    let mut normalized = String::with_capacity(ddl.len());
    for line in ddl.split_inclusive('\n') {
        let (line_body, line_ending) = match line.strip_suffix('\n') {
            Some(body) => match body.strip_suffix('\r') {
                Some(body) => (body, "\r\n"),
                None => (body, "\n"),
            },
            None => (line, ""),
        };
        let leading = line_body.len() - line_body.trim_start_matches(|ch: char| ch.is_ascii_whitespace()).len();
        let statement = &line_body[leading..];
        if let Some(statement) = normalize_opengauss_comment_statement(statement) {
            normalized.push_str(&line_body[..leading]);
            normalized.push_str(&statement);
        } else {
            normalized.push_str(line_body);
        }
        normalized.push_str(line_ending);
    }
    normalized
}

fn normalize_opengauss_comment_statement(statement: &str) -> Option<String> {
    let uppercase = statement.to_ascii_uppercase();
    if !uppercase.starts_with("COMMENT ON ") {
        return None;
    }

    let is_pos = find_opengauss_comment_is_keyword(statement, &uppercase)?;
    let value_start = is_pos + " IS ".len();
    let value = &statement[value_start..];
    let value_leading = value.len() - value.trim_start_matches(|ch: char| ch.is_ascii_whitespace()).len();
    let value = &value[value_leading..];
    let quote_offset = match value.as_bytes() {
        [b'\'', ..] => 0,
        [b'e' | b'E', b'\'', ..] => 1,
        _ => return None,
    };
    let opening_quote = value_start + value_leading + quote_offset;
    let statement_end = statement.trim_end().len();
    let literal_end = statement[..statement_end]
        .strip_suffix(';')
        .map_or(statement_end, |without_terminator| without_terminator.len());
    if opening_quote >= literal_end {
        return None;
    }

    let closing_quote = statement[..literal_end].rfind('\'')?;
    if closing_quote <= opening_quote || !statement[closing_quote + 1..literal_end].trim().is_empty() {
        return None;
    }
    let literal = &statement[opening_quote..=closing_quote];
    if opengauss_comment_literal_is_valid(literal) {
        return Some(statement.to_string());
    }

    let raw_comment = &statement[opening_quote + 1..closing_quote];
    let escaped_comment = raw_comment.replace('\'', "''");
    let mut normalized = String::with_capacity(statement.len() + escaped_comment.len() - raw_comment.len());
    normalized.push_str(&statement[..opening_quote + 1]);
    normalized.push_str(&escaped_comment);
    normalized.push_str(&statement[closing_quote..]);
    Some(normalized)
}

fn find_opengauss_comment_is_keyword(statement: &str, uppercase: &str) -> Option<usize> {
    let mut cursor = "COMMENT ON ".len();
    while cursor + " IS ".len() <= statement.len() {
        if statement.as_bytes().get(cursor) == Some(&b'"') {
            cursor = skip_opengauss_quoted_identifier(statement, cursor);
            continue;
        }
        if uppercase.get(cursor..cursor + " IS ".len()) == Some(" IS ") {
            return Some(cursor);
        }
        cursor += statement[cursor..].chars().next()?.len_utf8();
    }
    None
}

fn skip_opengauss_quoted_identifier(sql: &str, start: usize) -> usize {
    let bytes = sql.as_bytes();
    let mut cursor = start + 1;
    while cursor < bytes.len() {
        if bytes[cursor] == b'"' {
            if bytes.get(cursor + 1) == Some(&b'"') {
                cursor += 2;
            } else {
                return cursor + 1;
            }
        } else {
            cursor += 1;
        }
    }
    bytes.len()
}

fn opengauss_comment_literal_is_valid(literal: &str) -> bool {
    let bytes = literal.as_bytes();
    if bytes.len() < 2 || bytes.first() != Some(&b'\'') || bytes.last() != Some(&b'\'') {
        return false;
    }

    let mut cursor = 1;
    while cursor < bytes.len() - 1 {
        if bytes[cursor] == b'\'' {
            if cursor + 1 < bytes.len() - 1 && bytes[cursor + 1] == b'\'' {
                cursor += 2;
            } else {
                return false;
            }
        } else {
            cursor += 1;
        }
    }
    true
}

fn append_postgres_trigger_definitions(mut ddl: String, trigger_definitions: &[String]) -> String {
    for definition in
        trigger_definitions.iter().map(|definition| definition.trim()).filter(|definition| !definition.is_empty())
    {
        ddl = ddl.trim_end().to_string();
        if !ddl.ends_with(';') {
            ddl.push(';');
        }
        ddl.push_str("\n\n");
        ddl.push_str(definition);
        if !definition.ends_with(';') {
            ddl.push(';');
        }
    }
    ddl
}

fn append_opengauss_trigger_definitions(mut ddl: String, trigger_definitions: &[String]) -> String {
    for definition in
        trigger_definitions.iter().map(|definition| definition.trim()).filter(|definition| !definition.is_empty())
    {
        ddl = ddl.trim_end().to_string();
        if !ddl.ends_with(';') {
            ddl.push(';');
        }
        ddl.push_str("\n\n");
        ddl.push_str(definition);
        if !definition.ends_with(';') {
            ddl.push(';');
        }
    }
    ddl
}

/// Cloudberry's native `pg_get_tabledef` (a community-maintained PL/pgSQL
/// function most Cloudberry/Greenplum installs have, not a built-in) renders
/// exactly one relation — for a partitioned table it emits that table's own
/// `CREATE TABLE ... PARTITION BY ...`, never its partitions' own `CREATE
/// TABLE ... PARTITION OF ...` statements, regardless of whether the table
/// was created with classic Greenplum or PostgreSQL-style declarative
/// partition syntax. When `include_partitions` is requested, fetch the same
/// partition tree the plain-Postgres path uses and append each descendant's
/// own native DDL, so Cloudberry's more accurate native rendering (storage
/// options, distribution policy, external-table clauses) is still used per
/// relation instead of falling back to the generic renderer for the whole
/// tree.
async fn cloudberry_native_tree_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    include_partitions: bool,
) -> Result<String, String> {
    let root_ddl = db::cloudberry::table_ddl(pool, schema, table).await?;
    if !include_partitions {
        return Ok(root_ddl);
    }
    let tree = db::postgres::fetch_postgres_partition_tree(pool, schema, table).await?;
    if tree.len() <= 1 {
        return Ok(root_ddl);
    }
    let tree_oids: HashSet<i64> = tree.iter().map(|node| node.oid).collect();
    let Some(root) =
        tree.iter().find(|node| !node.parent_oid.is_some_and(|parent_oid| tree_oids.contains(&parent_oid)))
    else {
        return Ok(root_ddl);
    };

    let mut children_by_parent: HashMap<i64, Vec<&db::postgres::PostgresPartitionTreeNode>> = HashMap::new();
    for node in &tree {
        if let Some(parent_oid) = node.parent_oid {
            children_by_parent.entry(parent_oid).or_default().push(node);
        }
    }
    for children in children_by_parent.values_mut() {
        children.sort_by(|a, b| a.table.cmp(&b.table));
    }

    let mut descendants = Vec::new();
    let mut visited: HashSet<i64> = HashSet::new();
    let mut stack: Vec<&db::postgres::PostgresPartitionTreeNode> = vec![root];
    while let Some(node) = stack.pop() {
        if !visited.insert(node.oid) {
            continue;
        }
        if node.oid != root.oid {
            descendants.push(node);
        }
        if let Some(children) = children_by_parent.get(&node.oid) {
            for child in children.iter().rev() {
                stack.push(child);
            }
        }
    }

    let mut ddl = root_ddl;
    for node in descendants {
        let child_ddl = db::cloudberry::table_ddl(pool, &node.schema, &node.table).await?;
        ddl.push('\n');
        ddl.push_str(&child_ddl);
    }
    Ok(ddl)
}

pub async fn cloudberry_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    include_partitions: bool,
) -> Result<String, String> {
    match cloudberry_native_tree_ddl(pool, schema, table, include_partitions).await {
        Ok(ddl) => Ok(ddl),
        Err(native_error) => {
            let base_ddl = pg_ddl_for_options(pool, schema, table, include_partitions).await.map_err(|fallback_error| {
                format!(
                    "Cloudberry pg_get_tabledef failed: {native_error}; PostgreSQL DDL fallback failed: {fallback_error}"
                )
            })?;
            let modifiers = db::cloudberry::table_modifiers(pool, schema, table).await.map_err(|fallback_error| {
                format!("Cloudberry pg_get_tabledef failed: {native_error}; modifier fallback failed: {fallback_error}")
            })?;
            db::cloudberry::append_table_modifiers(&base_ddl, &modifiers).map_err(|fallback_error| {
                format!(
                    "Cloudberry pg_get_tabledef failed: {native_error}; DDL rendering fallback failed: {fallback_error}"
                )
            })
        }
    }
}

pub async fn opentenbase_ddl(
    pool: &deadpool_postgres::Pool,
    schema: &str,
    table: &str,
    include_partitions: bool,
) -> Result<String, String> {
    let ddl = pg_ddl_for_options(pool, schema, table, include_partitions).await?;
    if include_partitions {
        // The rendered ddl may cover the whole partition tree (root plus
        // every partition), each as its own `CREATE [FOREIGN] TABLE`
        // statement, so distribution policies need to be looked up and
        // applied per relation rather than once for the root.
        let relations: Vec<(String, String)> = db::ddl_scan::top_level_statement_ranges(&ddl)
            .into_iter()
            .filter_map(|range| db::ddl_scan::parse_create_table_relation(&ddl[range]))
            .collect();
        return match db::opentenbase::table_distribution_for_relations(pool, &relations).await {
            Ok(distributions) => match db::opentenbase::append_distribution_clauses(&ddl, &distributions) {
                Ok(ddl) => Ok(ddl),
                Err(error) => {
                    log::warn!(
                        "[schema][opentenbase:table-ddl-distribution-render-fallback] schema={} table={} error={}",
                        schema,
                        table,
                        error
                    );
                    Ok(ddl)
                }
            },
            Err(error) => {
                log::warn!(
                    "[schema][opentenbase:table-ddl-distribution-query-fallback] schema={} table={} error={}",
                    schema,
                    table,
                    error
                );
                Ok(ddl)
            }
        };
    }
    match db::opentenbase::table_distribution(pool, schema, table).await {
        Ok(Some(distribution)) => match db::opentenbase::append_distribution_clause(&ddl, &distribution) {
            Ok(ddl) => Ok(ddl),
            Err(error) => {
                log::warn!(
                    "[schema][opentenbase:table-ddl-distribution-render-fallback] schema={} table={} error={}",
                    schema,
                    table,
                    error
                );
                Ok(ddl)
            }
        },
        Ok(None) => Ok(ddl),
        Err(error) => {
            log::warn!(
                "[schema][opentenbase:table-ddl-distribution-query-fallback] schema={} table={} error={}",
                schema,
                table,
                error
            );
            Ok(ddl)
        }
    }
}

/// Greenplum DDL renderer supporting both Greenplum 6 (classic `pg_partition` /
/// `pg_exttable` / `reloptions` / `pg_attribute_encoding`) and Greenplum 7
/// (declarative partitions + `USING ao_row|ao_column` + `reloptions` +
/// `DISTRIBUTED BY`). Any Greenplum-specific catalog lookup error degrades
/// softly to the already-rendered PostgreSQL base DDL instead of failing the
/// whole DDL view.
pub async fn greenplum_ddl(
    pool: &deadpool_postgres::Pool,
    caps: &db::greenplum::GreenplumCapabilities,
    schema: &str,
    table: &str,
    include_partitions: bool,
    include_postgres_access: bool,
) -> Result<String, String> {
    let (ddl, is_external) = if caps.is_classic_gp6() {
        let base_ddl = pg_ddl(pool, schema, table).await?;
        match db::greenplum::table_modifiers(pool, caps, schema, table, include_partitions).await {
            Ok(modifiers) => {
                let is_external = modifiers.is_external();
                let rendered = match db::greenplum::apply_table_modifiers(&base_ddl, &modifiers) {
                    Ok(rendered) => rendered,
                    Err(error) => {
                        log::warn!(
                            "[schema][greenplum:gp6-ddl-render-fallback] schema={} table={} error={}",
                            schema,
                            table,
                            error
                        );
                        base_ddl
                    }
                };
                (rendered, is_external)
            }
            Err(error) => {
                log::warn!(
                    "[schema][greenplum:gp6-modifiers-fallback] schema={} table={} error={}",
                    schema,
                    table,
                    error
                );
                (base_ddl, false)
            }
        }
    } else {
        let base_ddl = pg_ddl_for_options(pool, schema, table, include_partitions).await?;
        if include_partitions {
            let relations: Vec<(String, String)> = db::ddl_scan::top_level_statement_ranges(&base_ddl)
                .into_iter()
                .filter_map(|range| db::ddl_scan::parse_create_table_relation(&base_ddl[range]))
                .collect();
            match db::greenplum::table_modifiers_for_relations(pool, caps, &relations).await {
                Ok(modifiers_by_relation) => {
                    let root_key = (
                        if schema.trim().is_empty() { "public".to_string() } else { schema.to_string() },
                        table.to_string(),
                    );
                    let is_external = modifiers_by_relation.get(&root_key).is_some_and(|m| m.is_external());
                    let rendered = match db::greenplum::apply_tree_table_modifiers(&base_ddl, &modifiers_by_relation) {
                        Ok(rendered) => rendered,
                        Err(error) => {
                            log::warn!(
                                "[schema][greenplum:gp7-tree-render-fallback] schema={} table={} error={}",
                                schema,
                                table,
                                error
                            );
                            base_ddl
                        }
                    };
                    (rendered, is_external)
                }
                Err(error) => {
                    log::warn!(
                        "[schema][greenplum:gp7-tree-modifiers-fallback] schema={} table={} error={}",
                        schema,
                        table,
                        error
                    );
                    (base_ddl, false)
                }
            }
        } else {
            match db::greenplum::table_modifiers(pool, caps, schema, table, false).await {
                Ok(modifiers) => {
                    let is_external = modifiers.is_external();
                    let rendered = match db::greenplum::apply_table_modifiers(&base_ddl, &modifiers) {
                        Ok(rendered) => rendered,
                        Err(error) => {
                            log::warn!(
                                "[schema][greenplum:gp7-ddl-render-fallback] schema={} table={} error={}",
                                schema,
                                table,
                                error
                            );
                            base_ddl
                        }
                    };
                    (rendered, is_external)
                }
                Err(error) => {
                    log::warn!(
                        "[schema][greenplum:gp7-modifiers-fallback] schema={} table={} error={}",
                        schema,
                        table,
                        error
                    );
                    (base_ddl, false)
                }
            }
        }
    };

    if include_postgres_access && !is_external {
        match db::postgres::get_table_access(pool, schema, table).await {
            Ok(access) => return Ok(append_postgres_access_ddl(ddl, schema, table, &access)),
            Err(error) => {
                log::warn!(
                    "[schema][greenplum:table-access-ddl-fallback] schema={} table={} error={}",
                    schema,
                    table,
                    error
                );
            }
        }
    }
    Ok(ddl)
}

/// Whether a `nextval` sequence is the standard `<table>_<column>_seq` serial
/// sequence for this column, and which serial spelling it maps to.
fn postgres_serial_type_for_sequence(
    table: &str,
    table_schema: &str,
    column: &str,
    data_type: &str,
    sequence: &str,
) -> Option<&'static str> {
    // A schema-qualified reference must point into the table's own schema: a
    // shared or manually attached sequence in another schema that merely matches
    // the standard name pattern must keep its explicit default, otherwise a
    // restore would re-bind the column to a freshly created sequence.
    if let Some((sequence_schema, _)) = sequence.split_once('.') {
        let sequence_schema = sequence_schema.trim().trim_matches('"').replace("\"\"", "\"");
        if !sequence_schema.eq_ignore_ascii_case(table_schema) {
            return None;
        }
    }
    let unqualified = sequence.rsplit('.').next().unwrap_or(sequence).trim().trim_matches('"').replace("\"\"", "\"");
    if !unqualified.eq_ignore_ascii_case(&format!("{table}_{column}_seq")) {
        return None;
    }
    match data_type.trim().to_ascii_lowercase().as_str() {
        "smallint" | "int2" => Some("smallserial"),
        "integer" | "int" | "int4" => Some("serial"),
        "bigint" | "int8" => Some("bigserial"),
        _ => None,
    }
}

/// Rewrites standard serial defaults in an exported PostgreSQL table DDL.
///
/// `BIGSERIAL` is stored as `bigint DEFAULT nextval('<table>_<column>_seq'::regclass)`.
/// The renderer keeps that spelling when the metadata does not carry the serial
/// marker, which is correct for transfers (the sequence is copied separately) but
/// not for a standalone export: restoring the exported SQL would reference a
/// sequence that was never created. Rewrite only the standard serial sequence
/// name; shared/custom sequences keep their explicit default.
fn rewrite_postgres_standard_serial_defaults(ddl: &str, table_schema: &str) -> String {
    let create_table = Regex::new(r#"(?i)^CREATE TABLE\s+(?:"(?:[^"]|"")*"\.)?"((?:[^"]|"")*)""#).unwrap();
    let serial_column = Regex::new(
        r#"(?i)^(\s*)"((?:[^"]|"")*)"\s+(smallint|integer|bigint)\s+DEFAULT\s+nextval\('([^']*)'::regclass\)(.*)$"#,
    )
    .unwrap();
    let mut current_table: Option<String> = None;
    let mut output = Vec::with_capacity(ddl.len());
    for line in ddl.split('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("CREATE TABLE ") {
            current_table = create_table.captures(trimmed).map(|caps| caps[1].replace("\"\"", "\""));
        } else if trimmed.starts_with(')') {
            current_table = None;
        }
        let rewritten = current_table.as_deref().and_then(|table| {
            let caps = serial_column.captures(line)?;
            let column = caps[2].replace("\"\"", "\"");
            let serial_type = postgres_serial_type_for_sequence(table, table_schema, &column, &caps[3], &caps[4])?;
            Some(format!("{}\"{}\" {}{}", &caps[1], &caps[2], serial_type, &caps[5]))
        });
        output.push(rewritten.unwrap_or_else(|| line.to_string()));
    }
    output.join("\n")
}

pub fn render_postgres_table_ddl(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    table_comment: Option<&str>,
) -> String {
    render_postgres_table_ddl_with_partition_info(
        schema,
        table,
        columns,
        indexes,
        fkeys,
        &[],
        table_comment,
        &db::postgres::PostgresTablePartitionInfo::default(),
        &db::postgres::PostgresTablePartitionLocalObjects::default(),
    )
}

fn render_postgres_table_ddl_with_partition_info(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    check_constraints: &[(String, String)],
    table_comment: Option<&str>,
    partition_info: &db::postgres::PostgresTablePartitionInfo,
    partition_local_objects: &db::postgres::PostgresTablePartitionLocalObjects,
) -> String {
    render_postgres_table_ddl_with_constraints_and_partition_info(
        schema,
        table,
        columns,
        indexes,
        fkeys,
        &[],
        check_constraints,
        table_comment,
        partition_info,
        partition_local_objects,
    )
}

fn render_postgres_table_ddl_with_constraints_and_partition_info(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    constraints: &[db::ConstraintInfo],
    check_constraints: &[(String, String)],
    table_comment: Option<&str>,
    partition_info: &db::postgres::PostgresTablePartitionInfo,
    partition_local_objects: &db::postgres::PostgresTablePartitionLocalObjects,
) -> String {
    let table_name = format!("{}.{}", pg_ident(schema), pg_ident(table));
    let partition_parent = partition_info
        .is_partition
        .then(|| {
            Some((
                partition_info.parent_schema.as_deref()?,
                partition_info.parent_table.as_deref()?,
                partition_info.bound.as_deref()?,
            ))
        })
        .flatten();
    let is_partition = partition_parent.is_some();
    let mut definition_lines = if is_partition {
        Vec::new()
    } else {
        columns
            .iter()
            .map(|c| {
                let serial_type = match c.extra.as_deref().map(str::trim) {
                    Some("smallserial") => Some("smallserial"),
                    Some("serial") => Some("serial"),
                    Some("bigserial") => Some("bigserial"),
                    _ => None,
                };
                let mut line = format!("  {} {}", pg_ident(&c.name), serial_type.unwrap_or(&c.data_type));
                // Like format_type, the PostgreSQL catalog query already quotes the qualified name.
                if let Some(collation) = &c.collation {
                    line.push_str(" COLLATE ");
                    line.push_str(collation);
                }
                let generated_clause = c
                    .extra
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && value.to_ascii_lowercase().starts_with("generated "));
                if let Some(extra) = generated_clause {
                    line.push_str(&format!(" {extra}"));
                }
                if !c.is_nullable {
                    line.push_str(" NOT NULL");
                }
                if generated_clause.is_none() && serial_type.is_none() {
                    if let Some(ref def) = c.column_default {
                        line.push_str(&format!(" DEFAULT {def}"));
                    }
                }
                line
            })
            .collect::<Vec<_>>()
    };

    let primary_constraints = constraints
        .iter()
        .filter(|constraint| constraint.constraint_type == "PRIMARY KEY" && !constraint.definition.trim().is_empty())
        .collect::<Vec<_>>();
    let unique_constraints = constraints
        .iter()
        .filter(|constraint| constraint.constraint_type == "UNIQUE" && !constraint.definition.trim().is_empty())
        .collect::<Vec<_>>();
    if !is_partition || partition_local_objects.has_primary_key {
        if primary_constraints.is_empty() {
            // The partition-tree / View DDL path has indexes but no full
            // constraint definitions. Index keys preserve catalog order and
            // already exclude INCLUDE columns; table columns are in physical
            // order. Keep the column-based fallback for missing key metadata.
            let pks: Vec<&str> = indexes
                .iter()
                .find(|index| index.is_primary && !index.columns.is_empty())
                .map(|index| index.columns.iter().map(String::as_str).collect())
                .unwrap_or_else(|| columns.iter().filter(|c| c.is_primary_key).map(|c| c.name.as_str()).collect());
            if !pks.is_empty() {
                definition_lines.push(format!(
                    "  PRIMARY KEY ({})",
                    pks.iter().map(|key| pg_ident(key)).collect::<Vec<_>>().join(", ")
                ));
            }
        } else {
            for constraint in &primary_constraints {
                definition_lines.push(format!(
                    "  CONSTRAINT {} {}",
                    pg_ident(&constraint.name),
                    constraint.definition.trim()
                ));
            }
        }
    }
    // View DDL reads local definitions in the partition-tree batch instead of
    // fetching the full constraint list for each relation. This also covers
    // ordinary tables, which are represented by a single tree node.
    if unique_constraints.is_empty() {
        for (name, definition) in &partition_local_objects.unique_constraint_definitions {
            definition_lines.push(format!("  CONSTRAINT {} {}", pg_ident(name), definition.trim()));
        }
    }
    for constraint in unique_constraints {
        if is_partition && !partition_local_objects.unique_constraints.contains(&constraint.name) {
            continue;
        }
        definition_lines.push(format!("  CONSTRAINT {} {}", pg_ident(&constraint.name), constraint.definition.trim()));
    }
    let mut not_valid_foreign_keys = Vec::new();
    for fk_group in group_foreign_keys_by_name(fkeys) {
        let Some(first_fk) = fk_group.first() else {
            continue;
        };
        if is_partition && !partition_local_objects.foreign_keys.contains(&first_fk.name) {
            continue;
        }
        let columns = fk_group.iter().map(|fk| pg_ident(&fk.column)).collect::<Vec<_>>().join(", ");
        let ref_columns = fk_group.iter().map(|fk| pg_ident(&fk.ref_column)).collect::<Vec<_>>().join(", ");
        let referenced_schema =
            first_fk.ref_schema.as_deref().filter(|value| !value.trim().is_empty()).unwrap_or(schema);
        let referenced_table = format!("{}.{}", pg_ident(referenced_schema), pg_ident(&first_fk.ref_table));
        let native_definition = constraints
            .iter()
            .find(|constraint| constraint.constraint_type == "FOREIGN KEY" && constraint.name == first_fk.name)
            .map(|constraint| constraint.definition.as_str())
            .or_else(|| partition_local_objects.foreign_key_definitions.get(&first_fk.name).map(String::as_str));
        // Keep our schema-qualified relation and ordered column pairs, but
        // preserve every native option after REFERENCES (...). The scanner
        // also handles parentheses inside quoted identifiers.
        let suffix = native_definition
            .and_then(|definition| {
                let columns_end = db::ddl_scan::find_top_level_paren_close(definition, 0)?;
                let references_end = db::ddl_scan::find_top_level_paren_close(definition, columns_end)?;
                Some(definition[references_end..].trim_end().to_string())
            })
            .unwrap_or_else(|| {
                let mut suffix = String::new();
                if let Some(action) = first_fk.on_update.as_deref() {
                    suffix.push_str(&format!(" ON UPDATE {action}"));
                }
                if let Some(action) = first_fk.on_delete.as_deref() {
                    suffix.push_str(&format!(" ON DELETE {action}"));
                }
                suffix
            });
        let definition = format!("FOREIGN KEY ({columns}) REFERENCES {referenced_table}({ref_columns}){suffix}");
        if is_not_valid_constraintdef(&definition) {
            not_valid_foreign_keys.push((first_fk.name.as_str(), definition));
        } else {
            definition_lines.push(format!("  CONSTRAINT {} {definition}", pg_ident(&first_fk.name)));
        }
    }
    // `pg_get_constraintdef` appends ` NOT VALID` for an unvalidated CHECK
    // constraint, but that suffix is only legal after `ALTER TABLE ADD
    // CONSTRAINT` — it's a syntax error inside a `CREATE TABLE` column list.
    // Emit those as a separate statement below instead, so the constraint's
    // unvalidated state round-trips instead of producing invalid DDL.
    let mut not_valid_check_constraints: Vec<(&str, &str)> = Vec::new();
    for (name, definition) in check_constraints {
        if is_partition && !partition_local_objects.check_constraints.contains(name) {
            continue;
        }
        let definition = definition.trim();
        if is_not_valid_constraintdef(definition) {
            not_valid_check_constraints.push((name.as_str(), definition));
            continue;
        }
        definition_lines.push(format!("  CONSTRAINT {} {}", pg_ident(name), definition));
    }
    if is_partition {
        // A partition can override a column's default independently of the
        // parent; PostgreSQL only accepts that override through `column_name
        // WITH OPTIONS DEFAULT ...` since the partition's own column list is
        // otherwise inherited (and thus omitted) from the parent's.
        for column in columns {
            if partition_local_objects.column_defaults.get(&column.name)
                != Some(&db::postgres::PostgresColumnDefaultState::Overridden)
            {
                continue;
            }
            let Some(default) = column.column_default.as_deref() else {
                continue;
            };
            definition_lines.push(format!("  {} WITH OPTIONS DEFAULT {default}", pg_ident(&column.name)));
        }
    }

    let create = if partition_info.is_foreign { "CREATE FOREIGN TABLE" } else { "CREATE TABLE" };
    let mut ddl = if let Some((parent_schema, parent_table, bound)) = partition_parent {
        let parent_name = format!("{}.{}", pg_ident(parent_schema), pg_ident(parent_table));
        let definitions = if definition_lines.is_empty() {
            String::new()
        } else {
            format!(" (\n{}\n)", definition_lines.join(",\n"))
        };
        format!("{create} {table_name} PARTITION OF {parent_name}{definitions} {bound}")
    } else {
        let mut head = format!("{create} {table_name} (\n{}\n)", definition_lines.join(",\n"));
        // A traditional-inheritance child is neither a declarative partition
        // nor a foreign table. Emit `INHERITS (parent...)` so the dependency
        // survives a structure transfer. The column list above still carries
        // the inherited columns; PostgreSQL merges them with the parents'
        // definitions (matching types/defaults merge, conflicting ones raise).
        if !partition_info.is_foreign && !partition_info.inherits_parents.is_empty() {
            let parents = partition_info
                .inherits_parents
                .iter()
                .map(|parent| format!("{}.{}", pg_ident(&parent.schema), pg_ident(&parent.table)))
                .collect::<Vec<_>>()
                .join(", ");
            head.push_str(&format!(" INHERITS ({parents})"));
        }
        head
    };
    if let Some(server) = partition_info.foreign_server.as_deref().filter(|server| !server.trim().is_empty()) {
        ddl.push_str(&format!(" SERVER {}", pg_ident(server)));
        if !partition_info.foreign_options.is_empty() {
            let options = partition_info
                .foreign_options
                .iter()
                .map(|(key, value)| format!("{} {}", pg_ident(key), sql_string(value)))
                .collect::<Vec<_>>()
                .join(", ");
            ddl.push_str(&format!(" OPTIONS ({options})"));
        }
    }
    if let Some(partition_key) = partition_info.key.as_deref().filter(|key| !key.trim().is_empty()) {
        ddl.push_str(&format!(" PARTITION BY {partition_key}"));
    }
    ddl.push_str(";\n");

    for (name, definition) in &not_valid_foreign_keys {
        ddl.push_str(&format!("\nALTER TABLE {table_name} ADD CONSTRAINT {} {};", pg_ident(name), definition));
    }
    for (name, definition) in &not_valid_check_constraints {
        ddl.push_str(&format!("\nALTER TABLE {table_name} ADD CONSTRAINT {} {};", pg_ident(name), definition));
    }

    if is_partition {
        // A dropped default has no counterpart in the PARTITION OF column
        // list syntax used above for overrides — it must be replayed as a
        // standalone statement, or restore would silently reintroduce the
        // parent's default (PostgreSQL auto-copies it onto every partition
        // at creation time unless explicitly dropped).
        for column in columns {
            if partition_local_objects.column_defaults.get(&column.name)
                == Some(&db::postgres::PostgresColumnDefaultState::Dropped)
            {
                ddl.push_str(&format!(
                    "\nALTER TABLE ONLY {table_name} ALTER COLUMN {} DROP DEFAULT;",
                    pg_ident(&column.name)
                ));
            }
        }
    }

    if let Some(comment) = table_comment.filter(|comment| !comment.trim().is_empty()) {
        ddl.push_str(&format!("\nCOMMENT ON TABLE {table_name} IS {};", sql_string(comment)));
    }

    for col in columns {
        if let Some(comment) = col.comment.as_deref().filter(|comment| !comment.is_empty()) {
            ddl.push_str(&format!(
                "\nCOMMENT ON COLUMN {table_name}.{} IS {};",
                pg_ident(&col.name),
                sql_string(comment)
            ));
        }
    }

    for idx in indexes {
        if idx.is_primary || idx.constraint_backed {
            continue;
        }
        if is_partition && !partition_local_objects.indexes.contains(&idx.name) {
            continue;
        }
        let unique = if idx.is_unique { "UNIQUE " } else { "" };
        let cols = idx
            .columns
            .iter()
            .enumerate()
            .map(|(i, c)| {
                // A real column is quoted via `pg_ident`; an expression/functional key part
                // arrives as raw expression text (the per-column `pg_get_indexdef` omits the
                // opclass — see `crates/dbx-driver-postgres/src/postgres.rs`), so quoting the whole
                // thing as an identifier would turn it into a nonexistent column reference
                // (#6295).
                let is_expr = idx.key_is_expression.get(i).copied().unwrap_or(false);
                let mut col = if is_expr { c.clone() } else { pg_ident(c) };
                // The opclass is read separately from `pg_index.indclass` for every key
                // position (including expression keys) and appended uniformly — it never
                // lives inside the expression text, so there is no duplication risk.
                if let Some(opclass) = idx.column_opclasses.get(i).and_then(|o| o.as_deref()) {
                    col.push_str(&format!(" {opclass}"));
                }
                if idx.index_type.as_deref().is_some_and(|index_type| index_type.eq_ignore_ascii_case("btree")) {
                    if let Some(options) = idx.key_options.get(i) {
                        col.push_str(&format!(
                            " {} NULLS {}",
                            if options & 1 != 0 { "DESC" } else { "ASC" },
                            if options & 2 != 0 { "FIRST" } else { "LAST" }
                        ));
                    }
                }
                col
            })
            .collect::<Vec<_>>()
            .join(", ");
        let using = idx.index_type.as_deref().map(|t| format!(" USING {t}")).unwrap_or_default();
        let include = idx
            .included_columns
            .as_deref()
            .filter(|c| !c.is_empty())
            .map(|cols| format!(" INCLUDE ({})", cols.iter().map(|c| pg_ident(c)).collect::<Vec<_>>().join(", ")))
            .unwrap_or_default();
        let filter = idx.filter.as_deref().map(|f| format!(" WHERE {f}")).unwrap_or_default();
        ddl.push_str(&format!(
            "\nCREATE {unique}INDEX {} ON {table_name}{using} ({cols}){include}{filter};",
            pg_ident(&idx.name)
        ));
        if let Some(ref c) = idx.comment {
            ddl.push_str(&format!(
                "\nCOMMENT ON INDEX {}.{} IS {};",
                pg_ident(schema),
                pg_ident(&idx.name),
                sql_string(c)
            ));
        }
    }
    ddl
}

fn sqlserver_temporal_period_mismatches(
    temporal: &db::sqlserver::SqlServerTemporalTableMetadata,
    generated_clauses: &HashMap<String, String>,
) -> bool {
    [(&temporal.start_column, "START"), (&temporal.end_column, "END")].into_iter().any(|(column, kind)| {
        column.as_deref().is_some_and(|name| {
            generated_clauses
                .get(name)
                .is_some_and(|clause| !clause.starts_with(&format!("GENERATED ALWAYS AS ROW {kind}")))
        })
    })
}

fn sqlserver_identity_clause(extra: Option<&str>) -> Option<String> {
    let extra = extra?.trim();
    let lower = extra.to_ascii_lowercase();
    if !lower.starts_with("identity") {
        return None;
    }

    let rest = extra["identity".len()..].trim_start();
    if rest.is_empty() {
        return Some("IDENTITY".to_string());
    }

    let args = rest.strip_prefix('(')?;
    let end = args.find(')')?;
    Some(format!("IDENTITY({})", args[..end].trim()))
}

fn group_foreign_keys_by_name(fkeys: &[db::ForeignKeyInfo]) -> Vec<Vec<&db::ForeignKeyInfo>> {
    let mut groups: Vec<Vec<&db::ForeignKeyInfo>> = Vec::new();
    for fk in fkeys {
        if let Some(group) = groups.iter_mut().find(|group| group.first().is_some_and(|first| first.name == fk.name)) {
            group.push(fk);
        } else {
            groups.push(vec![fk]);
        }
    }
    groups
}

pub async fn build_sqlserver_ddl(
    client: &mut db::sqlserver::SqlServerClient,
    schema: &str,
    table: &str,
) -> Result<String, String> {
    build_sqlserver_ddl_with_temporal(client, schema, table, false).await
}

async fn build_sqlserver_ddl_with_temporal(
    client: &mut db::sqlserver::SqlServerClient,
    schema: &str,
    table: &str,
    include_temporal: bool,
) -> Result<String, String> {
    // The computed-column definitions come from the same metadata query as the
    // columns, so the DDL path reads the richer driver record instead of the
    // flattened `ColumnInfo` (which cannot carry `AS (...) PERSISTED`).
    let metadata = db::sqlserver::get_column_metadata(client, schema, table).await?;
    let indexes = db::sqlserver::list_indexes(client, schema, table).await?;
    let fkeys = db::sqlserver::list_foreign_keys(client, schema, table).await?;
    let table_comment = db::sqlserver::get_table_comment(client, schema, table).await?;
    let temporal =
        if include_temporal { db::sqlserver::get_temporal_table_metadata(client, schema, table).await? } else { None };

    let columns = metadata.iter().map(|metadata| metadata.column.clone()).collect::<Vec<_>>();
    let computed_clauses = metadata
        .iter()
        .filter_map(|metadata| {
            metadata
                .computed_clause
                .as_deref()
                .map(str::trim)
                .filter(|clause| !clause.is_empty())
                .map(|clause| (metadata.column.name.clone(), clause.to_string()))
        })
        .collect::<HashMap<_, _>>();

    let generated_clauses = if include_temporal {
        metadata
            .iter()
            .filter_map(|column| {
                let kind = match column.generated_always_type {
                    1 => "START",
                    2 => "END",
                    _ => return None,
                };
                Some((
                    column.column.name.clone(),
                    format!("GENERATED ALWAYS AS ROW {kind}{}", if column.is_hidden { " HIDDEN" } else { "" }),
                ))
            })
            .collect::<HashMap<_, _>>()
    } else {
        HashMap::new()
    };
    if include_temporal && !generated_clauses.is_empty() && temporal.is_none() {
        return Err("SQL Server temporal period metadata is unavailable".to_string());
    }
    if let Some(temporal) = temporal.as_ref() {
        if sqlserver_temporal_period_mismatches(temporal, &generated_clauses) {
            return Err(
                "SQL Server temporal period and column metadata do not match; refresh the table definition".to_string()
            );
        }
    }
    Ok(render_sqlserver_table_ddl_details(
        schema,
        table,
        &columns,
        &indexes,
        &fkeys,
        table_comment.as_deref(),
        SqlServerDdlDetails {
            computed_clauses: Some(&computed_clauses),
            generated_clauses: Some(&generated_clauses),
            temporal: temporal.as_ref(),
        },
    ))
}

#[derive(Default)]
struct SqlServerDdlDetails<'a> {
    computed_clauses: Option<&'a HashMap<String, String>>,
    generated_clauses: Option<&'a HashMap<String, String>>,
    temporal: Option<&'a db::sqlserver::SqlServerTemporalTableMetadata>,
}

fn sqlserver_fk_action_clause(kind: &str, value: Option<&str>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    match value.trim().to_ascii_uppercase().as_str() {
        "CASCADE" | "SET NULL" | "SET DEFAULT" => format!(" ON {kind} {}", value.trim().to_ascii_uppercase()),
        // NO ACTION / RESTRICT are the default semantics; SQL Server only accepts NO ACTION.
        _ => String::new(),
    }
}

pub fn render_sqlserver_table_ddl(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    table_comment: Option<&str>,
) -> String {
    render_sqlserver_table_ddl_with_computed(schema, table, columns, &HashMap::new(), indexes, fkeys, table_comment)
}

/// Renders a `CREATE TABLE` script for a SQL Server table. `computed_clauses`
/// maps a column name to its `AS (expression) [PERSISTED]` definition: those
/// columns have no storable `data_type` of their own in metadata (only the
/// derived result type), so the definition is written instead of the type.
#[allow(clippy::too_many_arguments)]
pub fn render_sqlserver_table_ddl_with_computed(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    computed_clauses: &HashMap<String, String>,
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    table_comment: Option<&str>,
) -> String {
    render_sqlserver_table_ddl_details(
        schema,
        table,
        columns,
        indexes,
        fkeys,
        table_comment,
        SqlServerDdlDetails { computed_clauses: Some(computed_clauses), ..Default::default() },
    )
}

fn render_sqlserver_table_ddl_details(
    schema: &str,
    table: &str,
    columns: &[db::ColumnInfo],
    indexes: &[db::IndexInfo],
    fkeys: &[db::ForeignKeyInfo],
    table_comment: Option<&str>,
    details: SqlServerDdlDetails<'_>,
) -> String {
    let table_name = format!("{}.{}", sqlserver_ident(schema), sqlserver_ident(table));
    let mut ddl = format!("CREATE TABLE {table_name} (\n");
    if let Some(temporal) = details.temporal {
        if let (Some(schema), Some(table)) = (&temporal.parent_schema, &temporal.parent_table) {
            let parent = format!("{}.{}", sqlserver_ident(schema), sqlserver_ident(table)).chars().fold(
                String::new(),
                |mut text, character| {
                    if character.is_control() || matches!(character, '\u{2028}' | '\u{2029}') {
                        text.extend(character.escape_default());
                    } else {
                        text.push(character);
                    }
                    text
                },
            );
            ddl.insert_str(0, &format!("-- History table for {parent}\n"));
        }
    }
    let col_lines: Vec<String> = columns
        .iter()
        .map(|c| {
            // A computed column can never have a default, and its `data_type`
            // is only the derived result type: rendering either would emit a
            // table that differs from the one being scripted.
            if let Some(clause) = details
                .computed_clauses
                .and_then(|clauses| clauses.get(&c.name))
                .map(String::as_str)
                .map(str::trim)
                .filter(|clause| !clause.is_empty())
            {
                let mut line = format!("  {} {clause}", sqlserver_ident(&c.name));
                if !c.is_nullable {
                    line.push_str(" NOT NULL");
                }
                return line;
            }
            let mut line = format!("  {} {}", sqlserver_ident(&c.name), c.data_type);
            if let Some(identity) = sqlserver_identity_clause(c.extra.as_deref()) {
                line.push_str(&format!(" {identity}"));
            }
            if let Some(clause) = details.generated_clauses.and_then(|clauses| clauses.get(&c.name)) {
                line.push_str(&format!(" {clause}"));
            }
            if !c.is_nullable {
                line.push_str(" NOT NULL");
            }
            if let Some(ref def) = c.column_default {
                line.push_str(&format!(" DEFAULT {def}"));
            }
            line
        })
        .collect();
    ddl.push_str(&col_lines.join(",\n"));

    // Prefer the primary index's own key list over the flattened column flags:
    // it carries the key order and per-key sort direction that the column rows
    // cannot represent.
    let primary_index = indexes.iter().find(|idx| idx.is_primary && !idx.columns.is_empty());
    let primary_keys: Vec<String> = match primary_index {
        Some(idx) => crate::schema_diff::sqlserver_index_keys(idx),
        None => columns.iter().filter(|c| c.is_primary_key).map(|c| sqlserver_ident(&c.name)).collect(),
    };
    if !primary_keys.is_empty() {
        ddl.push_str(&format!(",\n  PRIMARY KEY ({})", primary_keys.join(", ")));
    }
    for fk_group in group_foreign_keys_by_name(fkeys) {
        let Some(first_fk) = fk_group.first() else {
            continue;
        };
        let columns = fk_group.iter().map(|fk| sqlserver_ident(&fk.column)).collect::<Vec<_>>().join(", ");
        let ref_columns = fk_group.iter().map(|fk| sqlserver_ident(&fk.ref_column)).collect::<Vec<_>>().join(", ");
        let ref_table = match first_fk.ref_schema.as_deref().map(str::trim) {
            Some(ref_schema) if !ref_schema.is_empty() => {
                format!("{}.{}", sqlserver_ident(ref_schema), sqlserver_ident(&first_fk.ref_table))
            }
            _ => sqlserver_ident(&first_fk.ref_table),
        };
        let on_delete = sqlserver_fk_action_clause("DELETE", first_fk.on_delete.as_deref());
        let on_update = sqlserver_fk_action_clause("UPDATE", first_fk.on_update.as_deref());
        ddl.push_str(&format!(
            ",\n  CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}({}){on_delete}{on_update}",
            sqlserver_ident(&first_fk.name),
            columns,
            ref_table,
            ref_columns
        ));
    }
    if let Some(temporal) = details.temporal {
        if let (Some(start), Some(end)) = (&temporal.start_column, &temporal.end_column) {
            ddl.push_str(&format!(
                ",\n  PERIOD FOR SYSTEM_TIME ({}, {})",
                sqlserver_ident(start),
                sqlserver_ident(end)
            ));
        }
    }
    ddl.push_str("\n)");
    if let Some(temporal) = details.temporal.filter(|metadata| metadata.temporal_type == 2) {
        if let (Some(schema), Some(table)) = (&temporal.history_schema, &temporal.history_table) {
            ddl.push_str(&format!(
                " WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = {}.{}",
                sqlserver_ident(schema),
                sqlserver_ident(table)
            ));
            if let (Some(period), Some(unit)) =
                (temporal.retention_period.filter(|period| *period >= 0), temporal.retention_unit.as_deref())
            {
                if matches!(unit, "DAY" | "WEEK" | "MONTH" | "YEAR") {
                    ddl.push_str(&format!(", HISTORY_RETENTION_PERIOD = {period} {unit}"));
                }
            }
            ddl.push_str("))");
        }
    }
    ddl.push_str(";\n");

    if let Some(comment) = table_comment.filter(|comment| !comment.trim().is_empty()) {
        ddl.push_str(&format!(
            "\nEXEC sys.sp_addextendedproperty @name=N'MS_Description', @value={}, @level0type=N'SCHEMA', @level0name={}, @level1type=N'TABLE', @level1name={};",
            sqlserver_n_string(comment),
            sqlserver_n_string(schema),
            sqlserver_n_string(table)
        ));
    }

    for column in columns {
        if let Some(comment) = column.comment.as_deref().map(str::trim).filter(|comment| !comment.is_empty()) {
            ddl.push_str(&format!(
                "\nEXEC sys.sp_addextendedproperty @name=N'MS_Description', @value={}, @level0type=N'SCHEMA', @level0name={}, @level1type=N'TABLE', @level1name={}, @level2type=N'COLUMN', @level2name={};",
                sqlserver_n_string(comment),
                sqlserver_n_string(schema),
                sqlserver_n_string(table),
                sqlserver_n_string(&column.name)
            ));
        }
    }

    for idx in indexes {
        if idx.is_primary {
            continue;
        }
        let unique = if idx.is_unique { "UNIQUE " } else { "" };
        let idx_type = idx.index_type.as_deref().map(|t| format!("{t} ")).unwrap_or_default();
        let cols = crate::schema_diff::sqlserver_index_keys(idx).join(", ");
        let include = idx
            .included_columns
            .as_deref()
            .filter(|c| !c.is_empty())
            .map(|cols| {
                format!(" INCLUDE ({})", cols.iter().map(|c| sqlserver_ident(c)).collect::<Vec<_>>().join(", "))
            })
            .unwrap_or_default();
        let filter = idx.filter.as_deref().map(|f| format!(" WHERE {f}")).unwrap_or_default();
        ddl.push_str(&format!(
            "\nCREATE {unique}{idx_type}INDEX {} ON {table_name} ({cols}){include}{filter};",
            sqlserver_ident(&idx.name)
        ));
    }
    ddl
}

#[test]
fn sanitize_ddl_string_removes_nul_characters() {
    assert_eq!(
        sanitize_ddl_string("CREATE TABLE t (id INT DEFAULT 0\0\0);".to_string()),
        "CREATE TABLE t (id INT DEFAULT 0);"
    );
    assert_eq!(
        sanitize_ddl_string("CREATE TABLE t (name VARCHAR DEFAULT ''\0\0);".to_string()),
        "CREATE TABLE t (name VARCHAR DEFAULT '');"
    );
    assert_eq!(sanitize_ddl_string("no nul chars".to_string()), "no nul chars");
}

#[cfg(test)]
mod goldendb_partitioning_tests {
    use super::*;
    use serde_json::json;

    fn make_query_result(rows: Vec<Vec<serde_json::Value>>) -> db::QueryResult {
        db::QueryResult {
            columns: vec![
                "PARTITION_NAME".into(),
                "SUBPARTITION_NAME".into(),
                "PARTITION_ORDINAL_POSITION".into(),
                "PARTITION_METHOD".into(),
                "SUBPARTITION_METHOD".into(),
                "PARTITION_EXPRESSION".into(),
                "SUBPARTITION_EXPRESSION".into(),
                "PARTITION_DESCRIPTION".into(),
                "TABLE_ROWS".into(),
                "DATA_LENGTH".into(),
                "INDEX_LENGTH".into(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: Vec::new(),
            rows,
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    }

    #[test]
    fn goldendb_table_partitioning_parses_hash_partitions() {
        let result = make_query_result(vec![
            vec![
                json!("p0"),
                json!(null),
                json!(1),
                json!("HASH"),
                json!(null),
                json!("`tenant_id`"),
                json!(null),
                json!(null),
                json!(120),
                json!(16384),
                json!(8192),
            ],
            vec![
                json!("p1"),
                json!(null),
                json!("2"),
                json!("HASH"),
                json!(null),
                json!("`tenant_id`"),
                json!(null),
                json!(null),
                json!(80.0),
                json!(16384),
                json!(0),
            ],
        ]);
        let parsed = goldendb_table_partitioning_from_query_result("app_db", &result);
        assert!(parsed.is_partitioned);
        assert_eq!(parsed.strategy, Some(db::PgPartitionKind::Hash));
        assert_eq!(parsed.key_definition.as_deref(), Some("`tenant_id`"));
        assert_eq!(parsed.partitions.len(), 2);
        assert_eq!(parsed.partitions[0].name, "p0");
        assert_eq!(parsed.partitions[0].bound_definition.as_deref(), Some("HASH #1"));
        assert_eq!(parsed.partitions[0].row_estimate, Some(120));
        assert_eq!(parsed.partitions[0].total_bytes, Some(24576));
        assert!(parsed.partitions[0].is_leaf);
        assert_eq!(parsed.partitions[1].name, "p1");
        assert_eq!(parsed.partitions[1].bound_definition.as_deref(), Some("HASH #2"));
        assert_eq!(parsed.partitions[1].row_estimate, Some(80));
        assert_eq!(parsed.partitions[1].total_bytes, Some(16384));
    }

    #[test]
    fn goldendb_table_partitioning_parses_range_with_subpartitions() {
        let result = make_query_result(vec![
            vec![
                json!("p2025"),
                json!("p2025sp0"),
                json!(1),
                json!("RANGE"),
                json!("HASH"),
                json!("`created_day`"),
                json!("`id`"),
                json!("20260101"),
                json!(50),
                json!(4096),
                json!(1024),
            ],
            vec![
                json!("p2025"),
                json!("p2025sp1"),
                json!(1),
                json!("RANGE"),
                json!("HASH"),
                json!("`created_day`"),
                json!("`id`"),
                json!("20260101"),
                json!(30),
                json!(2048),
                json!(1024),
            ],
        ]);
        let parsed = goldendb_table_partitioning_from_query_result("app_db", &result);
        assert!(parsed.is_partitioned);
        assert_eq!(parsed.strategy, Some(db::PgPartitionKind::Range));
        assert_eq!(parsed.partitions.len(), 1);
        let parent = &parsed.partitions[0];
        assert_eq!(parent.name, "p2025");
        assert_eq!(parent.bound_definition.as_deref(), Some("20260101"));
        assert_eq!(parent.strategy, Some(db::PgPartitionKind::Hash));
        assert!(!parent.is_leaf);
        assert_eq!(parent.row_estimate, Some(80));
        assert_eq!(parent.total_bytes, Some(8192));
        assert_eq!(parent.children.len(), 2);
        assert_eq!(parent.children[0].name, "p2025sp0");
        assert_eq!(parent.children[1].name, "p2025sp1");
    }

    #[test]
    fn goldendb_table_partitioning_empty_rows_returns_default() {
        let result = make_query_result(vec![]);
        let parsed = goldendb_table_partitioning_from_query_result("app_db", &result);
        assert!(!parsed.is_partitioned);
        assert!(parsed.partitions.is_empty());
    }

    #[test]
    fn dameng_partition_sql_uses_exact_identifiers_and_selects_high_value_first() {
        let status_all = dameng_partition_status_sql("App's", "Order's", false);
        assert!(status_all.contains("FROM ALL_PART_TABLES"));
        assert!(status_all.contains("OWNER = 'App''s' AND TABLE_NAME = 'Order''s'"));

        let status_blank = dameng_partition_status_sql("", "SALES", false);
        assert!(status_blank.contains("OWNER = NVL(SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA'), USER)"));

        let status_user = dameng_partition_status_sql("APP", "SALES", true);
        assert!(status_user.contains("FROM USER_PART_TABLES WHERE TABLE_NAME = 'SALES'"));

        let parts_sql = dameng_tab_partitions_sql("APP", "SALES", false);
        assert!(
            parts_sql.contains("SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, PARTITION_POSITION, NUM_ROWS")
        );
        let subparts_sql = dameng_tab_subpartitions_sql("APP", "SALES", true);
        assert!(subparts_sql.contains(
            "SELECT /*+ PARALLEL(1) */ HIGH_VALUE, PARTITION_NAME, SUBPARTITION_NAME, SUBPARTITION_POSITION"
        ));
        assert!(subparts_sql.contains("FROM USER_TAB_SUBPARTITIONS"));

        assert!(dameng_user_views_allowed("", Some("OTHER")));
        assert!(dameng_user_views_allowed("app", Some("APP")));
        assert!(!dameng_user_views_allowed("SALES", Some("APP")));
    }

    #[test]
    fn dameng_table_partitioning_parses_range_with_composite_subpartitions() {
        let table_info = make_query_result(vec![vec![json!("RANGE"), json!("LIST")]]);
        let part_keys = make_query_result(vec![vec![json!("SALE_DATE")]]);
        let subpart_keys = make_query_result(vec![vec![json!("REGION")]]);
        let partitions = make_query_result(vec![
            vec![json!("DATETIME'2026-01-01 00:00:00'"), json!("P2025"), json!(1), json!(1200)],
            vec![json!("MAXVALUE"), json!("PMAX"), json!(2), json!(0)],
        ]);
        let subpartitions = make_query_result(vec![
            vec![json!("'EAST'"), json!("P2025"), json!("P2025_EAST"), json!(1)],
            vec![json!("DEFAULT"), json!("P2025"), json!("P2025_DEF"), json!(2)],
        ]);

        let parsed = dameng_table_partitioning_from_query_results(
            "APP",
            &table_info,
            Some(&part_keys),
            Some(&subpart_keys),
            &partitions,
            Some(&subpartitions),
        );

        assert!(parsed.is_partitioned);
        assert_eq!(parsed.strategy, Some(db::PgPartitionKind::Range));
        assert_eq!(parsed.key_columns, vec!["SALE_DATE"]);
        assert_eq!(parsed.key_definition.as_deref(), Some("RANGE (SALE_DATE)"));
        assert_eq!(parsed.partitions.len(), 2);

        let p2025 = &parsed.partitions[0];
        assert_eq!(p2025.schema, "APP");
        assert_eq!(p2025.name, "P2025");
        assert_eq!(p2025.bound_definition.as_deref(), Some("VALUES LESS THAN (DATETIME'2026-01-01 00:00:00')"));
        assert_eq!(p2025.row_estimate, Some(1200));
        assert!(!p2025.is_leaf);
        assert_eq!(p2025.strategy, Some(db::PgPartitionKind::List));
        assert_eq!(p2025.key_definition.as_deref(), Some("LIST (REGION)"));
        assert_eq!(p2025.children.len(), 2);
        assert_eq!(p2025.children[0].name, "P2025_EAST");
        assert_eq!(p2025.children[0].bound_definition.as_deref(), Some("VALUES ('EAST')"));
        assert_eq!(p2025.children[1].name, "P2025_DEF");
        assert_eq!(p2025.children[1].bound, Some(db::PgPartitionBound::Default));

        let pmax = &parsed.partitions[1];
        assert!(pmax.is_leaf);
        assert_eq!(pmax.bound_definition.as_deref(), Some("VALUES LESS THAN (MAXVALUE)"));
        assert_eq!(pmax.row_estimate, Some(0));
    }

    #[test]
    fn dameng_table_partitioning_parses_list_default_and_hash_and_empty() {
        let list_info = make_query_result(vec![vec![json!("LIST"), json!("NONE")]]);
        let list_keys = make_query_result(vec![vec![json!("REGION")]]);
        let list_parts = make_query_result(vec![
            vec![json!("'CN', 'SG'"), json!("P_APAC"), json!(1), json!(null)],
            vec![json!("DEFAULT"), json!("P_OTHER"), json!(2), json!(42)],
        ]);
        let parsed_list = dameng_table_partitioning_from_query_results(
            "SYSDBA",
            &list_info,
            Some(&list_keys),
            None,
            &list_parts,
            None,
        );
        assert!(parsed_list.is_partitioned);
        assert_eq!(parsed_list.strategy, Some(db::PgPartitionKind::List));
        assert_eq!(parsed_list.default_partition.as_deref(), Some("P_OTHER"));
        assert_eq!(parsed_list.partitions[0].bound_definition.as_deref(), Some("VALUES ('CN', 'SG')"));
        assert_eq!(parsed_list.partitions[1].bound, Some(db::PgPartitionBound::Default));

        let hash_info = make_query_result(vec![vec![json!("HASH"), json!("NONE")]]);
        let hash_parts = make_query_result(vec![vec![json!(null), json!("DMHASHPART0"), json!(1), json!(10)]]);
        let parsed_hash =
            dameng_table_partitioning_from_query_results("SYSDBA", &hash_info, None, None, &hash_parts, None);
        assert_eq!(parsed_hash.strategy, Some(db::PgPartitionKind::Hash));
        assert_eq!(parsed_hash.partitions[0].bound_definition.as_deref(), Some("HASH #1"));

        let empty = dameng_table_partitioning_from_query_results(
            "SYSDBA",
            &make_query_result(vec![]),
            None,
            None,
            &make_query_result(vec![]),
            None,
        );
        assert!(!empty.is_partitioned);
        assert!(empty.partitions.is_empty());
    }
}
