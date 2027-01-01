use crate::db;
use crate::query::{agent_execute_query_params, QueryExecutionOptions, AGENT_PROTOCOL_MAX_ROWS};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use super::{metadata_recovery, query_result_cell_string, sql_string, DatabaseType, MetadataErrorAction};

#[derive(Clone, Copy)]
enum ExtensionCatalog {
    Sys,
    Pg,
}

impl ExtensionCatalog {
    fn catalog_name(self) -> &'static str {
        match self {
            Self::Sys => "sys_catalog",
            Self::Pg => "pg_catalog",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Self::Sys => "sys",
            Self::Pg => "pg",
        }
    }
}

const RELTUPLES_ESTIMATE: &str = "CAST(CASE WHEN c.reltuples < 0 THEN 0 ELSE c.reltuples END AS BIGINT)";

pub(super) fn object_statistics_query_plan(schema: &str) -> Vec<super::ObjectStatisticsAttempt> {
    vec![
        ("catalog", object_statistics_sql(schema), true),
        // Some V8 servers lack sys_total_relation_size(oid). Page statistics
        // are an estimate, may be stale, and exclude indexes and TOAST storage.
        (
            "estimated-pages",
            object_statistics_columns_sql(
                schema,
                RELTUPLES_ESTIMATE,
                "CAST(c.relpages AS BIGINT) * CAST(current_setting('block_size') AS BIGINT)",
            ),
            true,
        ),
        // SQL Server mode on V8 can reject both float4 -> bigint (reltuples)
        // and int4 -> bigint (relpages). Both functions already return bigint.
        (
            "live-tuples",
            object_statistics_columns_sql(
                schema,
                "sys_catalog.sys_stat_get_live_tuples(c.oid)",
                "pg_catalog.pg_total_relation_size(c.oid)",
            ),
            true,
        ),
    ]
}

pub(super) fn object_statistics_sql(schema: &str) -> String {
    object_statistics_columns_sql(schema, RELTUPLES_ESTIMATE, "sys_total_relation_size(c.oid)")
}

fn object_statistics_columns_sql(schema: &str, rows_expression: &str, size_expression: &str) -> String {
    format!(
        "SELECT c.relname, n.nspname, \
                {rows_expression} AS estimated_rows, \
                CAST({size_expression} AS BIGINT) AS total_bytes \
         FROM sys_catalog.sys_class c \
         JOIN sys_catalog.sys_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = {} AND c.relkind IN ('r','m','f','p') \
         ORDER BY c.relname",
        sql_string(schema),
    )
}

fn list_extensions_sql(schema: Option<&str>, catalog: ExtensionCatalog) -> String {
    let catalog_name = catalog.catalog_name();
    let prefix = catalog.prefix();
    let schema_filter = schema
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|schema| format!("WHERE n.nspname = {}", sql_string(schema)))
        .unwrap_or_default();
    let order_by = if schema_filter.is_empty() { "n.nspname, e.extname" } else { "e.extname" };
    format!(
        "SELECT e.extname, COALESCE(e.extversion, '') AS extversion, d.description, n.nspname \
         FROM {catalog_name}.{prefix}_extension e \
         JOIN {catalog_name}.{prefix}_namespace n ON n.oid = e.extnamespace \
         LEFT JOIN {catalog_name}.{prefix}_description d ON d.objoid = e.oid AND d.objsubid = 0 \
         {schema_filter} \
         ORDER BY {order_by}"
    )
}

fn list_available_extensions_sql(catalog: ExtensionCatalog) -> String {
    let catalog_name = catalog.catalog_name();
    let prefix = catalog.prefix();
    format!(
        "SELECT name, default_version, comment \
         FROM {catalog_name}.{prefix}_available_extensions \
         WHERE installed_version IS NULL \
         ORDER BY name"
    )
}

async fn query_result(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    sql: &str,
    max_rows: usize,
    timeout_duration: Option<Duration>,
) -> Result<db::QueryResult, String> {
    let params = agent_execute_query_params(
        sql,
        if database.is_empty() { None } else { Some(database) },
        None,
        QueryExecutionOptions { max_rows: Some(max_rows), ..Default::default() },
    );
    let mut client = client.lock().await;
    client.execute_query_with_timeout(params, timeout_duration).await
}

