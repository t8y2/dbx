use super::{
    agent_execute_query_params, agent_metadata_timeout, cell_as_i64, cell_as_string, is_oracle_external_driver_config,
    TablePartitionStatus,
};
use crate::db;
use crate::models::connection::{jdbc_dialect_hint, ConnectionConfig, DatabaseType, JdbcDialectHint};
use crate::query::QueryExecutionOptions;
use std::collections::HashMap;
use std::time::Duration;

const MAX_PARTITION_METADATA_ROWS: usize = 10_000;
const CURRENT_SCHEMA_EXPR: &str = "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DictionaryScope {
    All,
    User,
}

/// Returns true when the connection uses Oracle-compatible partition dictionary
/// views (`ALL_PART_TABLES`, `ALL_PART_KEY_COLUMNS`, `ALL_TAB_PARTITIONS`, ...).
pub(super) fn is_oracle_partition_dialect(config: &ConnectionConfig) -> bool {
    matches!(config.db_type, DatabaseType::OceanbaseOracle | DatabaseType::Oracle)
        || jdbc_dialect_hint(config) == Some(JdbcDialectHint::OceanbaseOracle)
        || is_oracle_external_driver_config(config)
}

enum OraclePartitionQuery<'a> {
    Agent {
        client: &'a db::agent_driver::PooledAgentClient,
        database: &'a str,
        timeout: Option<Duration>,
    },
    ExternalDriver {
        session: &'a crate::plugins::PluginDriverSession,
        config: &'a ConnectionConfig,
        database: &'a str,
    },
    MysqlObOracle {
        pool: &'a db::mysql::MySqlPool,
    },
    #[cfg(test)]
    Mock {
        handler: &'a (dyn Fn(&str, usize) -> Result<db::QueryResult, String> + Sync),
    },
}

impl OraclePartitionQuery<'_> {
    async fn run(&self, sql: &str, max_rows: usize) -> Result<db::QueryResult, String> {
        match self {
            #[cfg(test)]
            Self::Mock { handler } => handler(sql, max_rows),
            Self::Agent { client, database, timeout } => {
                let mut guard = client.lock().await;
                guard
                    .execute_query_with_timeout::<db::QueryResult>(
                        agent_execute_query_params(
                            sql,
                            if database.is_empty() { None } else { Some(*database) },
                            None,
                            QueryExecutionOptions {
                                skip_server_output: true,
                                max_rows: Some(max_rows),
                                defer_lobs: false,
                                ..Default::default()
                            },
                        ),
                        *timeout,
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
                            "schema": "",
                            "sql": sql,
                            "maxRows": max_rows,
                            "deferLobs": false
                        }),
                        agent_metadata_timeout(Some(config)),
                    )
                    .await
            }
            Self::MysqlObOracle { pool } => {
                db::mysql::execute_query_with_max_rows(
                    *pool,
                    sql,
                    true,
                    Some(max_rows),
                    db::mysql::MySqlQueryDialect::for_connection(DatabaseType::OceanbaseOracle, None),
                )
                .await
            }
        }
    }
}

pub(super) async fn get_status_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout: Option<Duration>,
) -> Result<TablePartitionStatus, String> {
    let query = OraclePartitionQuery::Agent { client, database, timeout };
    get_status_with_query(&query, schema, table).await
}