async fn query_result_with_catalog_fallback(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    sys_sql: String,
    pg_sql: String,
    max_rows: usize,
    timeout_duration: Option<Duration>,
) -> Result<db::QueryResult, String> {
    match query_result(client.clone(), database, &sys_sql, max_rows, timeout_duration).await {
        Ok(result) => Ok(result),
        Err(sys_error) => query_result(client, database, &pg_sql, max_rows, timeout_duration)
            .await
            .map_err(|pg_error| format!("{sys_error}; pg_catalog fallback failed: {pg_error}")),
    }
}

fn schema_comments_sql(catalog: ExtensionCatalog) -> String {
    let catalog_name = catalog.catalog_name();
    let prefix = catalog.prefix();
    let namespace = format!("{catalog_name}.{prefix}_namespace");
    format!(
        "SELECT n.nspname, d.description \
         FROM {namespace} n \
         JOIN {catalog_name}.{prefix}_description d ON d.objoid = n.oid \
          AND d.objsubid = 0 AND d.classoid = '{namespace}'::regclass"
    )
}

pub(super) async fn list_schema_infos(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    show_system_schemas: bool,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::SchemaInfo>, String> {
    // The agent owns mode-specific discovery (including information_schema in
    // MySQL mode). A catalog lookup must never add, drop or reorder its names.
    let names = client
        .lock()
        .await
        .list_schemas_filtered::<Vec<String>>(database, None, show_system_schemas, timeout_duration)
        .await?;
    if names.is_empty() {
        return Ok(Vec::new());
    }

    let mut comments = HashMap::new();
    for catalog in [ExtensionCatalog::Sys, ExtensionCatalog::Pg] {
        let sql = schema_comments_sql(catalog);
        let result = match query_result(client.clone(), database, &sql, AGENT_PROTOCOL_MAX_ROWS, timeout_duration).await
        {
            // A compatibility view can have a different regclass from the
            // catalog that owns the descriptions.
            Ok(result) if result.rows.is_empty() => continue,
            Ok(result) => result,
            Err(error) => {
                // Missing catalog or insufficient privileges are non-fatal, but
                // let the caller recover a failed connection or session.
                let recovery = metadata_recovery(Some(DatabaseType::Kingbase), &error, false);
                if recovery.action != MetadataErrorAction::Return || crate::query::is_connection_error(&error) {
                    return Err(error);
                }
                continue;
            }
        };
        comments.extend(result.rows.iter().filter_map(|row| {
            let name = query_result_cell_string(row, 0)?;
            let comment = query_result_cell_string(row, 1).filter(|s| !s.trim().is_empty())?;
            Some((name, comment))
        }));
        break;
    }
    Ok(names.into_iter().map(|name| db::SchemaInfo { comment: comments.remove(&name), name }).collect())
}

pub(super) async fn list_extensions(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    schema: Option<&str>,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ExtensionInfo>, String> {
    let result = query_result_with_catalog_fallback(
        client,
        database,
        list_extensions_sql(schema, ExtensionCatalog::Sys),
        list_extensions_sql(schema, ExtensionCatalog::Pg),
        10_000,
        timeout_duration,
    )
    .await?;
    Ok(extension_infos_from_query_result(result, true))
}

pub(super) async fn list_available_extensions(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::ExtensionInfo>, String> {
    let result = query_result_with_catalog_fallback(
        client,
        database,
        list_available_extensions_sql(ExtensionCatalog::Sys),
        list_available_extensions_sql(ExtensionCatalog::Pg),
        10_000,
        timeout_duration,
    )
    .await?;
    Ok(extension_infos_from_query_result(result, false))
}

/// Lists event triggers over a Kingbase agent connection. KingbaseES ships
/// `pg_event_trigger`, so the same catalog query works; the sys/pg catalog
/// fallback mirrors `list_extensions`. `tags`/`source` are not fetched over the
/// agent path (text[] marshalling + `pg_get_eventtriggerdef` availability vary),
/// so the details dialog's field-driven DDL rebuild covers them.
pub(super) async fn list_event_triggers(
    client: Arc<db::agent_driver::PooledAgentClient>,
    database: &str,
    timeout_duration: Option<Duration>,
) -> Result<Vec<db::EventTriggerInfo>, String> {
    let result = query_result_with_catalog_fallback(
        client,
        database,
        event_triggers_sql(ExtensionCatalog::Sys),
        event_triggers_sql(ExtensionCatalog::Pg),
        10_000,
        timeout_duration,
    )
    .await?;
    Ok(event_trigger_infos_from_query_result(result))
}

fn event_triggers_sql(catalog: ExtensionCatalog) -> String {
    let cat = catalog.catalog_name();
    format!(
        "SELECT e.evtname, \
         e.evtevent, \
         COALESCE(r.rolname, '') AS owner, \
         COALESCE(format('%I.%I(%s)', pn.nspname, p.proname, pg_get_function_arguments(p.oid)), '') AS function, \
         e.evtenabled::text AS enabled, \
         NULL::text AS tags, \
         obj_description(e.oid, 'pg_event_trigger') AS comment, \
         NULL::text AS source \
         FROM {cat}.pg_event_trigger e \
         LEFT JOIN {cat}.pg_roles r ON r.oid = e.evtowner \
         LEFT JOIN {cat}.pg_proc p ON p.oid = e.evtfoid \
         LEFT JOIN {cat}.pg_namespace pn ON pn.oid = p.pronamespace \
         ORDER BY e.evtname"
    )
}

fn event_trigger_infos_from_query_result(result: db::QueryResult) -> Vec<db::EventTriggerInfo> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            let name = query_result_cell_string(&row, 0)?;
            Some(db::EventTriggerInfo {
                name,
                event: query_result_cell_string(&row, 1).unwrap_or_default(),
                owner: query_result_cell_string(&row, 2).filter(|s| !s.is_empty()),
                function: query_result_cell_string(&row, 3).filter(|s| !s.is_empty()),
                enabled: query_result_cell_string(&row, 4).filter(|s| !s.is_empty()),
                tags: None,
                comment: query_result_cell_string(&row, 6).filter(|s| !s.is_empty()),
                source: None,
            })
        })
        .collect()
}

fn extension_infos_from_query_result(result: db::QueryResult, include_schema: bool) -> Vec<db::ExtensionInfo> {
    result
        .rows
        .into_iter()
        .filter_map(|row| {
            let name = query_result_cell_string(&row, 0)?;
            let version = query_result_cell_string(&row, 1).unwrap_or_default();
            let comment = query_result_cell_string(&row, 2).filter(|value| !value.trim().is_empty());
            let schema = include_schema.then(|| query_result_cell_string(&row, 3)).flatten();
            Some(db::ExtensionInfo { name, version, comment, schema })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_statistics_sql_uses_native_catalogs() {
        let sql = object_statistics_sql("core's");

        assert!(sql.contains("sys_catalog.sys_class"));
        assert!(sql.contains("sys_catalog.sys_namespace"));
        assert!(sql.contains("sys_total_relation_size"));
        assert!(sql.contains("n.nspname = 'core''s'"));
    }

    #[test]
    fn extension_sql_uses_sys_catalog_and_escapes_schema() {
        let sql = list_extensions_sql(Some("app's"), ExtensionCatalog::Sys);

        assert!(sql.contains("FROM sys_catalog.sys_extension e"));
        assert!(sql.contains("JOIN sys_catalog.sys_namespace n"));
        assert!(sql.contains("LEFT JOIN sys_catalog.sys_description d"));
        assert!(sql.contains("WHERE n.nspname = 'app''s'"));
    }

    #[test]
    fn available_extension_sql_supports_pg_catalog_fallback() {
        let sql = list_available_extensions_sql(ExtensionCatalog::Pg);

        assert!(sql.contains("FROM pg_catalog.pg_available_extensions"));
        assert!(sql.contains("WHERE installed_version IS NULL"));
    }

    #[test]
    fn extension_infos_map_installed_extensions() {
        let result = db::QueryResult {
            columns: vec![
                "extname".to_string(),
                "extversion".to_string(),
                "description".to_string(),
                "nspname".to_string(),
            ],
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            spatial_values: vec![],
            rows: vec![vec![
                serde_json::json!("kdb_utils"),
                serde_json::json!("1.0"),
                serde_json::json!("KingBase utilities"),
                serde_json::json!("public"),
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

        let extensions = extension_infos_from_query_result(result, true);

        assert_eq!(extensions.len(), 1);
        assert_eq!(extensions[0].name, "kdb_utils");
        assert_eq!(extensions[0].version, "1.0");
        assert_eq!(extensions[0].comment.as_deref(), Some("KingBase utilities"));
        assert_eq!(extensions[0].schema.as_deref(), Some("public"));
    }
}