pub(super) async fn get_status_external_driver(
    session: &crate::plugins::PluginDriverSession,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<TablePartitionStatus, String> {
    let query = OraclePartitionQuery::ExternalDriver { session, config, database };
    get_status_with_query(&query, schema, table).await
}

pub(super) async fn get_status_mysql_ob_oracle(
    pool: &db::mysql::MySqlPool,
    schema: &str,
    table: &str,
) -> Result<TablePartitionStatus, String> {
    let query = OraclePartitionQuery::MysqlObOracle { pool };
    get_status_with_query(&query, schema, table).await
}

pub(super) async fn get_partitioning_agent(
    client: &db::agent_driver::PooledAgentClient,
    database: &str,
    schema: &str,
    table: &str,
    timeout: Option<Duration>,
) -> Result<db::PgTablePartitioning, String> {
    let query = OraclePartitionQuery::Agent { client, database, timeout };
    get_partitioning_with_query(&query, schema, table).await
}

pub(super) async fn get_partitioning_external_driver(
    session: &crate::plugins::PluginDriverSession,
    config: &ConnectionConfig,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<db::PgTablePartitioning, String> {
    let query = OraclePartitionQuery::ExternalDriver { session, config, database };
    get_partitioning_with_query(&query, schema, table).await
}

pub(super) async fn get_partitioning_mysql_ob_oracle(
    pool: &db::mysql::MySqlPool,
    schema: &str,
    table: &str,
) -> Result<db::PgTablePartitioning, String> {
    let query = OraclePartitionQuery::MysqlObOracle { pool };
    get_partitioning_with_query(&query, schema, table).await
}

fn oracle_sql_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn owner_sql_expr(schema: &str) -> String {
    if schema.trim().is_empty() {
        CURRENT_SCHEMA_EXPR.to_string()
    } else {
        oracle_sql_string(schema)
    }
}

fn user_scope_schema_guard(schema: &str) -> String {
    if schema.trim().is_empty() {
        String::new()
    } else {
        format!(" AND {CURRENT_SCHEMA_EXPR} = {}", oracle_sql_string(schema))
    }
}

fn is_dictionary_view_unavailable(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("ora-00942")
        || lower.contains("ora-01031")
        || lower.contains("table or view does not exist")
        || lower.contains("insufficient privileges")
        || lower.contains("access denied")
}

fn is_missing_column_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("ora-00904") || lower.contains("invalid identifier") || lower.contains("unknown column")
}

fn partition_status_sql(scope: DictionaryScope, schema: &str, table: &str) -> String {
    let table_lit = oracle_sql_string(table);
    match scope {
        DictionaryScope::All => format!(
            "SELECT 1 FROM ALL_PART_TABLES WHERE OWNER = {} AND TABLE_NAME = {} AND ROWNUM = 1",
            owner_sql_expr(schema),
            table_lit,
        ),
        DictionaryScope::User => format!(
            "SELECT 1 FROM USER_PART_TABLES WHERE TABLE_NAME = {}{} AND ROWNUM = 1",
            table_lit,
            user_scope_schema_guard(schema),
        ),
    }
}

fn part_table_metadata_sql(scope: DictionaryScope, schema: &str, table: &str, include_interval: bool) -> String {
    let table_lit = oracle_sql_string(table);
    let interval_col = if include_interval { ", INTERVAL" } else { "" };
    match scope {
        DictionaryScope::All => format!(
            "SELECT OWNER, PARTITIONING_TYPE, SUBPARTITIONING_TYPE, DEF_TABLESPACE_NAME{interval_col} \
             FROM ALL_PART_TABLES \
             WHERE OWNER = {} AND TABLE_NAME = {}",
            owner_sql_expr(schema),
            table_lit,
        ),
        DictionaryScope::User => format!(
            "SELECT {CURRENT_SCHEMA_EXPR} AS OWNER, PARTITIONING_TYPE, SUBPARTITIONING_TYPE, DEF_TABLESPACE_NAME{interval_col} \
             FROM USER_PART_TABLES \
             WHERE TABLE_NAME = {}{}",
            table_lit,
            user_scope_schema_guard(schema),
        ),
    }
}

fn part_key_columns_sql(scope: DictionaryScope, owner: &str, table: &str, subpartition: bool) -> String {
    let table_lit = oracle_sql_string(table);
    match (scope, subpartition) {
        (DictionaryScope::All, false) => format!(
            "SELECT COLUMN_NAME FROM ALL_PART_KEY_COLUMNS \
             WHERE OWNER = {} AND NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            owner_sql_expr(owner),
            table_lit,
        ),
        (DictionaryScope::All, true) => format!(
            "SELECT COLUMN_NAME FROM ALL_SUBPART_KEY_COLUMNS \
             WHERE OWNER = {} AND NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            owner_sql_expr(owner),
            table_lit,
        ),
        (DictionaryScope::User, false) => format!(
            "SELECT COLUMN_NAME FROM USER_PART_KEY_COLUMNS \
             WHERE NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            table_lit,
        ),
        (DictionaryScope::User, true) => format!(
            "SELECT COLUMN_NAME FROM USER_SUBPART_KEY_COLUMNS \
             WHERE NAME = {} AND OBJECT_TYPE = 'TABLE' \
             ORDER BY COLUMN_POSITION",
            table_lit,
        ),
    }
}

fn tab_partitions_sql(scope: DictionaryScope, owner: &str, table: &str, include_details: bool) -> String {
    let table_lit = oracle_sql_string(table);
    // Keep HIGH_VALUE (Oracle LONG) strictly in the SELECT projection; never reference it in WHERE/ORDER BY/expressions.
    let detail_cols = if include_details { ", TABLESPACE_NAME, NUM_ROWS, SUBPARTITION_COUNT" } else { "" };
    match scope {
        DictionaryScope::All => format!(
            "SELECT PARTITION_NAME, PARTITION_POSITION, HIGH_VALUE{detail_cols} \
             FROM ALL_TAB_PARTITIONS \
             WHERE TABLE_OWNER = {} AND TABLE_NAME = {} \
             ORDER BY PARTITION_POSITION, PARTITION_NAME",
            owner_sql_expr(owner),
            table_lit,
        ),
        DictionaryScope::User => format!(
            "SELECT PARTITION_NAME, PARTITION_POSITION, HIGH_VALUE{detail_cols} \
             FROM USER_TAB_PARTITIONS \
             WHERE TABLE_NAME = {} \
             ORDER BY PARTITION_POSITION, PARTITION_NAME",
            table_lit,
        ),
    }
}

fn tab_subpartitions_sql(scope: DictionaryScope, owner: &str, table: &str, include_details: bool) -> String {
    let table_lit = oracle_sql_string(table);
    let detail_cols = if include_details { ", TABLESPACE_NAME, NUM_ROWS" } else { "" };
    match scope {
        DictionaryScope::All => format!(
            "SELECT PARTITION_NAME, SUBPARTITION_NAME, SUBPARTITION_POSITION, HIGH_VALUE{detail_cols} \
             FROM ALL_TAB_SUBPARTITIONS \
             WHERE TABLE_OWNER = {} AND TABLE_NAME = {} \
             ORDER BY PARTITION_NAME, SUBPARTITION_POSITION, SUBPARTITION_NAME",
            owner_sql_expr(owner),
            table_lit,
        ),
        DictionaryScope::User => format!(
            "SELECT PARTITION_NAME, SUBPARTITION_NAME, SUBPARTITION_POSITION, HIGH_VALUE{detail_cols} \
             FROM USER_TAB_SUBPARTITIONS \
             WHERE TABLE_NAME = {} \
             ORDER BY PARTITION_NAME, SUBPARTITION_POSITION, SUBPARTITION_NAME",
            table_lit,
        ),
    }
}

async fn get_status_with_query(
    query: &OraclePartitionQuery<'_>,
    schema: &str,
    table: &str,
) -> Result<TablePartitionStatus, String> {
    let all_sql = partition_status_sql(DictionaryScope::All, schema, table);
    let res = match query.run(&all_sql, 1).await {
        Ok(res) => Ok(res),
        Err(err) if is_dictionary_view_unavailable(&err) => {
            let user_sql = partition_status_sql(DictionaryScope::User, schema, table);
            query.run(&user_sql, 1).await
        }
        Err(err) => Err(err),
    };
    match res {
        Ok(res) => Ok(TablePartitionStatus {
            is_partitioned_parent: !res.rows.is_empty(),
            is_partition: false,
            is_foreign: false,
        }),
        Err(err) => {
            log::warn!("[schema][oracle:table_partition_status] schema={schema} table={table} error={err}");
            Ok(TablePartitionStatus::default())
        }
    }
}

async fn run_part_table_meta(
    query: &OraclePartitionQuery<'_>,
    scope: DictionaryScope,
    schema: &str,
    table: &str,
) -> Result<db::QueryResult, String> {
    let sql_with_interval = part_table_metadata_sql(scope, schema, table, true);
    match query.run(&sql_with_interval, 1).await {
        Ok(res) => Ok(res),
        Err(err) if is_missing_column_error(&err) => {
            let sql_basic = part_table_metadata_sql(scope, schema, table, false);
            query.run(&sql_basic, 1).await
        }
        Err(err) => Err(err),
    }
}

async fn get_partitioning_with_query(
    query: &OraclePartitionQuery<'_>,
    schema: &str,
    table: &str,
) -> Result<db::PgTablePartitioning, String> {
    let (scope, table_meta_res) = match run_part_table_meta(query, DictionaryScope::All, schema, table).await {
        Ok(res) => (DictionaryScope::All, res),
        Err(err) if is_dictionary_view_unavailable(&err) => {
            let res = run_part_table_meta(query, DictionaryScope::User, schema, table).await?;
            (DictionaryScope::User, res)
        }
        Err(err) => return Err(err),
    };

    let Some(meta_row) = table_meta_res.rows.first() else {
        return Ok(db::PgTablePartitioning::default());
    };

    let resolved_owner = cell_as_string(meta_row, 0).unwrap_or_else(|| schema.to_string());
    let part_type = cell_as_string(meta_row, 1).unwrap_or_default();
    let sub_type = cell_as_string(meta_row, 2).filter(|value| !value.eq_ignore_ascii_case("NONE"));
    let interval = cell_as_string(meta_row, 4);

    let key_columns_res =
        query.run(&part_key_columns_sql(scope, &resolved_owner, table, false), MAX_PARTITION_METADATA_ROWS).await?;
    let key_columns = extract_column_names(&key_columns_res);

    let partitions_sql = tab_partitions_sql(scope, &resolved_owner, table, true);
    let partitions_res = match query.run(&partitions_sql, MAX_PARTITION_METADATA_ROWS).await {
        Ok(res) => res,
        Err(err) if is_missing_column_error(&err) => {
            query.run(&tab_partitions_sql(scope, &resolved_owner, table, false), MAX_PARTITION_METADATA_ROWS).await?
        }
        Err(err) => return Err(err),
    };

    let has_subpartition_count = partitions_res.rows.iter().any(|row| cell_as_i64(row, 5).unwrap_or(0) > 0);
    let has_subpartitions = sub_type.is_some() || has_subpartition_count;

    let (sub_key_columns, subpartitions_res) = if has_subpartitions {
        let sub_keys = query
            .run(&part_key_columns_sql(scope, &resolved_owner, table, true), MAX_PARTITION_METADATA_ROWS)
            .await
            .map(|res| extract_column_names(&res))
            .unwrap_or_default();
        let sub_sql = tab_subpartitions_sql(scope, &resolved_owner, table, true);
        let sub_rows = match query.run(&sub_sql, MAX_PARTITION_METADATA_ROWS).await {
            Ok(res) => Some(res),
            Err(err) if is_missing_column_error(&err) => query
                .run(&tab_subpartitions_sql(scope, &resolved_owner, table, false), MAX_PARTITION_METADATA_ROWS)
                .await
                .ok(),
            Err(err) => {
                log::warn!(
                    "[schema][oracle:get_table_partitioning:subpartitions] schema={resolved_owner} table={table} error={err}"
                );
                None
            }
        };
        (sub_keys, sub_rows)
    } else {
        (Vec::new(), None)
    };

    Ok(build_oracle_table_partitioning(
        &resolved_owner,
        &part_type,
        sub_type.as_deref(),
        interval.as_deref(),
        &key_columns,
        &sub_key_columns,
        &partitions_res,
        subpartitions_res.as_ref(),
    ))
}

fn extract_column_names(result: &db::QueryResult) -> Vec<String> {
    result.rows.iter().filter_map(|row| cell_as_string(row, 0)).collect()
}

fn oracle_partition_kind(raw: Option<&str>) -> Option<db::PgPartitionKind> {
    let upper = raw?.trim().to_ascii_uppercase();
    if upper.starts_with("RANGE") {
        Some(db::PgPartitionKind::Range)
    } else if upper.starts_with("LIST") {
        Some(db::PgPartitionKind::List)
    } else if upper.starts_with("HASH") || upper.starts_with("KEY") {
        Some(db::PgPartitionKind::Hash)
    } else {
        None
    }
}

fn format_partition_key_clause(raw_type: &str, key_columns: &[String], interval: Option<&str>) -> Option<String> {
    let trimmed_type = raw_type.trim();
    if trimmed_type.is_empty() || trimmed_type.eq_ignore_ascii_case("NONE") {
        return None;
    }
    let mut clause = if key_columns.is_empty() {
        trimmed_type.to_string()
    } else {
        format!("{trimmed_type} ({})", key_columns.join(", "))
    };
    if let Some(interval_expr) = interval.map(str::trim).filter(|value| !value.is_empty()) {
        clause.push_str(&format!(" INTERVAL ({interval_expr})"));
    }
    Some(clause)
}

fn format_oracle_bound(
    raw_type: &str,
    high_value: Option<&str>,
    position: Option<i64>,
) -> (Option<db::PgPartitionBound>, Option<String>) {
    let trimmed_type = raw_type.trim();
    let upper_type = trimmed_type.to_ascii_uppercase();
    let hv = high_value.map(str::trim).filter(|value| !value.is_empty());

    if upper_type.starts_with("RANGE") {
        if let Some(value) = hv {
            return (None, Some(format!("VALUES LESS THAN ({value})")));
        }
    } else if upper_type.starts_with("LIST") {
        if let Some(value) = hv {
            if value.eq_ignore_ascii_case("DEFAULT") {
                return (Some(db::PgPartitionBound::Default), Some("DEFAULT".to_string()));
            }
            return (None, Some(format!("VALUES ({value})")));
        }
    } else if upper_type.starts_with("HASH") || upper_type.starts_with("KEY") {
        if let Some(value) = hv {
            return (None, Some(value.to_string()));
        }
        return (
            None,
            match position {
                Some(pos) => Some(format!("{trimmed_type} #{pos}")),
                None => Some(trimmed_type.to_string()),
            },
        );
    }

    if let Some(value) = hv {
        return (None, Some(value.to_string()));
    }
    let fallback = match (trimmed_type.is_empty(), position) {
        (false, Some(pos)) => Some(format!("{trimmed_type} #{pos}")),
        (false, None) => Some(trimmed_type.to_string()),
        (true, _) => None,
    };
    (None, fallback)
}

#[allow(clippy::too_many_arguments)]
fn build_oracle_table_partitioning(
    owner: &str,
    part_type: &str,
    sub_type: Option<&str>,
    interval: Option<&str>,
    key_columns: &[String],
    sub_key_columns: &[String],
    partitions_res: &db::QueryResult,
    subpartitions_res: Option<&db::QueryResult>,
) -> db::PgTablePartitioning {
    let top_strategy = oracle_partition_kind(Some(part_type));
    let sub_strategy = oracle_partition_kind(sub_type);
    let top_clause = format_partition_key_clause(part_type, key_columns, interval);
    let sub_clause = sub_type.and_then(|st| format_partition_key_clause(st, sub_key_columns, None));

    let key_definition = match (top_clause, sub_clause.as_deref()) {
        (Some(top), Some(sub)) => Some(format!("{top} · SUBPARTITION BY {sub}")),
        (Some(top), None) => Some(top),
        (None, Some(sub)) => Some(format!("SUBPARTITION BY {sub}")),
        (None, None) => None,
    };

    let mut subparts_by_parent: HashMap<String, Vec<db::PgPartitionNode>> = HashMap::new();
    if let Some(sub_res) = subpartitions_res {
        let sub_type_label = sub_type.unwrap_or("");
        for row in &sub_res.rows {
            let Some(parent_name) = cell_as_string(row, 0) else { continue };
            let Some(sub_name) = cell_as_string(row, 1) else { continue };
            let position = cell_as_i64(row, 2);
            let high_value = cell_as_string(row, 3);
            let tablespace = cell_as_string(row, 4);
            let row_estimate = cell_as_i64(row, 5).filter(|&v| v >= 0);
            let (bound, bound_definition) = format_oracle_bound(sub_type_label, high_value.as_deref(), position);
            subparts_by_parent.entry(parent_name).or_default().push(db::PgPartitionNode {
                schema: owner.to_string(),
                name: sub_name,
                strategy: None,
                key_definition: None,
                bound,
                bound_definition,
                is_leaf: true,
                row_estimate,
                total_bytes: None,
                tablespace,
                children: Vec::new(),
            });
        }
    }

    let mut default_partition: Option<String> = None;
    let mut nodes: Vec<db::PgPartitionNode> = Vec::with_capacity(partitions_res.rows.len());

    for row in &partitions_res.rows {
        let Some(part_name) = cell_as_string(row, 0) else { continue };
        let position = cell_as_i64(row, 1);
        let high_value = cell_as_string(row, 2);
        let tablespace = cell_as_string(row, 3);
        let own_rows = cell_as_i64(row, 4).filter(|&v| v >= 0);
        let (bound, bound_definition) = format_oracle_bound(part_type, high_value.as_deref(), position);
        if default_partition.is_none() && matches!(bound, Some(db::PgPartitionBound::Default)) {
            default_partition = Some(part_name.clone());
        }
        let children = subparts_by_parent.remove(&part_name).unwrap_or_default();
        let has_children = !children.is_empty();
        let row_estimate = own_rows.or_else(|| {
            if has_children && children.iter().any(|child| child.row_estimate.is_some()) {
                Some(children.iter().filter_map(|child| child.row_estimate).fold(0i64, i64::saturating_add))
            } else {
                None
            }
        });
        nodes.push(db::PgPartitionNode {
            schema: owner.to_string(),
            name: part_name,
            strategy: if has_children { sub_strategy } else { None },
            key_definition: if has_children { sub_clause.clone() } else { None },
            bound,
            bound_definition,
            is_leaf: !has_children,
            row_estimate,
            total_bytes: None,
            tablespace,
            children,
        });
    }

    db::PgTablePartitioning {
        is_partitioned: true,
        is_partition: false,
        parent: None,
        parent_schema: None,
        parent_table: None,
        own_bound: None,
        strategy: top_strategy,
        key_definition,
        key_columns: key_columns.to_vec(),
        key_expression: None,
        default_partition,
        partitions: nodes,
        server_version_num: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_result(rows: Vec<Vec<serde_json::Value>>) -> db::QueryResult {
        db::QueryResult {
            columns: vec![],
            column_types: vec![],
            deferred_large_value_cells: vec![],
            column_sortables: vec![],
            spatial_columns: vec![],
            raw_key_cells: vec![],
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
            messages: vec![],
        }
    }

    #[test]
    fn sql_builders_escape_identifiers_and_handle_empty_schema_and_user_fallback() {
        let status_all = partition_status_sql(DictionaryScope::All, "APP'S", "ORD'S");
        assert!(status_all.contains("ALL_PART_TABLES"));
        assert!(status_all.contains("OWNER = 'APP''S'"));
        assert!(status_all.contains("TABLE_NAME = 'ORD''S'"));
        assert!(status_all.contains("ROWNUM = 1"));

        let status_empty = partition_status_sql(DictionaryScope::All, "", "ORDERS");
        assert!(status_empty.contains("OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')"));

        let status_user_scoped = partition_status_sql(DictionaryScope::User, "HR", "ORDERS");
        assert!(status_user_scoped.contains("USER_PART_TABLES"));
        assert!(status_user_scoped.contains("SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') = 'HR'"));

        let meta_no_interval = part_table_metadata_sql(DictionaryScope::All, "HR", "ORDERS", false);
        assert!(!meta_no_interval.contains("INTERVAL"));

        let part_sql = tab_partitions_sql(DictionaryScope::All, "HR", "ORDERS", true);
        assert!(part_sql.contains("HIGH_VALUE, TABLESPACE_NAME, NUM_ROWS, SUBPARTITION_COUNT"));
        assert!(part_sql.contains("ORDER BY PARTITION_POSITION, PARTITION_NAME"));
        // Oracle forbids LONG columns (HIGH_VALUE) outside the SELECT list.
        let after_from = part_sql.split("FROM").nth(1).unwrap();
        assert!(!after_from.contains("HIGH_VALUE"));
    }

    #[test]
    fn builds_range_list_composite_partition_tree_with_bounds_rows_and_tablespaces() {
        let partitions = make_result(vec![
            vec![
                json!("P_2025"),
                json!(1),
                json!("TO_DATE(' 2026-01-01 00:00:00', 'SYYYY-MM-DD HH24:MI:SS')"),
                json!("TBS_2025"),
                json!(null),
                json!(2),
            ],
            vec![json!("P_MAX"), json!(2), json!("MAXVALUE"), json!("TBS_MAX"), json!(500), json!(2)],
        ]);
        let subpartitions = make_result(vec![
            vec![json!("P_2025"), json!("P_2025_EAST"), json!(1), json!("'east', 'north'"), json!("TBS_E"), json!(120)],
            vec![json!("P_2025"), json!("P_2025_DEF"), json!(2), json!("DEFAULT"), json!("TBS_D"), json!(30)],
            vec![json!("P_MAX"), json!("P_MAX_EAST"), json!(1), json!("'east'"), json!("TBS_E"), json!(400)],
            vec![json!("P_MAX"), json!("P_MAX_DEF"), json!(2), json!("DEFAULT"), json!("TBS_D"), json!(100)],
        ]);

        let parsed = build_oracle_table_partitioning(
            "APP",
            "RANGE",
            Some("LIST"),
            Some("NUMTOYMINTERVAL(1,'MONTH')"),
            &["CREATED_AT".to_string()],
            &["REGION".to_string()],
            &partitions,
            Some(&subpartitions),
        );

        assert!(parsed.is_partitioned);
        assert!(!parsed.is_partition);
        assert_eq!(parsed.strategy, Some(db::PgPartitionKind::Range));
        assert_eq!(
            parsed.key_definition.as_deref(),
            Some("RANGE (CREATED_AT) INTERVAL (NUMTOYMINTERVAL(1,'MONTH')) · SUBPARTITION BY LIST (REGION)")
        );
        assert_eq!(parsed.key_columns, vec!["CREATED_AT"]);
        assert_eq!(parsed.partitions.len(), 2);

        let p2025 = &parsed.partitions[0];
        assert_eq!(p2025.schema, "APP");
        assert_eq!(p2025.name, "P_2025");
        assert_eq!(p2025.strategy, Some(db::PgPartitionKind::List));
        assert_eq!(p2025.key_definition.as_deref(), Some("LIST (REGION)"));
        assert_eq!(
            p2025.bound_definition.as_deref(),
            Some("VALUES LESS THAN (TO_DATE(' 2026-01-01 00:00:00', 'SYYYY-MM-DD HH24:MI:SS'))")
        );
        assert_eq!(p2025.tablespace.as_deref(), Some("TBS_2025"));
        assert_eq!(p2025.row_estimate, Some(150));
        assert!(!p2025.is_leaf);
        assert_eq!(p2025.children.len(), 2);
        assert_eq!(p2025.children[0].bound_definition.as_deref(), Some("VALUES ('east', 'north')"));
        assert_eq!(p2025.children[0].tablespace.as_deref(), Some("TBS_E"));
        assert_eq!(p2025.children[1].bound, Some(db::PgPartitionBound::Default));
        assert_eq!(p2025.children[1].bound_definition.as_deref(), Some("DEFAULT"));

        let pmax = &parsed.partitions[1];
        assert_eq!(pmax.bound_definition.as_deref(), Some("VALUES LESS THAN (MAXVALUE)"));
        // Explicit parent NUM_ROWS takes precedence over child sum.
        assert_eq!(pmax.row_estimate, Some(500));
    }

    #[test]
    fn builds_list_with_default_and_hash_partitions() {
        let list_parts = make_result(vec![
            vec![json!("P_CN"), json!(1), json!("'CN', 'HK'"), json!("USERS"), json!(42), json!(0)],
            vec![json!("P_OTHER"), json!(2), json!("DEFAULT"), json!("USERS"), json!(8), json!(0)],
        ]);
        let list_parsed =
            build_oracle_table_partitioning("HR", "LIST", None, None, &["COUNTRY".to_string()], &[], &list_parts, None);
        assert_eq!(list_parsed.strategy, Some(db::PgPartitionKind::List));
        assert_eq!(list_parsed.default_partition.as_deref(), Some("P_OTHER"));
        assert_eq!(list_parsed.partitions[0].bound_definition.as_deref(), Some("VALUES ('CN', 'HK')"));
        assert_eq!(list_parsed.partitions[1].bound, Some(db::PgPartitionBound::Default));
        assert!(list_parsed.partitions[0].is_leaf);

        let hash_parts = make_result(vec![
            vec![json!("P0"), json!(1), json!(null), json!("TBS_0"), json!(10), json!(0)],
            vec![json!("P1"), json!(2), json!(""), json!(null), json!(12), json!(0)],
        ]);
        let hash_parsed = build_oracle_table_partitioning(
            "HR",
            "HASH",
            None,
            None,
            &["TENANT_ID".to_string(), "ORDER_ID".to_string()],
            &[],
            &hash_parts,
            None,
        );
        assert_eq!(hash_parsed.strategy, Some(db::PgPartitionKind::Hash));
        assert_eq!(hash_parsed.key_definition.as_deref(), Some("HASH (TENANT_ID, ORDER_ID)"));
        assert_eq!(hash_parsed.partitions[0].bound_definition.as_deref(), Some("HASH #1"));
        assert_eq!(hash_parsed.partitions[1].bound_definition.as_deref(), Some("HASH #2"));
        assert_eq!(hash_parsed.partitions[1].tablespace, None);
    }

    #[test]
    fn recognizes_oceanbase_oracle_and_oracle_configs_including_jdbc_hints() {
        let ob = super::super::tests::test_connection_config(DatabaseType::OceanbaseOracle);
        assert!(is_oracle_partition_dialect(&ob));

        let oracle = super::super::tests::test_connection_config(DatabaseType::Oracle);
        assert!(is_oracle_partition_dialect(&oracle));

        let mut jdbc_ob = super::super::tests::test_connection_config(DatabaseType::Jdbc);
        jdbc_ob.connection_string = Some("jdbc:oceanbase:oracle://127.0.0.1:2883/SYS".to_string());
        assert!(is_oracle_partition_dialect(&jdbc_ob));

        let mut jdbc_oracle = super::super::tests::test_connection_config(DatabaseType::Jdbc);
        jdbc_oracle.connection_string = Some("jdbc:oracle:thin:@//127.0.0.1:1521/ORCL".to_string());
        assert!(is_oracle_partition_dialect(&jdbc_oracle));

        let mysql = super::super::tests::test_connection_config(DatabaseType::Mysql);
        assert!(!is_oracle_partition_dialect(&mysql));
    }

    #[tokio::test]
    async fn falls_back_to_user_views_and_omits_interval_when_unavailable() {
        let seen = std::sync::Mutex::new(Vec::<String>::new());
        let handler = |sql: &str, _max_rows: usize| -> Result<db::QueryResult, String> {
            seen.lock().unwrap().push(sql.to_string());
            if sql.contains("ALL_PART_TABLES") {
                return Err("ORA-00942: table or view does not exist".to_string());
            }
            if sql.contains("USER_PART_TABLES") && sql.contains("INTERVAL") {
                return Err("ORA-00904: \"INTERVAL\": invalid identifier".to_string());
            }
            if sql.contains("USER_PART_TABLES") {
                return Ok(make_result(vec![vec![json!("APP"), json!("RANGE"), json!("NONE"), json!("USERS")]]));
            }
            if sql.contains("USER_PART_KEY_COLUMNS") {
                return Ok(make_result(vec![vec![json!("ORDER_DATE")]]));
            }
            if sql.contains("USER_TAB_PARTITIONS") {
                return Ok(make_result(vec![vec![
                    json!("P2025"),
                    json!(1),
                    json!("DATE' 2026-01-01'"),
                    json!("USERS"),
                    json!(1200),
                    json!(0),
                ]]));
            }
            Err(format!("unexpected query: {sql}"))
        };
        let query = OraclePartitionQuery::Mock { handler: &handler };

        let status = get_status_with_query(&query, "APP", "ORDERS").await.unwrap();
        assert!(status.is_partitioned_parent);
        assert!(!status.is_partition);

        let partitioning = get_partitioning_with_query(&query, "APP", "ORDERS").await.unwrap();
        assert!(partitioning.is_partitioned);
        assert_eq!(partitioning.strategy, Some(db::PgPartitionKind::Range));
        assert_eq!(partitioning.key_definition.as_deref(), Some("RANGE (ORDER_DATE)"));
        assert_eq!(partitioning.partitions.len(), 1);
        assert_eq!(partitioning.partitions[0].name, "P2025");
        assert_eq!(
            partitioning.partitions[0].bound_definition.as_deref(),
            Some("VALUES LESS THAN (DATE' 2026-01-01')")
        );
        assert_eq!(partitioning.partitions[0].tablespace.as_deref(), Some("USERS"));
        assert_eq!(partitioning.partitions[0].row_estimate, Some(1200));

        let queries = seen.lock().unwrap();
        assert!(queries.iter().any(|sql| sql.contains("USER_PART_TABLES")));
        assert!(queries.iter().any(|sql| sql.contains("USER_PART_KEY_COLUMNS")));
        assert!(queries.iter().any(|sql| sql.contains("USER_TAB_PARTITIONS")));
    }

    #[tokio::test]
    async fn non_partitioned_table_stops_after_part_tables_probe() {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let handler = |_sql: &str, _max_rows: usize| -> Result<db::QueryResult, String> {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(make_result(vec![]))
        };
        let query = OraclePartitionQuery::Mock { handler: &handler };

        let status = get_status_with_query(&query, "APP", "PLAIN_TABLE").await.unwrap();
        assert!(!status.is_partitioned_parent);
        let partitioning = get_partitioning_with_query(&query, "APP", "PLAIN_TABLE").await.unwrap();
        assert!(!partitioning.is_partitioned);
        assert!(partitioning.partitions.is_empty());
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }
}
