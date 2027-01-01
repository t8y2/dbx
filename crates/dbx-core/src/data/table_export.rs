use super::duckdb_export::DuckDbExportSnapshot;
use super::iotdb_export;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use crate::connection::MysqlMode;
use crate::connection::{config_for_pool_key, task_client_session_id, AppState, PoolKind};
#[cfg(test)]
use crate::csv_export::format_csv;
#[cfg(test)]
use crate::csv_export::format_tsv_rows;
use crate::csv_export::{
    csv_null_literal, format_csv_with_options, format_tsv, push_table_csv_row, push_table_csv_row_with_options,
    push_tsv_row, CsvQuoteMode,
};
use crate::data_grid_sql::DataGridPrimaryKeyMode;
pub use crate::database_export::ExportStatus;
use crate::database_export::{
    build_export_insert_statements_excluding_with_dialect, export_data_identifier, export_data_table,
    is_export_cancelled_now, is_internal_export_column, sql_export_excluded_primary_keys,
    BuildExportInsertStatementsOptions, SqlExportProjection, SqlInsertDialect, SqlInsertMode,
};
use crate::db::agent_driver::AgentTableReadStartParams;
use crate::models::connection::DatabaseType;
use crate::query::{
    close_query_session, execute_sql_statement_with_options, query_timeout_duration, QueryExecutionOptions,
};
use crate::transfer::{
    count_sql_with_where_and_identifier_quote, execute_read_on_pool, execute_read_on_pool_with_max_rows,
    keyset_pagination_sql_with_identifier_quote, pagination_sql_with_filter_order_and_identifier_quote,
};
use crate::types::{is_opaque_aggregate_state_type, QueryResult};
use crate::xlsx_export::{finish_streaming_xlsx_workbook, start_streaming_xlsx_workbook_with_options};

const DEFAULT_BATCH_SIZE: usize = 10_000;
const SQL_INSERT_BATCH_SIZE: usize = 100;

pub fn table_export_client_session_id(export_id: &str) -> String {
    task_client_session_id("table-export", export_id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableExportRequest {
    pub export_id: String,
    pub connection_id: String,
    pub database: String,
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    pub table_name: String,
    pub file_path: String,
    /// "csv", "xlsx", "json", "markdown", "sql", or "txt"
    pub format: String,
    #[serde(default)]
    pub insert_mode: SqlInsertMode,
    #[serde(default)]
    pub insert_dialect: SqlInsertDialect,
    #[serde(default)]
    pub csv_quote_mode: CsvQuoteMode,
    #[serde(default)]
    pub csv_without_bom: bool,
    /// CSV 里 NULL 写成什么。默认 `\N`；空字符串表示关闭该字面量，
    /// 退回「NULL 写成空字段」的旧行为（此时 NULL 与空字符串在文件里无法区分）。
    #[serde(default = "dbx_formats::csv_export::default_csv_null_literal")]
    pub null_literal: String,
    #[serde(default)]
    pub columns: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_columns: Option<Vec<crate::types::SqlExportColumnSelection>>,
    #[serde(default)]
    pub column_types: Option<Vec<Option<String>>>,
    /// Column EXTRA metadata for `columns`, supplied by the data grid. SQL
    /// INSERT exports need it for dialect rules such as SQL Server/Dameng
    /// `SET IDENTITY_INSERT` (error 544) and MySQL generated-column skipping;
    /// without it the export cannot know those rules without a metadata query.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_extras: Option<Vec<Option<String>>>,
    #[serde(default)]
    pub primary_keys: Option<Vec<String>>,
    /// SQL INSERT 导出使用的数据提取器主键模式。
    #[serde(default)]
    pub primary_key_mode: DataGridPrimaryKeyMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub where_input: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_by: Option<String>,
    #[serde(default)]
    pub skip_count: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_size: Option<usize>,
    /// 实验性：允许 HighGo 等原本被排除在 Agent 游标之外的驱动走
    /// 「查询一次 + 服务端游标分批取数」。默认 false，保持既有分页行为。
    #[serde(default)]
    pub streaming_cursor: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time_format: Option<String>,
    #[serde(default)]
    pub numeric_column_right_align: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_comments: Option<Vec<Option<String>>>,
    /// Render `column_comments` as a second header row (names on row 1,
    /// comments on row 2, data from row 3) instead of overriding headers.
    #[serde(default)]
    pub header_comment_rows: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub bigint_as_text: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_filter: Option<bool>,
    /// SQL format only: when set, the export is packaged as a `.zip` archive
    /// containing multiple `part-N.sql` entries (plus a `manifest.json`)
    /// capped at this many megabytes each, instead of one unbounded `.sql`
    /// file. Ignored for every other format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub split_max_mb: Option<u32>,
    /// SQL 导出时省略 INSERT 目标的库/模式限定。前端按「生成 SQL 时包含数据库名」设置与
    /// 引擎规则（`dropsSchemaQualifier`：MySQL/PG 等可省略，SQL Server/Presto/Trino 必须
    /// 保留）解析后传入；仅影响生成的 INSERT 目标，读取/游标 SQL 不受影响（issue #10771）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omit_database_qualifier: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableExportInvocation {
    #[serde(flatten)]
    pub request: TableExportRequest,
    pub xlsx_font_family: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableExportProgress {
    pub export_id: String,
    pub table_name: String,
    pub rows_exported: u64,
    pub total_rows: Option<u64>,
    pub status: ExportStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// Format rows as CSV text without a header row.
/// Used for streaming subsequent pagination batches.
#[cfg_attr(not(test), allow(dead_code))]
fn format_csv_rows(rows: &[Vec<Value>]) -> String {
    // 注意：该无表头批次路径的 Null 输出为 ""（带引号空串），与查询结果导出
    // 及首批 format_csv 的裸空单元格语义不同，直写化必须保留该差异
    let mut out = String::with_capacity(crate::csv_export::estimated_rows_capacity(rows));
    for (row_index, row) in rows.iter().enumerate() {
        if row_index > 0 {
            out.push('\n');
        }
        push_table_csv_row(&mut out, row);
    }
    out
}

fn write_table_text_row<W: Write>(
    file: &mut W,
    csv: bool,
    row: &[Value],
    buffer: &mut String,
    csv_quote_mode: CsvQuoteMode,
    null_literal: Option<&str>,
) -> Result<(), String> {
    buffer.clear();
    buffer.push('\n');
    if csv {
        push_table_csv_row_with_options(buffer, row, csv_quote_mode, null_literal);
    } else {
        push_tsv_row(buffer, row, null_literal);
    }
    file.write_all(buffer.as_bytes()).map_err(|error| format!("Failed to write export rows: {error}"))
}

fn write_table_text_rows<W: Write>(
    file: &mut W,
    csv: bool,
    rows: &[Vec<Value>],
    buffer: &mut String,
    csv_quote_mode: CsvQuoteMode,
    null_literal: Option<&str>,
) -> Result<(), String> {
    buffer.clear();
    for row in rows {
        buffer.push('\n');
        if csv {
            push_table_csv_row_with_options(buffer, row, csv_quote_mode, null_literal);
        } else {
            push_tsv_row(buffer, row, null_literal);
        }
    }
    file.write_all(buffer.as_bytes()).map_err(|error| format!("Failed to write export rows: {error}"))
}

fn export_column_types(request: &TableExportRequest, resolved_types: &[Option<String>]) -> Vec<String> {
    if request.bigint_as_text {
        return resolved_types.iter().map(|kind| kind.clone().unwrap_or_default()).collect();
    }
    let requested = request.column_types.as_deref().unwrap_or_default();
    (0..requested.len().max(resolved_types.len()))
        .map(|index| {
            let kind = requested.get(index).and_then(Option::as_deref).unwrap_or_default();
            // Sidebar exports can rely on schema metadata instead of supplying types.
            if kind.is_empty()
                && resolved_types
                    .get(index)
                    .and_then(Option::as_deref)
                    .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("bytea"))
            {
                return "bytea".to_string();
            }
            kind.to_string()
        })
        .collect()
}

fn resolve_requested_export_columns(
    database_type: DatabaseType,
    columns: &[String],
    column_types: Option<&[Option<String>]>,
    primary_keys: Option<&[String]>,
) -> (Vec<String>, Vec<Option<String>>, Vec<String>) {
    let mut resolved_columns = Vec::with_capacity(columns.len());
    let mut resolved_column_types = column_types.map(|_| Vec::with_capacity(columns.len())).unwrap_or_default();

    // Filter names and their index-aligned type metadata together so the
    // fetched rows and later SQL literal formatting keep the same positions.
    for (index, column) in columns.iter().enumerate() {
        if is_internal_export_column(Some(database_type), column) {
            continue;
        }
        resolved_columns.push(column.clone());
        if let Some(column_types) = column_types {
            resolved_column_types.push(column_types.get(index).cloned().unwrap_or(None));
        }
    }

    let resolved_primary_keys = primary_keys
        .unwrap_or_default()
        .iter()
        .filter(|column| !is_internal_export_column(Some(database_type), column))
        .cloned()
        .collect();

    (resolved_columns, resolved_column_types, resolved_primary_keys)
}

/// A data-grid SQL export must resolve column metadata from the table when the
/// result-set types cannot drive the INSERT-omission rules: MySQL and
/// PostgreSQL (generated column extras), and SQL Server (TDS reports
/// `rowversion` as `varbinary`, never as `timestamp`).
fn requested_sql_export_needs_column_metadata(database_type: DatabaseType, format: &str) -> bool {
    matches!(database_type, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::SqlServer)
        && format.eq_ignore_ascii_case("sql")
}

fn ensure_sql_insert_export_types_supported(format: &str, column_types: &[Option<String>]) -> Result<(), String> {
    if format.eq_ignore_ascii_case("sql")
        && column_types.iter().flatten().any(|column_type| is_opaque_aggregate_state_type(column_type))
    {
        return Err(
            "SQL INSERT export does not support Doris aggregate-state columns; use CSV, JSON, TXT, or XLSX to export their canonical hex representation"
                .to_string(),
        );
    }
    Ok(())
}

/// Column EXTRA values supplied by the data grid, filtered and aligned exactly
/// like [`resolve_requested_export_columns`] keeps name/type metadata aligned.
fn resolve_requested_column_extras_by_position(
    database_type: DatabaseType,
    columns: &[String],
    column_extras: Option<&[Option<String>]>,
) -> Vec<Option<String>> {
    let Some(column_extras) = column_extras else {
        return Vec::new();
    };
    columns
        .iter()
        .enumerate()
        .filter(|(_, column)| !is_internal_export_column(Some(database_type), column))
        .map(|(index, _)| column_extras.get(index).cloned().flatten())
        .collect()
}

/// Resolve the column types used by a SQL export. The data grid supplies the
/// types it read from the result set; SQL Server reports `timestamp`/
/// `rowversion` there as `varbinary`/`binary` (TDS), so the INSERT-omission
/// rules would never see it. SQL Server therefore prefers the table metadata
/// (sys.columns) types; other engines keep the result-set types for literal
/// formatting and only fall back to metadata for missing entries.
fn resolve_requested_export_column_types(
    database_type: DatabaseType,
    requested_columns: &[String],
    requested_column_types: &[Option<String>],
    table_columns: &[crate::db::ColumnInfo],
) -> Vec<Option<String>> {
    let table_columns_by_name = table_columns_by_name(table_columns);
    requested_columns
        .iter()
        .enumerate()
        .map(|(index, requested)| {
            let requested_type = requested_column_types
                .get(index)
                .cloned()
                .flatten()
                .filter(|column_type| !column_type.trim().is_empty());
            let metadata_type = find_table_column(database_type, table_columns, &table_columns_by_name, requested)
                .map(|column| column.data_type.clone());
            if database_type == DatabaseType::SqlServer {
                metadata_type.filter(|column_type| !column_type.trim().is_empty()).or(requested_type)
            } else {
                requested_type.or(metadata_type)
            }
        })
        .collect()
}

fn table_columns_by_name(table_columns: &[crate::db::ColumnInfo]) -> HashMap<String, &crate::db::ColumnInfo> {
    let mut by_name = HashMap::with_capacity(table_columns.len());
    for column in table_columns {
        by_name.entry(column.name.to_ascii_lowercase()).or_insert(column);
    }
    by_name
}

fn find_table_column<'a>(
    database_type: DatabaseType,
    table_columns: &'a [crate::db::ColumnInfo],
    table_columns_by_lower: &HashMap<String, &'a crate::db::ColumnInfo>,
    requested: &str,
) -> Option<&'a crate::db::ColumnInfo> {
    if let Some(column) = table_columns.iter().find(|column| column.name == requested) {
        return Some(column);
    }
    if matches!(database_type, DatabaseType::Postgres | DatabaseType::Redshift) {
        return None;
    }
    table_columns_by_lower.get(&requested.to_ascii_lowercase()).copied()
}

fn resolve_requested_export_column_extras(
    database_type: DatabaseType,
    requested_columns: &[String],
    table_columns: &[crate::db::ColumnInfo],
) -> Vec<Option<String>> {
    let table_columns_by_name = table_columns_by_name(table_columns);
    requested_columns
        .iter()
        .map(|requested| {
            find_table_column(database_type, table_columns, &table_columns_by_name, requested)
                .and_then(|column| column.extra.clone())
        })
        .collect()
}

fn write_json_row_object<W: Write>(writer: &mut W, columns: &[String], row: &[Value]) -> Result<(), String> {
    writer.write_all(b"{\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
    let mut first = true;
    for (index, column) in columns.iter().enumerate() {
        let Some(value) = row.get(index) else {
            continue;
        };
        if !first {
            writer.write_all(b",\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
        }
        writer.write_all(b"  ").map_err(|e| format!("Failed to write JSON: {e}"))?;
        serde_json::to_writer(&mut *writer, column).map_err(|e| format!("Failed to write JSON: {e}"))?;
        writer.write_all(b": ").map_err(|e| format!("Failed to write JSON: {e}"))?;
        serde_json::to_writer(&mut *writer, value).map_err(|e| format!("Failed to write JSON: {e}"))?;
        first = false;
    }
    writer.write_all(b"\n}").map_err(|e| format!("Failed to write JSON: {e}"))
}

fn display_cell(value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::String(value) => value.clone(),
        other => other.to_string(),
    }
}

fn markdown_cell(value: &str) -> String {
    value.replace('|', "\\|").replace("\r\n", "<br>").replace('\n', "<br>")
}

fn format_markdown_header(columns: &[String]) -> String {
    let header = columns.iter().map(|column| markdown_cell(column)).collect::<Vec<_>>().join(" | ");
    let separator = columns.iter().map(|_| "---").collect::<Vec<_>>().join(" | ");
    format!("| {header} |\n| {separator} |\n")
}

fn format_markdown_rows(rows: &[Vec<Value>]) -> String {
    rows.iter()
        .map(|row| {
            let cells = row.iter().map(|cell| markdown_cell(&display_cell(cell))).collect::<Vec<_>>().join(" | ");
            format!("| {cells} |")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct TableExportSqlContext<'a> {
    iotdb_tree: bool,
    database_type: DatabaseType,
    schema: Option<&'a str>,
}

fn table_export_schema(database_type: DatabaseType, request: &TableExportRequest) -> Option<&str> {
    if database_type == DatabaseType::Tdengine {
        return crate::sql_dialect::tdengine_table_database(Some(&request.database), request.schema.as_deref());
    }
    request.schema.as_deref()
}

fn table_export_sql_context<'a>(database_type: DatabaseType, schema: Option<&'a str>) -> TableExportSqlContext<'a> {
    // GBase8s selects from the active database and rejects the owner-qualified
    // names produced for other connection types.
    if database_type == DatabaseType::Gbase8s {
        TableExportSqlContext { database_type: DatabaseType::Informix, schema: None, iotdb_tree: false }
    } else {
        TableExportSqlContext { database_type, schema, iotdb_tree: database_type == DatabaseType::Iotdb }
    }
}

fn table_export_query_columns<'a>(
    request: &TableExportRequest,
    sql_context: &TableExportSqlContext<'_>,
    columns: &'a [String],
) -> Result<Cow<'a, [String]>, String> {
    if !sql_context.iotdb_tree {
        return Ok(Cow::Borrowed(columns));
    }

    let full_table = crate::sql_dialect::table_data_qualified_table_name(
        Some(sql_context.database_type),
        sql_context.schema,
        &request.table_name,
        request.identifier_quote.as_deref(),
    );
    let measurement_prefix = format!("{full_table}.");
    if !columns.iter().any(|column| column.eq_ignore_ascii_case("Time") || column.starts_with(&measurement_prefix)) {
        return Ok(Cow::Borrowed(columns));
    }

    // IoTDB returns absolute timeseries labels, but its SELECT list accepts
    // only paths relative to the queried device. Keep the labels unchanged
    // for export output and normalize only the query projection here.
    let query_columns = columns
        .iter()
        .filter_map(|column| {
            if column.eq_ignore_ascii_case("Time") {
                None
            } else {
                Some(column.strip_prefix(&measurement_prefix).unwrap_or(column).to_string())
            }
        })
        .collect::<Vec<_>>();
    if query_columns.is_empty() {
        return Err("IoTDB table export requires at least one non-Time column".to_string());
    }
    Ok(Cow::Owned(query_columns))
}

#[allow(clippy::too_many_arguments)]
fn table_page_sql(
    request: &TableExportRequest,
    sql_context: &TableExportSqlContext<'_>,
    col_names: &[String],
    column_types: &[Option<String>],
    primary_keys: &[String],
    use_keyset: bool,
    last_pk_values: &[Value],
    offset: u64,
    batch_size: usize,
) -> String {
    if sql_context.iotdb_tree {
        let select = table_cursor_sql(request, sql_context, col_names, column_types, primary_keys);
        return format!("{select} LIMIT {batch_size} OFFSET {offset}");
    }
    let default_order_columns = if sql_context.database_type == DatabaseType::InfluxDb {
        primary_keys.iter().find(|column| column.eq_ignore_ascii_case("time")).map(std::slice::from_ref).unwrap_or(&[])
    } else {
        primary_keys
    };
    let sql = if use_keyset {
        keyset_pagination_sql_with_identifier_quote(
            col_names,
            &request.table_name,
            sql_context.schema.unwrap_or(""),
            &sql_context.database_type,
            primary_keys,
            last_pk_values,
            batch_size,
            request.identifier_quote.as_deref(),
        )
    } else {
        pagination_sql_with_filter_order_and_identifier_quote(
            col_names,
            &request.table_name,
            sql_context.schema.unwrap_or(""),
            &sql_context.database_type,
            offset,
            batch_size,
            request.where_input.as_deref(),
            request.order_by.as_deref(),
            default_order_columns,
            request.identifier_quote.as_deref(),
        )
    };
    replace_mysql_spatial_export_select_list(sql, request, &sql_context.database_type, col_names, column_types)
}

fn mysql_spatial_export_column_expression(column: &str, identifier_quote: Option<&str>) -> String {
    let quoted = crate::sql_dialect::quote_table_data_identifier(Some(DatabaseType::Mysql), column, identifier_quote);
    format!(
        "CASE WHEN {quoted} IS NULL THEN NULL ELSE CONCAT('DBX_WKB:', ST_SRID({quoted}), ':', HEX(ST_AsWKB({quoted}))) END AS {quoted}"
    )
}

fn mysql_spatial_export_select_list(
    request: &TableExportRequest,
    db_type: &DatabaseType,
    col_names: &[String],
    column_types: &[Option<String>],
) -> Option<String> {
    if *db_type != DatabaseType::Mysql || !request.format.eq_ignore_ascii_case("sql") {
        return None;
    }
    let mut has_spatial_column = false;
    let expressions = col_names
        .iter()
        .enumerate()
        .map(|(index, column)| {
            if column_types
                .get(index)
                .and_then(|column_type| column_type.as_deref())
                .is_some_and(crate::database_export::is_mysql_spatial_export_type)
            {
                has_spatial_column = true;
                mysql_spatial_export_column_expression(column, request.identifier_quote.as_deref())
            } else {
                crate::sql_dialect::quote_table_data_identifier(
                    Some(*db_type),
                    column,
                    request.identifier_quote.as_deref(),
                )
            }
        })
        .collect::<Vec<_>>();
    has_spatial_column.then(|| expressions.join(", "))
}

fn replace_mysql_spatial_export_select_list(
    sql: String,
    request: &TableExportRequest,
    db_type: &DatabaseType,
    col_names: &[String],
    column_types: &[Option<String>],
) -> String {
    let Some(replacement) = mysql_spatial_export_select_list(request, db_type, col_names, column_types) else {
        return sql;
    };
    let original = col_names
        .iter()
        .map(|column| {
            crate::sql_dialect::quote_table_data_identifier(Some(*db_type), column, request.identifier_quote.as_deref())
        })
        .collect::<Vec<_>>()
        .join(", ");
    let prefix = format!("SELECT {original}");
    if sql.starts_with(&prefix) {
        format!("SELECT {replacement}{}", &sql[prefix.len()..])
    } else {
        log::warn!(
            "MySQL spatial table export could not replace its SELECT list; geometry columns will be exported as WKT"
        );
        sql
    }
}

fn table_cursor_sql(
    request: &TableExportRequest,
    sql_context: &TableExportSqlContext<'_>,
    col_names: &[String],
    column_types: &[Option<String>],
    primary_keys: &[String],
) -> String {
    let full_table = export_data_table(
        Some(sql_context.database_type),
        sql_context.schema,
        &request.table_name,
        request.identifier_quote.as_deref(),
    );
    let col_list = mysql_spatial_export_select_list(request, &sql_context.database_type, col_names, column_types)
        .unwrap_or_else(|| {
            col_names
                .iter()
                .map(|column| {
                    export_data_identifier(Some(sql_context.database_type), column, request.identifier_quote.as_deref())
                })
                .collect::<Vec<_>>()
                .join(", ")
        });
    let predicate = crate::sql_dialect::normalize_where_input(request.where_input.as_deref());
    let where_clause = if predicate.is_empty() { String::new() } else { format!(" WHERE ({predicate})") };
    let order_by = request
        .order_by
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            if primary_keys.is_empty() {
                None
            } else {
                Some(
                    primary_keys
                        .iter()
                        .map(|column| {
                            format!(
                                "{} ASC",
                                export_data_identifier(
                                    Some(sql_context.database_type),
                                    column,
                                    request.identifier_quote.as_deref(),
                                )
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(", "),
                )
            }
        })
        .map(|value| format!(" ORDER BY {value}"))
        .unwrap_or_default();

    format!("SELECT {col_list} FROM {full_table}{where_clause}{order_by}")
}

fn is_agent_table_read_unsupported(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("unknown method") || lower.contains("method not found")
}

/// How a streaming cursor failure is handled.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TableExportCursorFailure {
    FallbackToPagination,
    Abort,
}

/// Only a cursor that never produced a page, and whose driver does not
/// implement the cursor RPC at all, may fall back to the paginated export.
/// Once a page has been written, splicing paginated reads into the same file
/// can duplicate or drop rows when the table changes or the ordering is not
/// stable, so the export has to stop and report the failure instead.
fn table_export_cursor_failure_action(error: &str, wrote_rows: bool) -> TableExportCursorFailure {
    if wrote_rows {
        return TableExportCursorFailure::Abort;
    }
    if is_agent_table_read_unsupported(error) {
        TableExportCursorFailure::FallbackToPagination
    } else {
        TableExportCursorFailure::Abort
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TableExportCursorKind {
    Agent,
    ExternalDriver,
}

fn table_export_cursor_allowed(database_type: DatabaseType, cursor_kind: TableExportCursorKind) -> bool {
    // HighGo's JDBC driver may materialize the complete unbounded result before
    // startTableRead can return its first cursor page. Use the existing bounded
    // keyset/LIMIT-OFFSET table export path instead.
    database_type != DatabaseType::Highgo || cursor_kind != TableExportCursorKind::Agent
}

/// Effective cursor gate for an export request.
///
/// The experimental `streaming_cursor` switch re-enables the agent cursor for
/// databases whose driver may buffer the whole result (HighGo). It never relaxes
/// the gate for external plugin drivers, whose cursors follow their own rules.
fn table_export_cursor_effective(
    database_type: DatabaseType,
    cursor_kind: TableExportCursorKind,
    streaming_cursor: bool,
) -> bool {
    table_export_cursor_allowed(database_type, cursor_kind)
        || (streaming_cursor && cursor_kind == TableExportCursorKind::Agent)
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TableExportCursorSession {
    Agent(String),
    ExternalDriver(String),
}

async fn table_export_cursor_kind(state: &AppState, pool_key: &str) -> Option<TableExportCursorKind> {
    let pool_handle = state.pool_handle(pool_key).await;
    match pool_handle.as_ref() {
        Some(PoolKind::Agent(_)) => Some(TableExportCursorKind::Agent),
        Some(PoolKind::ExternalDriver { .. }) => Some(TableExportCursorKind::ExternalDriver),
        _ => None,
    }
}

async fn table_export_query_timeout_secs(state: &AppState, pool_key: &str) -> u64 {
    let configs = state.configs.read().await;
    config_for_pool_key(pool_key, &configs).map(|config| config.query_timeout_secs).unwrap_or(0)
}

async fn execute_external_driver_export_page(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    sql_context: &TableExportSqlContext<'_>,
    query_col_names: &[String],
    column_types: &[Option<String>],
    primary_keys: &[String],
    active_batch_size: usize,
    result_session_id: Option<String>,
    cancel_token: CancellationToken,
) -> Result<QueryResult, String> {
    let sql = table_cursor_sql(request, sql_context, query_col_names, column_types, primary_keys);
    let max_rows = request.row_limit.unwrap_or(i32::MAX as usize).min(i32::MAX as usize).max(1);
    let timeout_secs = table_export_query_timeout_secs(state, pool_key).await;
    execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        &sql,
        request.schema.as_deref(),
        Some(cancel_token),
        QueryExecutionOptions {
            max_rows: Some(max_rows),
            fetch_size: Some(active_batch_size),
            page_size: Some(active_batch_size),
            result_session_id,
            client_session_id: Some(table_export_client_session_id(&request.export_id)),
            timeout_secs: Some(timeout_secs),
            ..Default::default()
        },
    )
    .await
}

async fn execute_table_export_count(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    sql: &str,
    cancel_token: CancellationToken,
) -> Result<QueryResult, String> {
    if table_export_cursor_kind(state, pool_key).await != Some(TableExportCursorKind::ExternalDriver) {
        // execute_read_on_pool 不接受取消令牌；用 select! 让导出在取消时不必等待大表
        // COUNT(*) 跑完（否则点“停止”在 COUNT 阶段毫无反应）。取消时返回 Err，调用方
        // 会将其视作 total_rows=None 并继续，由后续 is_export_cancelled 收尾为已取消。
        return tokio::select! {
            result = Box::pin(execute_read_on_pool(state, pool_key, sql)) => result,
            _ = cancel_token.cancelled() => Err("table export count cancelled".to_string()),
        };
    }

    let timeout_secs = table_export_query_timeout_secs(state, pool_key).await;
    execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        sql,
        request.schema.as_deref(),
        Some(cancel_token),
        QueryExecutionOptions {
            max_rows: Some(1),
            fetch_size: Some(1),
            client_session_id: Some(table_export_client_session_id(&request.export_id)),
            timeout_secs: Some(timeout_secs),
            ..Default::default()
        },
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn fetch_table_export_batch(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    db_type: &DatabaseType,
    sql_context: &TableExportSqlContext<'_>,
    col_names: &[String],
    query_col_names: &[String],
    column_types: &[Option<String>],
    primary_keys: &[String],
    use_keyset: bool,
    last_pk_values: &[Value],
    offset: u64,
    active_batch_size: usize,
    cursor_session: &mut Option<TableExportCursorSession>,
    table_read_attempted: &mut bool,
    table_read_completed: &mut bool,
    duckdb_snapshot: Option<&DuckDbExportSnapshot>,
    cancel_token: CancellationToken,
    cleanup_error: &std::sync::Mutex<Option<String>>,
) -> Result<QueryResult, String> {
    if let Some(snapshot) = duckdb_snapshot {
        return snapshot.page(state, offset, active_batch_size, Some(cancel_token)).await;
    }
    if *table_read_completed {
        return Ok(QueryResult {
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            columns: col_names.to_vec(),
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            spatial_values: vec![],
            rows: Vec::new(),
            affected_rows: 0,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        });
    }

    // VictoriaMetrics metrics are read through MetricsQL rather than SQL table
    // pagination. Execute the range query once and let the normal writers emit
    // the returned matrix/vector rows.
    if *db_type == DatabaseType::VictoriaMetrics {
        *table_read_attempted = true;
        *table_read_completed = true;
        let query = crate::db::victoriametrics_driver::metric_range_query(&request.table_name, "1h");
        return execute_sql_statement_with_options(
            state,
            &request.connection_id,
            &request.database,
            &query,
            request.schema.as_deref(),
            Some(cancel_token),
            QueryExecutionOptions {
                max_rows: request.row_limit,
                client_session_id: Some(table_export_client_session_id(&request.export_id)),
                ..Default::default()
            },
        )
        .await;
    }

    if !*table_read_attempted {
        let cursor_kind = table_export_cursor_kind(state, pool_key)
            .await
            .filter(|cursor_kind| table_export_cursor_effective(*db_type, *cursor_kind, request.streaming_cursor));
        match cursor_kind {
            Some(TableExportCursorKind::Agent) => {
                *table_read_attempted = true;
                let sql = table_cursor_sql(request, sql_context, query_col_names, column_types, primary_keys);
                let max_rows = request.row_limit.unwrap_or(i32::MAX as usize);
                let query_timeout = table_export_query_timeout_secs(state, pool_key).await;
                let rpc_timeout = query_timeout_duration(Some(query_timeout));
                let params = AgentTableReadStartParams {
                    sql,
                    database: Some(request.database.clone()),
                    schema: request.schema.clone(),
                    page_size: active_batch_size,
                    max_rows,
                    fetch_size: Some(active_batch_size),
                    timeout_secs: (query_timeout > 0).then_some(query_timeout),
                };
                let pool_handle = state.pool_handle(pool_key).await;
                let Some(PoolKind::Agent(client)) = pool_handle.as_ref() else {
                    return Err("Agent table read requires an agent connection".to_string());
                };
                let client = client.clone();
                let mut client = client.lock().await;
                match client
                    .start_table_read_with_timeout_and_cancel::<QueryResult>(
                        params,
                        rpc_timeout,
                        Some(cancel_token.clone()),
                    )
                    .await
                {
                    Ok(result) => {
                        *cursor_session = result.session_id.clone().map(TableExportCursorSession::Agent);
                        if result.session_id.is_none() && !result.has_more {
                            *table_read_completed = true;
                        }
                        return Ok(result);
                    }
                    Err(error) => match table_export_cursor_failure_action(&error, false) {
                        TableExportCursorFailure::FallbackToPagination => {
                            log::debug!(
                                "Agent table-read cursor unsupported, falling back to paginated export: {error}"
                            );
                        }
                        TableExportCursorFailure::Abort => return Err(error),
                    },
                }
            }
            Some(TableExportCursorKind::ExternalDriver) => {
                *table_read_attempted = true;
                let result = execute_external_driver_export_page(
                    state,
                    pool_key,
                    request,
                    sql_context,
                    query_col_names,
                    column_types,
                    primary_keys,
                    active_batch_size,
                    None,
                    cancel_token.clone(),
                )
                .await?;
                if result.has_more {
                    let session_id = result
                        .session_id
                        .clone()
                        .ok_or("JDBC export cursor did not return a session id for additional rows")?;
                    *cursor_session = Some(TableExportCursorSession::ExternalDriver(session_id));
                } else {
                    *table_read_completed = true;
                }
                return Ok(result);
            }
            None => {}
        }
    }

    if let Some(session) = cursor_session.clone() {
        return match session {
            TableExportCursorSession::Agent(session_id) => {
                let pool_handle = state.pool_handle(pool_key).await;
                let Some(PoolKind::Agent(client)) = pool_handle.as_ref() else {
                    return Err("Table read session requires an agent connection".to_string());
                };
                let client = client.clone();
                let mut client = client.lock().await;
                let query_timeout = table_export_query_timeout_secs(state, pool_key).await;
                match client
                    .fetch_table_read_page_with_timeout_and_cancel::<QueryResult>(
                        &session_id,
                        active_batch_size,
                        query_timeout_duration(Some(query_timeout)),
                        Some(cancel_token.clone()),
                    )
                    .await
                {
                    Ok(result) => {
                        *cursor_session =
                            result.session_id.clone().or(Some(session_id)).map(TableExportCursorSession::Agent);
                        if !result.has_more {
                            *cursor_session = None;
                            *table_read_completed = true;
                        }
                        Ok(result)
                    }
                    Err(error) => {
                        let _ = client.close_table_read_session::<bool>(&session_id).await;
                        *cursor_session = None;
                        // The first page already reached the writer, so a cursor
                        // failure must abort rather than continue with pagination.
                        debug_assert_eq!(
                            table_export_cursor_failure_action(&error, true),
                            TableExportCursorFailure::Abort
                        );
                        Err(error)
                    }
                }
            }
            TableExportCursorSession::ExternalDriver(session_id) => {
                match execute_external_driver_export_page(
                    state,
                    pool_key,
                    request,
                    sql_context,
                    query_col_names,
                    column_types,
                    primary_keys,
                    active_batch_size,
                    Some(session_id.clone()),
                    cancel_token.clone(),
                )
                .await
                {
                    Ok(result) => {
                        if result.has_more {
                            let next_session_id = result.session_id.clone().unwrap_or(session_id);
                            *cursor_session = Some(TableExportCursorSession::ExternalDriver(next_session_id));
                        } else {
                            *cursor_session = None;
                            *table_read_completed = true;
                        }
                        Ok(result)
                    }
                    Err(error) => {
                        if cancel_token.is_cancelled() {
                            cursor_session.take();
                        } else {
                            close_table_export_cursor_if_open(state, pool_key, request, cursor_session, cleanup_error)
                                .await;
                        }
                        Err(error)
                    }
                }
            }
        };
    }

    Box::pin(fetch_paginated_table_export_batch(
        state,
        pool_key,
        request,
        sql_context,
        query_col_names,
        column_types,
        primary_keys,
        use_keyset,
        last_pk_values,
        offset,
        active_batch_size,
    ))
    .await
}

#[allow(clippy::too_many_arguments)]
async fn fetch_paginated_table_export_batch(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    sql_context: &TableExportSqlContext<'_>,
    query_col_names: &[String],
    column_types: &[Option<String>],
    primary_keys: &[String],
    use_keyset: bool,
    last_pk_values: &[Value],
    offset: u64,
    active_batch_size: usize,
) -> Result<QueryResult, String> {
    let sql = table_page_sql(
        request,
        sql_context,
        query_col_names,
        column_types,
        primary_keys,
        use_keyset,
        last_pk_values,
        offset,
        active_batch_size,
    );
    execute_read_on_pool_with_max_rows(state, pool_key, &sql, Some(active_batch_size)).await
}

async fn close_table_export_cursor_if_open(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    cursor_session: &mut Option<TableExportCursorSession>,
    cleanup_error: &std::sync::Mutex<Option<String>>,
) {
    let Some(session) = cursor_session.take() else {
        return;
    };
    let result = match session {
        TableExportCursorSession::Agent(session_id) => {
            let pool_handle = state.pool_handle(pool_key).await;
            let Some(PoolKind::Agent(client)) = pool_handle.as_ref() else {
                cleanup_error
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .get_or_insert_with(|| "Export cursor close completion was not confirmed".to_string());
                return;
            };
            let client = client.clone();
            let mut client = client.lock().await;
            client.close_table_read_session::<bool>(&session_id).await.map(|_| ())
        }
        TableExportCursorSession::ExternalDriver(session_id) => {
            let client_session_id = table_export_client_session_id(&request.export_id);
            Box::pin(close_query_session(
                state,
                &request.connection_id,
                &request.database,
                &session_id,
                Some(&client_session_id),
                None,
            ))
            .await
            .map(|_| ())
        }
    };
    if let Err(error) = result {
        cleanup_error.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get_or_insert(error);
    }
}

#[derive(Clone, Default)]
pub struct TableExportCancellation {
    cancelled: Arc<AtomicBool>,
    token: CancellationToken,
    legacy_export_id: Option<String>,
}

impl TableExportCancellation {
    fn for_legacy_export(export_id: &str) -> Self {
        Self { legacy_export_id: Some(export_id.to_owned()), ..Self::default() }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.token.cancel();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst) || self.legacy_export_id.as_deref().is_some_and(is_export_cancelled_now)
    }

    fn ensure_active(&self) -> Result<(), String> {
        if self.is_cancelled() || self.token.is_cancelled() {
            return Err(crate::query::canceled_error());
        }
        Ok(())
    }

    pub fn token(&self) -> CancellationToken {
        self.token.clone()
    }
}

pub(crate) async fn start_export_cancel_watcher(
    export_id: String,
    cancelled: Arc<AtomicBool>,
    token: CancellationToken,
) {
    loop {
        if is_export_cancelled_now(&export_id) {
            cancelled.store(true, Ordering::SeqCst);
            token.cancel();
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

pub(crate) async fn stream_native_table_rows(
    state: &AppState,
    pool_key: &str,
    db_type: &DatabaseType,
    sql: &str,
    row_limit: Option<usize>,
    cancelled: &AtomicBool,
    cancel_token: CancellationToken,
    on_row: impl FnMut(&[Value]) -> Result<(), String>,
) -> Result<bool, String> {
    let Some(pool_handle) = state.pool_handle(pool_key).await else {
        return Ok(false);
    };
    stream_native_table_rows_on_pool(&pool_handle, db_type, sql, row_limit, cancelled, cancel_token, on_row).await
}

pub(crate) async fn stream_native_table_rows_on_pool(
    pool_handle: &PoolKind,
    db_type: &DatabaseType,
    sql: &str,
    row_limit: Option<usize>,
    cancelled: &AtomicBool,
    cancel_token: CancellationToken,
    on_row: impl FnMut(&[Value]) -> Result<(), String>,
) -> Result<bool, String> {
    match pool_handle {
        PoolKind::Mysql(pool, mode) => {
            let pool = pool.clone();
            let bare = *mode == MysqlMode::Bare;
            crate::db::mysql::stream_query_rows(
                &pool,
                sql,
                bare,
                row_limit,
                crate::db::mysql::MySqlQueryDialect::for_connection(*db_type, None),
                cancelled,
                on_row,
            )
            .await?;
            Ok(true)
        }
        PoolKind::Postgres(pool) => {
            let pool = pool.clone();
            crate::db::postgres::stream_query_rows(&pool, sql, row_limit, cancelled, on_row).await?;
            Ok(true)
        }
        PoolKind::SqlServer(client) => {
            let client = client.clone();
            let mut on_row = on_row;
            let mut client = client.lock().await;
            crate::db::sqlserver::stream_first_result_set(&mut client, sql, row_limit, Some(cancel_token), |item| {
                if let crate::db::sqlserver::SqlServerStreamItem::Row(row) = item {
                    on_row(row)?;
                }
                Ok(())
            })
            .await?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

#[allow(clippy::too_many_arguments)]
/// Output writer for the single-table SQL export. `Plain` is the historical
/// unbounded `.sql` file; `SplitZip` packages the SQL into multiple
/// `part-N.sql` entries inside a `.zip` when `TableExportRequest::split_max_mb`
/// is set.
enum TableExportSqlWriter {
    Plain(BufWriter<std::fs::File>),
    SplitZip(Box<crate::export_split_zip::SplitZipExportWriter>),
}

impl TableExportSqlWriter {
    fn write_sql_unit(&mut self, unit: &[u8]) -> std::io::Result<()> {
        match self {
            Self::Plain(writer) => writer.write_all(unit),
            Self::SplitZip(writer) => writer.write_sql_unit(unit),
        }
    }
}

impl Write for TableExportSqlWriter {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(writer) => writer.write(buffer),
            Self::SplitZip(writer) => writer.write(buffer),
        }
    }

    fn write_fmt(&mut self, fmt: std::fmt::Arguments<'_>) -> std::io::Result<()> {
        let mut unit = String::new();
        std::fmt::write(&mut unit, fmt).map_err(|_| std::io::Error::other("Failed to format SQL export unit"))?;
        self.write_sql_unit(unit.as_bytes())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(writer) => writer.flush(),
            Self::SplitZip(writer) => writer.flush(),
        }
    }
}

impl TableExportSqlWriter {
    fn finish(self, source_file_name: &str) -> Result<(), String> {
        match self {
            Self::Plain(mut writer) => writer.flush().map_err(|error| format!("Failed to flush export file: {error}")),
            Self::SplitZip(writer) => writer.finish(source_file_name),
        }
    }
}

fn write_sql_export_statements(
    file: &mut impl Write,
    statements: Vec<String>,
    wrote_statements: &mut bool,
) -> Result<(), String> {
    for statement in statements {
        if *wrote_statements {
            file.write_all(b"\n").map_err(|e| format!("Failed to write SQL: {e}"))?;
        }
        file.write_all(statement.as_bytes()).map_err(|e| format!("Failed to write SQL: {e}"))?;
        *wrote_statements = true;
    }
    Ok(())
}

/// SQL 导出 INSERT 目标的 schema 参数：`omitDatabaseQualifier`（前端已按「生成 SQL 时
/// 包含数据库名」设置与引擎规则解析）为 true 时省略库/模式限定，其余情况保持原行为
/// （issue #10771）。读取/游标 SQL 仍使用完整限定名。
fn export_insert_target_schema(request: &TableExportRequest, database_type: DatabaseType) -> Option<String> {
    if request.omit_database_qualifier == Some(true) {
        None
    } else {
        table_export_schema(database_type, request).map(str::to_owned)
    }
}

fn create_table_export_sql_writer(
    request: &TableExportRequest,
    output_path: &Path,
) -> Result<TableExportSqlWriter, String> {
    if let Some(max_mb) = request.split_max_mb {
        let stem =
            Path::new(&request.file_path).file_stem().and_then(|stem| stem.to_str()).unwrap_or(&request.table_name);
        let writer = crate::export_split_zip::SplitZipExportWriter::create(output_path, max_mb, stem, "sql")?;
        return Ok(TableExportSqlWriter::SplitZip(Box::new(writer)));
    }
    Ok(TableExportSqlWriter::Plain(BufWriter::new(
        std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?,
    )))
}

#[allow(clippy::too_many_arguments)]
async fn try_export_native_table_stream(
    state: &AppState,
    pool_key: &str,
    request: &TableExportRequest,
    output_path: &Path,
    db_type: &DatabaseType,
    sql_context: &TableExportSqlContext<'_>,
    col_names: &[String],
    query_col_names: &[String],
    column_types: &[Option<String>],
    column_extras: &[Option<String>],
    sql_projection: Option<&SqlExportProjection>,
    primary_keys: &[String],
    total_rows: Option<u64>,
    row_limit: Option<usize>,
    batch_size: usize,
    on_progress: &impl Fn(TableExportProgress),
    cancellation: &TableExportCancellation,
    xlsx_font_family: Option<&str>,
) -> Result<bool, String> {
    // PostgreSQL允许按未选中的主键排序。自定义排序可能引用列序号，需要保留原查询列顺序。
    let selected_columns = sql_projection
        .filter(|_| {
            *db_type == DatabaseType::Postgres
                && request.order_by.as_deref().is_none_or(|order| order.trim().is_empty())
                && request.selected_columns.as_ref().is_some_and(|columns| columns.len() < query_col_names.len())
        })
        .map(|projection| projection.project(query_col_names));
    let sql = table_cursor_sql(
        request,
        sql_context,
        selected_columns.as_deref().unwrap_or(query_col_names),
        column_types,
        primary_keys,
    );
    let cancelled = cancellation.cancelled.as_ref();
    let cancel_token = &cancellation.token;
    let mut rows_exported = 0_u64;
    let mut last_progress_rows = 0;
    let mut last_progress_at = std::time::Instant::now();
    let emit_running = |rows_exported| {
        on_progress(TableExportProgress {
            export_id: request.export_id.clone(),
            table_name: request.table_name.clone(),
            rows_exported,
            total_rows,
            status: ExportStatus::Running,
            error_message: None,
        });
    };
    let mut report_progress = |rows_exported| {
        if crate::query_result_export::should_emit_stream_progress(
            rows_exported,
            last_progress_rows,
            batch_size as u64,
            last_progress_at.elapsed(),
        ) {
            emit_running(rows_exported);
            last_progress_rows = rows_exported;
            last_progress_at = std::time::Instant::now();
        }
    };

    let stream_result = match request.format.to_lowercase().as_str() {
        "csv" => {
            let mut file =
                BufWriter::new(std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?);
            if !request.csv_without_bom {
                file.write_all(b"\xEF\xBB\xBF").map_err(|e| format!("Failed to write BOM: {e}"))?;
            }
            let header = format_csv_with_options(
                col_names,
                &[],
                request.csv_quote_mode,
                csv_null_literal(&request.null_literal),
            );
            let header = header.strip_suffix('\n').unwrap_or(&header);
            file.write_all(header.as_bytes()).map_err(|e| format!("Failed to write CSV: {e}"))?;
            let mut row_buffer = String::new();

            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        column_types,
                        request.date_time_format.as_deref(),
                    );
                    write_table_text_row(
                        &mut file,
                        true,
                        formatted.as_ref(),
                        &mut row_buffer,
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    )?;
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                file.flush().map_err(|e| format!("Failed to flush export file: {e}"))?;
            }
            result
        }
        "txt" => {
            let mut file =
                BufWriter::new(std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?);
            let header = format_tsv(col_names, &[]);
            let header = header.strip_suffix('\n').unwrap_or(&header);
            file.write_all(header.as_bytes()).map_err(|e| format!("Failed to write TXT: {e}"))?;
            let mut row_buffer = String::new();

            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        column_types,
                        request.date_time_format.as_deref(),
                    );
                    write_table_text_row(
                        &mut file,
                        false,
                        formatted.as_ref(),
                        &mut row_buffer,
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    )?;
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                file.flush().map_err(|e| format!("Failed to flush export file: {e}"))?;
            }
            result
        }
        "xlsx" => {
            let xlsx_column_types = export_column_types(request, column_types);
            let column_comments: Vec<Option<String>> = request.column_comments.clone().unwrap_or_default();
            let xlsx_file =
                std::fs::File::create(output_path).map_err(|e| format!("Failed to create XLSX file: {e}"))?;
            let mut writer = start_streaming_xlsx_workbook_with_options(
                BufWriter::new(xlsx_file),
                Some(&request.table_name),
                col_names,
                &xlsx_column_types,
                &column_comments,
                &[],
                request.date_time_format.as_deref(),
                request.numeric_column_right_align,
                request.auto_filter.unwrap_or(true),
                request.header_comment_rows,
            )?
            .with_bigint_as_text(request.bigint_as_text);
            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        column_types,
                        request.date_time_format.as_deref(),
                    );
                    writer.write_row(formatted.as_ref()).map_err(|e| format!("Failed to write XLSX row: {e}"))?;
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Writing,
                    error_message: None,
                });
                let mut xlsx_buf = finish_streaming_xlsx_workbook(writer.with_font_family(xlsx_font_family))
                    .map_err(|e| format!("Failed to finalize XLSX file: {e}"))?;
                xlsx_buf.flush().map_err(|e| format!("Failed to flush XLSX file: {e}"))?;
            }
            result
        }
        "json" => {
            let mut file =
                BufWriter::new(std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?);
            file.write_all(b"[\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
            let mut is_first_row = true;
            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    if !is_first_row {
                        file.write_all(b",\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
                    }
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        column_types,
                        request.date_time_format.as_deref(),
                    );
                    write_json_row_object(&mut file, col_names, formatted.as_ref())?;
                    is_first_row = false;
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                file.write_all(b"\n]\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
                file.flush().map_err(|e| format!("Failed to flush export file: {e}"))?;
            }
            result
        }
        "markdown" | "md" => {
            let mut file =
                BufWriter::new(std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?);
            file.write_all(format_markdown_header(col_names).as_bytes())
                .map_err(|e| format!("Failed to write Markdown: {e}"))?;
            let mut wrote_rows = false;
            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    let formatted = crate::temporal_format::format_temporal_export_row(
                        row,
                        column_types,
                        request.date_time_format.as_deref(),
                    );
                    let rows_markdown = format_markdown_rows(&[formatted]);
                    if !rows_markdown.is_empty() {
                        if wrote_rows {
                            file.write_all(b"\n").map_err(|e| format!("Failed to write Markdown: {e}"))?;
                        }
                        file.write_all(rows_markdown.as_bytes())
                            .map_err(|e| format!("Failed to write Markdown: {e}"))?;
                        wrote_rows = true;
                    }
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                file.write_all(b"\n").map_err(|e| format!("Failed to write Markdown: {e}"))?;
                file.flush().map_err(|e| format!("Failed to flush export file: {e}"))?;
            }
            result
        }
        "sql" => {
            let mut file = create_table_export_sql_writer(request, output_path)?;
            let projection = sql_projection.ok_or_else(|| "Missing SQL export projection".to_string())?;
            let project_rows = selected_columns.is_none() && request.selected_columns.is_some();
            let columns = selected_columns.unwrap_or_else(|| projection.project(col_names));
            let types = projection.project(column_types);
            let extras = projection.project(column_extras);
            let exclude_columns = projection.project_excluded_columns(
                col_names,
                &sql_export_excluded_primary_keys(
                    Some(*db_type),
                    request.primary_key_mode,
                    primary_keys,
                    col_names,
                    column_extras,
                ),
            );
            let mut pending_rows: Vec<Vec<Value>> = Vec::new();
            let mut wrote_statements = false;
            let mut flush_pending =
                |file: &mut TableExportSqlWriter, pending_rows: &mut Vec<Vec<Value>>| -> Result<(), String> {
                    if pending_rows.is_empty() {
                        return Ok(());
                    }
                    let statements = build_export_insert_statements_excluding_with_dialect(
                        BuildExportInsertStatementsOptions {
                            database_type: Some(*db_type),
                            identifier_quote: request.identifier_quote.clone(),
                            schema: export_insert_target_schema(request, *db_type),
                            table_name: Some(request.table_name.clone()),
                            qualified_table_name: None,
                            columns: columns.clone(),
                            column_types: types.clone(),
                            column_extras: extras.clone(),
                            spatial_columns: Vec::new(),
                            spatial_values: Vec::new(),
                            rows: std::mem::take(pending_rows),
                            batch_size: Some(request.insert_mode.batch_size(SQL_INSERT_BATCH_SIZE)),
                            preserve_original_language: false,
                        },
                        &exclude_columns,
                        request.insert_dialect,
                    )?;
                    write_sql_export_statements(file, statements, &mut wrote_statements)?;
                    Ok(())
                };
            let result = stream_native_table_rows(
                state,
                pool_key,
                db_type,
                &sql,
                row_limit,
                cancelled,
                cancel_token.clone(),
                |row| {
                    pending_rows.push(if project_rows { projection.project(row) } else { row.to_vec() });
                    if request.insert_mode.flush_each_row() || pending_rows.len() >= SQL_INSERT_BATCH_SIZE {
                        flush_pending(&mut file, &mut pending_rows)?;
                    }
                    rows_exported += 1;
                    report_progress(rows_exported);
                    Ok(())
                },
            )
            .await;
            if result.is_ok() {
                flush_pending(&mut file, &mut pending_rows)?;
                if wrote_statements {
                    file.write_all(b"\n").map_err(|e| format!("Failed to write SQL: {e}"))?;
                }
                file.finish(&format!("{}.sql", request.table_name))?;
            }
            result
        }
        _ => Ok(false),
    };

    match stream_result {
        Ok(false) => Ok(false),
        Ok(true) => {
            if rows_exported > last_progress_rows {
                emit_running(rows_exported);
            }
            on_progress(TableExportProgress {
                export_id: request.export_id.clone(),
                table_name: request.table_name.clone(),
                rows_exported,
                total_rows,
                status: ExportStatus::Done,
                error_message: None,
            });
            Ok(true)
        }
        Err(error) if cancellation.is_cancelled() || error == crate::query::canceled_error() => {
            on_progress(TableExportProgress {
                export_id: request.export_id.clone(),
                table_name: request.table_name.clone(),
                rows_exported,
                total_rows,
                status: ExportStatus::Cancelled,
                error_message: Some("Export cancelled".to_string()),
            });
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

fn next_export_batch_size(row_limit: Option<usize>, rows_exported: u64, batch_size: usize) -> Option<usize> {
    let remaining = row_limit.map(|limit| limit.saturating_sub(rows_exported as usize));
    if matches!(remaining, Some(0)) {
        return None;
    }
    Some(remaining.map_or(batch_size, |value| value.min(batch_size)).max(1))
}

pub async fn export_table_data_core(
    state: &AppState,
    request: &TableExportRequest,
    on_progress: impl Fn(TableExportProgress),
) -> Result<(), String> {
    export_table_data_with_cleanup(
        state,
        request,
        Path::new(&request.file_path),
        TableExportCancellation::for_legacy_export(&request.export_id),
        on_progress,
        false,
        None,
    )
    .await
    .result
}

pub struct ExportCompletion {
    pub result: Result<(), String>,
    pub cleanup: Result<(), String>,
}

pub async fn export_table_data_core_with_completion(
    state: &AppState,
    request: &TableExportRequest,
    on_progress: impl Fn(TableExportProgress),
) -> ExportCompletion {
    export_table_data_with_cleanup(
        state,
        request,
        Path::new(&request.file_path),
        TableExportCancellation::for_legacy_export(&request.export_id),
        on_progress,
        true,
        None,
    )
    .await
}

/// Exports to a caller-owned staging file. The user-facing destination in the
/// request still supplies names for formats such as split SQL ZIP archives.
pub async fn export_table_data_to_path_with_completion(
    state: &AppState,
    request: &TableExportRequest,
    output_path: &Path,
    cancellation: TableExportCancellation,
    on_progress: impl Fn(TableExportProgress),
    xlsx_font_family: Option<&str>,
) -> ExportCompletion {
    export_table_data_with_cleanup(state, request, output_path, cancellation, on_progress, true, xlsx_font_family).await
}

pub async fn export_table_data_with_cleanup(
    state: &AppState,
    request: &TableExportRequest,
    output_path: &Path,
    cancellation: TableExportCancellation,
    on_progress: impl Fn(TableExportProgress),
    report_completion: bool,
    xlsx_font_family: Option<&str>,
) -> ExportCompletion {
    if let Err(error) =
        crate::query::mysql_data_charset_policy::check_export(state, &request.connection_id, &request.format).await
    {
        return ExportCompletion { result: Err(error), cleanup: Ok(()) };
    }
    let cancel_watcher = cancellation.legacy_export_id.as_ref().map(|export_id| {
        tokio::spawn(start_export_cancel_watcher(
            export_id.clone(),
            cancellation.cancelled.clone(),
            cancellation.token(),
        ))
    });
    let last_rows_exported = std::sync::atomic::AtomicU64::new(0);
    let tracked_progress = |progress: TableExportProgress| {
        last_rows_exported.store(progress.rows_exported, Ordering::SeqCst);
        on_progress(progress);
    };
    let cleanup_error = std::sync::Mutex::new(None);
    let mut duckdb_snapshot = None;
    let result = Box::pin(export_table_data_core_inner(
        state,
        request,
        output_path,
        &tracked_progress,
        &cancellation,
        &cleanup_error,
        &mut duckdb_snapshot,
        xlsx_font_family,
    ))
    .await;
    if let Some(cancel_watcher) = cancel_watcher {
        cancel_watcher.abort();
    }
    let snapshot_cleanup = if let Some(snapshot) = duckdb_snapshot {
        if report_completion {
            snapshot.close_with_completion(state).await
        } else {
            snapshot.close(state).await;
            Ok(())
        }
    } else {
        Ok(())
    };
    let client_session_id = table_export_client_session_id(&request.export_id);
    let pool_cleanup = if report_completion {
        state
            .close_client_session_pool_with_completion(
                &request.connection_id,
                Some(&request.database),
                &client_session_id,
            )
            .await
            .map(|_| ())
    } else {
        let _ =
            state.close_client_session_pool(&request.connection_id, Some(&request.database), &client_session_id).await;
        Ok(())
    };
    let mut cleanup = snapshot_cleanup.and(pool_cleanup);
    if report_completion {
        if let Some(error) = cleanup_error.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()) {
            cleanup = Err(error);
        }
    }
    let result = match result {
        Err(error) if cancellation.is_cancelled() || error == crate::query::canceled_error() => {
            on_progress(TableExportProgress {
                export_id: request.export_id.clone(),
                table_name: request.table_name.clone(),
                rows_exported: last_rows_exported.load(Ordering::SeqCst),
                total_rows: None,
                status: ExportStatus::Cancelled,
                error_message: Some("Export cancelled".to_string()),
            });
            Ok(())
        }
        result => result,
    };
    ExportCompletion { result, cleanup }
}

fn table_export_request_for_pool<'a>(
    request: &'a TableExportRequest,
    pool_quote: Option<String>,
    columns: &[String],
) -> Result<Cow<'a, TableExportRequest>, String> {
    let Some(quote) = pool_quote else {
        return Ok(Cow::Borrowed(request));
    };
    if Some(&quote) == request.identifier_quote.as_ref() {
        return Ok(Cow::Borrowed(request));
    }
    // Replacing a stale cached quote while leaving opaque filter/sort SQL
    // untouched can turn `"Status" = 'active'` into a string comparison in
    // openGauss B mode and silently export zero rows. For A/default -> B,
    // fail closed only when a double-quoted token in identifier position
    // matches a real column of this table so manual B-mode string literals
    // such as `status = "active"` are never falsely blocked; for B -> A,
    // any code-position backtick is always a syntax error and fails closed.
    let assumed_quote = request.identifier_quote.as_deref().unwrap_or("\"");
    if let (Some(conflicting), Some(target)) =
        (assumed_quote.as_bytes().first().copied(), quote.as_bytes().first().copied())
    {
        if conflicting != target {
            for (clause_name, clause) in
                [("filter", request.where_input.as_deref()), ("sort", request.order_by.as_deref())]
            {
                let has_conflict = clause.is_some_and(|sql| {
                    if sql.trim().is_empty() {
                        return false;
                    }
                    if conflicting == b'"' && target == b'`' {
                        crate::transfer::opengauss::sql_has_conflicting_double_quoted_column(sql, columns)
                    } else {
                        crate::transfer::opengauss::sql_contains_conflicting_quote(sql, conflicting, target)
                    }
                });
                if has_conflict {
                    return Err(format!(
                        "Table export {clause_name} clause contains {assumed_quote} column quotes that conflict with the selected database's {quote} identifier quote; use {quote} quotes for identifiers before exporting"
                    ));
                }
            }
        }
    }
    let mut resolved = request.clone();
    resolved.identifier_quote = Some(quote);
    Ok(Cow::Owned(resolved))
}

async fn export_table_data_core_inner(
    state: &AppState,
    request: &TableExportRequest,
    output_path: &Path,
    on_progress: &impl Fn(TableExportProgress),
    cancellation: &TableExportCancellation,
    cleanup_error: &std::sync::Mutex<Option<String>>,
    duckdb_snapshot: &mut Option<DuckDbExportSnapshot>,
    xlsx_font_family: Option<&str>,
) -> Result<(), String> {
    let cancel_token = &cancellation.token;
    cancellation.ensure_active()?;
    // 1. Get database type
    let (db_type, tree_mode) = {
        let configs = state.configs.read().await;
        let config = configs
            .get(&request.connection_id)
            .ok_or_else(|| format!("Connection config not found: {}", request.connection_id))?;
        (super::table_read_dialect(config), iotdb_export::tree_mode(config))
    };
    let mut tree_request;
    let request = if tree_mode && request.schema.as_deref().is_none_or(|s| s.trim().is_empty()) {
        tree_request = request.clone();
        tree_request.schema = Some(request.database.clone());
        &tree_request
    } else {
        request
    };

    // 2. Get pool
    let client_session_id = table_export_client_session_id(&request.export_id);
    let pool_key = state
        .get_or_create_pool_for_session(&request.connection_id, Some(&request.database), Some(&client_session_id))
        .await?;
    let pool_quote = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return Err(crate::query::canceled_error()),
        result = crate::transfer::opengauss_pool_identifier_quote(state, &request.connection_id, &pool_key, &db_type) => result?,
    };
    let sql_context = TableExportSqlContext {
        iotdb_tree: tree_mode,
        ..table_export_sql_context(db_type, table_export_schema(db_type, request))
    };

    // 3. Resolve columns. Data grid exports can provide columns/primary keys
    // directly, which avoids expensive metadata round-trips on JDBC drivers.
    let requested_columns = request.columns.as_ref().filter(|columns| !columns.is_empty());
    let (col_names, column_types, mut column_extras, primary_keys) = if let Some(requested_columns) = requested_columns
    {
        let (mut col_names, requested_column_types, primary_keys) = resolve_requested_export_columns(
            db_type,
            requested_columns,
            request.column_types.as_deref(),
            request.primary_keys.as_deref(),
        );
        let xlsx_needs_types = request.bigint_as_text
            && request.format.eq_ignore_ascii_case("xlsx")
            && (requested_column_types.len() != col_names.len()
                || requested_column_types.iter().any(|column_type| column_type.as_deref().is_none_or(str::is_empty)));
        let needs_column_metadata =
            requested_sql_export_needs_column_metadata(db_type, &request.format) || xlsx_needs_types;
        let (mut column_types, mut column_extras) = if needs_column_metadata {
            let table_columns = Box::pin(crate::schema::get_columns_core(
                state,
                &request.connection_id,
                &request.database,
                request.schema.as_deref().unwrap_or(""),
                &request.table_name,
            ))
            .await?;
            (
                resolve_requested_export_column_types(db_type, &col_names, &requested_column_types, &table_columns),
                resolve_requested_export_column_extras(db_type, &col_names, &table_columns),
            )
        } else {
            (
                requested_column_types,
                resolve_requested_column_extras_by_position(
                    db_type,
                    requested_columns,
                    request.column_extras.as_deref(),
                ),
            )
        };
        if tree_mode && request.format.eq_ignore_ascii_case("sql") {
            iotdb_export::add_implicit_time(&mut col_names, &mut column_types, &mut column_extras);
        }
        (col_names, column_types, column_extras, primary_keys)
    } else {
        let columns = Box::pin(crate::schema::get_columns_core(
            state,
            &request.connection_id,
            &request.database,
            request.schema.as_deref().unwrap_or(""),
            &request.table_name,
        ))
        .await?;
        let mut col_names: Vec<String> = columns.iter().map(|c| c.name.clone()).collect();
        let mut column_types: Vec<Option<String>> = columns.iter().map(|c| Some(c.data_type.clone())).collect();
        let mut column_extras: Vec<Option<String>> = columns.iter().map(|c| c.extra.clone()).collect();
        if tree_mode {
            iotdb_export::add_implicit_time(&mut col_names, &mut column_types, &mut column_extras);
        }
        let primary_keys: Vec<String> = columns.iter().filter(|c| c.is_primary_key).map(|c| c.name.clone()).collect();
        (col_names, column_types, column_extras, primary_keys)
    };
    if request.format.eq_ignore_ascii_case("sql")
        && db_type == DatabaseType::Dameng
        && column_extras
            .iter()
            .any(|extra| extra.as_deref().is_some_and(|e| e.to_ascii_lowercase().contains("identity")))
    {
        if let Ok(ddl) = Box::pin(crate::schema::get_table_ddl_core(
            state,
            &request.connection_id,
            &request.database,
            request.schema.as_deref().unwrap_or(""),
            &request.table_name,
            None,
        ))
        .await
        {
            if crate::data::database_export::is_dameng_auto_increment_ddl(&ddl) {
                column_extras = column_extras
                    .into_iter()
                    .map(|extra| {
                        if extra.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("identity")) {
                            Some("auto_increment".to_string())
                        } else {
                            extra
                        }
                    })
                    .collect();
            }
        }
    }

    // First validate against the projected/known columns with zero extra metadata
    // round trips. If that passes on an A/default -> B quote override for a
    // column-subset export whose filter/sort still contains a double-quoted token
    // in identifier position, load the full table column list (falling back to a
    // zero-row query when catalog metadata is empty, and failing closed if no
    // usable column list is returned) so omitted columns (e.g. exporting only
    // `id` with `"Status" <> 'inactive'`) are still caught before B mode
    // evaluates them as constant string comparisons.
    let mut resolved = table_export_request_for_pool(request, pool_quote.clone(), &col_names)?;
    if pool_quote.as_deref() == Some("`")
        && request.identifier_quote.as_deref() != Some("`")
        && requested_columns.is_some()
        && [request.where_input.as_deref(), request.order_by.as_deref()]
            .into_iter()
            .flatten()
            .any(|sql| !sql.trim().is_empty() && crate::transfer::opengauss::sql_has_double_quoted_identifier(sql))
    {
        cancellation.ensure_active()?;
        let fetched_columns = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(crate::query::canceled_error()),
            result = crate::schema::get_columns_core_for_session(
                state,
                &request.connection_id,
                &request.database,
                request.schema.as_deref().unwrap_or(""),
                &request.table_name,
                Some(&client_session_id),
            ) => result?,
        };
        let mut table_column_names: Vec<String> = fetched_columns.into_iter().map(|column| column.name).collect();
        if table_column_names.is_empty() {
            cancellation.ensure_active()?;
            let qualified = crate::transfer::qualified_table_with_explicit_quote(
                &request.table_name,
                sql_context.schema.unwrap_or(""),
                &db_type,
                None,
                Some("`"),
            );
            let probe_sql = format!("SELECT * FROM {qualified} WHERE 1 = 0");
            let probe_result = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => return Err(crate::query::canceled_error()),
                result = execute_read_on_pool(state, &pool_key, &probe_sql) => result,
            };
            if let Ok(result) = probe_result {
                table_column_names = result.columns;
            }
        }
        if table_column_names.is_empty() {
            return Err(
                "Table export filter/sort validation could not resolve full table columns for openGauss B mode; use ` quotes for identifiers before exporting"
                    .to_string(),
            );
        }
        let mut all_columns = col_names.clone();
        for name in table_column_names {
            if !all_columns.iter().any(|existing| existing == &name) {
                all_columns.push(name);
            }
        }
        resolved = table_export_request_for_pool(request, pool_quote, &all_columns)?;
    }
    cancellation.ensure_active()?;
    let request = resolved.as_ref();
    let sql_projection = if request.format.eq_ignore_ascii_case("sql") {
        Some(SqlExportProjection::resolve(&col_names, request.selected_columns.as_deref())?)
    } else {
        None
    };

    if col_names.is_empty() {
        return Err("No columns found for table".to_string());
    }
    if let Some(projection) = &sql_projection {
        ensure_sql_insert_export_types_supported(&request.format, &projection.project(&column_types))?;
    }
    let query_col_names = table_export_query_columns(request, &sql_context, &col_names)?;
    let tree_device = tree_mode.then(|| iotdb_export::device(sql_context.schema, &request.table_name));
    if let Some(device) = &tree_device {
        iotdb_export::validate_measurements(device, &query_col_names)?;
    }

    // Use keyset pagination when all PKs are in the selected (filtered) columns.
    // This avoids the OFFSET performance penalty for large tables.
    // When no PK is available, falls back to offset-based pagination.
    let has_custom_filter_or_order = request.where_input.as_ref().is_some_and(|value| !value.trim().is_empty())
        || request.order_by.as_ref().is_some_and(|value| !value.trim().is_empty());
    let use_keyset = !tree_mode
        && db_type != DatabaseType::InfluxDb
        && !has_custom_filter_or_order
        && !primary_keys.is_empty()
        && primary_keys.iter().all(|pk| col_names.contains(pk));

    // PK column indices within result rows (for extracting last-row values)
    let pk_indices: Vec<usize> = if use_keyset {
        primary_keys.iter().map(|pk| col_names.iter().position(|c| c == pk).unwrap()).collect()
    } else {
        Vec::new()
    };

    // 6. Get total row count for progress estimation when requested. Data
    // grid exports skip this by default because COUNT can be the slowest query
    // on large HANA/JDBC tables, especially with filters.
    let row_limit = request.row_limit;
    let total_rows = if request.skip_count || db_type == DatabaseType::VictoriaMetrics {
        None
    } else {
        let count_query = count_sql_with_where_and_identifier_quote(
            &request.table_name,
            sql_context.schema.unwrap_or(""),
            &sql_context.database_type,
            request.where_input.as_deref(),
            None,
            request.identifier_quote.as_deref(),
        );
        match execute_table_export_count(state, &pool_key, request, &count_query, cancel_token.clone()).await {
            Ok(result) => result
                .rows
                .first()
                .and_then(|r| r.first())
                .and_then(|v| match v {
                    Value::Number(n) => n.as_u64(),
                    Value::String(s) => s.parse::<u64>().ok(),
                    _ => None,
                })
                .map(|total| row_limit.map_or(total, |limit| total.min(limit as u64))),
            Err(_) => None,
        }
    };

    cancellation.ensure_active()?;

    // 7. Emit initial Running progress
    on_progress(TableExportProgress {
        export_id: request.export_id.clone(),
        table_name: request.table_name.clone(),
        rows_exported: 0,
        total_rows,
        status: ExportStatus::Running,
        error_message: None,
    });

    if Box::pin(try_export_native_table_stream(
        state,
        &pool_key,
        request,
        output_path,
        &db_type,
        &sql_context,
        &col_names,
        query_col_names.as_ref(),
        &column_types,
        &column_extras,
        sql_projection.as_ref(),
        &primary_keys,
        total_rows,
        row_limit,
        request.batch_size.unwrap_or(DEFAULT_BATCH_SIZE).max(1),
        on_progress,
        cancellation,
        xlsx_font_family,
    ))
    .await?
    {
        return Ok(());
    }

    if db_type == DatabaseType::DuckDb {
        on_progress(TableExportProgress {
            export_id: request.export_id.clone(),
            table_name: request.table_name.clone(),
            rows_exported: 0,
            total_rows,
            status: ExportStatus::PreparingSnapshot,
            error_message: None,
        });
        let snapshot = duckdb_snapshot.insert(DuckDbExportSnapshot::new(
            &request.connection_id,
            &request.database,
            request.schema.as_deref(),
            QueryExecutionOptions {
                client_session_id: Some(client_session_id),
                // Bounds the small paged reads only: materialization runs as a
                // full source scan and deliberately ignores the interactive
                // query timeout so it cannot SIGKILL the worker mid-export.
                timeout_secs: Some(table_export_query_timeout_secs(state, &pool_key).await),
                ..Default::default()
            },
        ));
        let sql = table_cursor_sql(request, &sql_context, query_col_names.as_ref(), &column_types, &primary_keys);
        Box::pin(snapshot.materialize(state, &sql, row_limit, Some(cancel_token.clone()))).await?;
    }

    cancellation.ensure_active()?;

    // 8. Create output file
    let mut file = if request.format.eq_ignore_ascii_case("sql") {
        create_table_export_sql_writer(request, output_path)?
    } else {
        TableExportSqlWriter::Plain(BufWriter::new(
            std::fs::File::create(output_path).map_err(|e| format!("Failed to create file: {e}"))?,
        ))
    };
    let mut text_buffer = String::new();

    let mut rows_exported: u64 = 0;
    let batch_size = request.batch_size.unwrap_or(DEFAULT_BATCH_SIZE).max(1);
    let mut offset: u64 = 0;
    let mut cursor_session: Option<TableExportCursorSession> = None;
    let mut table_read_attempted = false;
    let mut table_read_completed = false;

    // The tree agent returns Time even for measurement-only projections.
    // Align every writer to its declared headers before formatting any cells.
    let align_batch = |mut batch: QueryResult| -> Result<QueryResult, String> {
        if let Some(device) = &tree_device {
            if !batch.rows.is_empty() {
                iotdb_export::align_rows(
                    device,
                    &col_names,
                    &batch.columns,
                    &mut batch.rows,
                    sql_projection.is_some(),
                )?;
            }
        }
        Ok(batch)
    };

    // Track last primary key values for keyset pagination
    let mut last_pk_values: Vec<Value> = Vec::new();

    match request.format.to_lowercase().as_str() {
        "csv" => {
            // Write UTF-8 BOM
            if !request.csv_without_bom {
                file.write_all(b"\xEF\xBB\xBF").map_err(|e| format!("Failed to write BOM: {e}"))?;
            }

            let mut is_first_batch = true;

            loop {
                // Check cancellation between batches
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }
                let formatted_rows = crate::temporal_format::format_temporal_export_rows_cow(
                    &result.rows,
                    &column_types,
                    request.date_time_format.as_deref(),
                );

                if is_first_batch {
                    // First batch: write header + rows via format_csv
                    let csv_content = format_csv_with_options(
                        &col_names,
                        formatted_rows.as_ref(),
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    );
                    file.write_all(csv_content.as_bytes()).map_err(|e| format!("Failed to write CSV: {e}"))?;
                    is_first_batch = false;
                } else {
                    // Subsequent batches: write rows only (prepend newline for separation)
                    write_table_text_rows(
                        &mut file,
                        true,
                        formatted_rows.as_ref(),
                        &mut text_buffer,
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    )?;
                }

                rows_exported += row_count as u64;

                if use_keyset {
                    // Keyset pagination: track last PK values for next batch
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }
        }
        "txt" => {
            let mut is_first_batch = true;
            let header = format_tsv(&col_names, &[]);
            let header = header.strip_suffix('\n').unwrap_or(&header);
            file.write_all(header.as_bytes()).map_err(|e| format!("Failed to write TXT: {e}"))?;

            loop {
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }
                let formatted_rows = crate::temporal_format::format_temporal_export_rows_cow(
                    &result.rows,
                    &column_types,
                    request.date_time_format.as_deref(),
                );

                if is_first_batch {
                    write_table_text_rows(
                        &mut file,
                        false,
                        formatted_rows.as_ref(),
                        &mut text_buffer,
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    )?;
                    is_first_batch = false;
                } else {
                    write_table_text_rows(
                        &mut file,
                        false,
                        formatted_rows.as_ref(),
                        &mut text_buffer,
                        request.csv_quote_mode,
                        csv_null_literal(&request.null_literal),
                    )?;
                }

                rows_exported += row_count as u64;

                if use_keyset {
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }
        }
        "xlsx" => {
            let xlsx_column_types = export_column_types(request, &column_types);
            let column_comments: Vec<Option<String>> = request.column_comments.clone().unwrap_or_default();
            // Create a dedicated file handle for the streaming XLSX writer
            // instead of cloning the outer BufWriter's handle.  This avoids
            // sharing a file descriptor between two independent buffers.
            let xlsx_file =
                std::fs::File::create(output_path).map_err(|e| format!("Failed to create XLSX file: {e}"))?;
            let mut writer = start_streaming_xlsx_workbook_with_options(
                BufWriter::new(xlsx_file),
                Some(&request.table_name),
                &col_names,
                &xlsx_column_types,
                &column_comments,
                &[],
                request.date_time_format.as_deref(),
                request.numeric_column_right_align,
                request.auto_filter.unwrap_or(true),
                request.header_comment_rows,
            )?
            .with_bigint_as_text(request.bigint_as_text);

            loop {
                // Check cancellation between batches
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }

                for row in &result.rows {
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        &column_types,
                        request.date_time_format.as_deref(),
                    );
                    writer.write_row(formatted.as_ref()).map_err(|e| format!("Failed to write XLSX row: {e}"))?;
                }
                rows_exported += row_count as u64;

                if use_keyset {
                    // Keyset pagination: track last PK values for next batch
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }

            // Emit Writing progress before building XLSX
            on_progress(TableExportProgress {
                export_id: request.export_id.clone(),
                table_name: request.table_name.clone(),
                rows_exported,
                total_rows,
                status: ExportStatus::Writing,
                error_message: None,
            });

            // Explicitly flush the XLSX writer's BufWriter so IO errors
            // (e.g. disk-full) are surfaced rather than silently swallowed
            // by Drop.
            let mut xlsx_buf = finish_streaming_xlsx_workbook(writer.with_font_family(xlsx_font_family))
                .map_err(|e| format!("Failed to finalize XLSX file: {e}"))?;
            xlsx_buf.flush().map_err(|e| format!("Failed to flush XLSX file: {e}"))?;
        }
        "json" => {
            file.write_all(b"[\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
            let mut is_first_row = true;

            loop {
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }

                for row in &result.rows {
                    if !is_first_row {
                        file.write_all(b",\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
                    }
                    let formatted = crate::temporal_format::format_temporal_export_row_cow(
                        row,
                        &column_types,
                        request.date_time_format.as_deref(),
                    );
                    write_json_row_object(&mut file, &col_names, formatted.as_ref())?;
                    is_first_row = false;
                }

                rows_exported += row_count as u64;
                if use_keyset {
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }

            file.write_all(b"\n]\n").map_err(|e| format!("Failed to write JSON: {e}"))?;
        }
        "markdown" | "md" => {
            file.write_all(format_markdown_header(&col_names).as_bytes())
                .map_err(|e| format!("Failed to write Markdown: {e}"))?;
            let mut wrote_rows = false;

            loop {
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }

                let formatted_rows = crate::temporal_format::format_temporal_export_rows_cow(
                    &result.rows,
                    &column_types,
                    request.date_time_format.as_deref(),
                );
                let rows_markdown = format_markdown_rows(formatted_rows.as_ref());
                if !rows_markdown.is_empty() {
                    if wrote_rows {
                        file.write_all(b"\n").map_err(|e| format!("Failed to write Markdown: {e}"))?;
                    }
                    file.write_all(rows_markdown.as_bytes()).map_err(|e| format!("Failed to write Markdown: {e}"))?;
                    wrote_rows = true;
                }

                rows_exported += row_count as u64;
                if use_keyset {
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }

            file.write_all(b"\n").map_err(|e| format!("Failed to write Markdown: {e}"))?;
        }
        "sql" => {
            let mut wrote_statements = false;
            let projection = sql_projection.as_ref().ok_or_else(|| "Missing SQL export projection".to_string())?;
            let exclude_columns = projection.project_excluded_columns(
                &col_names,
                &sql_export_excluded_primary_keys(
                    Some(db_type),
                    request.primary_key_mode,
                    &primary_keys,
                    &col_names,
                    &column_extras,
                ),
            );
            if tree_mode {
                let selected = projection.project(&col_names);
                if selected.len() < 2
                    || !selected[0].eq_ignore_ascii_case("time")
                    || exclude_columns.iter().any(|column| column.eq_ignore_ascii_case("time"))
                {
                    return Err("IoTDB tree SQL export requires Time followed by at least one measurement".to_owned());
                }
            }

            loop {
                if cancellation.is_cancelled() {
                    on_progress(TableExportProgress {
                        export_id: request.export_id.clone(),
                        table_name: request.table_name.clone(),
                        rows_exported,
                        total_rows,
                        status: ExportStatus::Cancelled,
                        error_message: Some("Export cancelled".to_string()),
                    });
                    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error)
                        .await;
                    return Ok(());
                }

                let Some(active_batch_size) = next_export_batch_size(row_limit, rows_exported, batch_size) else {
                    break;
                };
                let result = fetch_table_export_batch(
                    state,
                    &pool_key,
                    request,
                    &db_type,
                    &sql_context,
                    &col_names,
                    query_col_names.as_ref(),
                    &column_types,
                    &primary_keys,
                    use_keyset,
                    &last_pk_values,
                    offset,
                    active_batch_size,
                    &mut cursor_session,
                    &mut table_read_attempted,
                    &mut table_read_completed,
                    duckdb_snapshot.as_ref(),
                    cancel_token.clone(),
                    cleanup_error,
                )
                .await
                .and_then(align_batch)?;
                let row_count = result.rows.len();
                if row_count == 0 {
                    break;
                }

                let mut insert_columns = col_names.clone();
                if let Some(device) = &tree_device {
                    let prefix = format!("{device}.");
                    for name in &mut insert_columns {
                        if let Some(relative) = name.strip_prefix(&prefix) {
                            *name = relative.to_owned();
                        }
                    }
                }
                let statements = build_export_insert_statements_excluding_with_dialect(
                    projection.project_insert_options(BuildExportInsertStatementsOptions {
                        database_type: Some(db_type),
                        identifier_quote: request.identifier_quote.clone(),
                        schema: export_insert_target_schema(request, db_type),
                        table_name: Some(request.table_name.clone()),
                        qualified_table_name: tree_device.clone(),
                        columns: insert_columns,
                        column_types: column_types.clone(),
                        column_extras: column_extras.clone(),
                        spatial_columns: result.spatial_columns.clone(),
                        spatial_values: result.spatial_values.clone(),
                        rows: result.rows.clone(),
                        batch_size: Some(request.insert_mode.batch_size(SQL_INSERT_BATCH_SIZE)),
                        preserve_original_language: false,
                    }),
                    &exclude_columns,
                    request.insert_dialect,
                )?;
                write_sql_export_statements(&mut file, statements, &mut wrote_statements)?;

                rows_exported += row_count as u64;
                if use_keyset {
                    if let Some(last_row) = result.rows.last() {
                        last_pk_values = pk_indices.iter().map(|&i| last_row[i].clone()).collect();
                    }
                } else {
                    offset += row_count as u64;
                }

                on_progress(TableExportProgress {
                    export_id: request.export_id.clone(),
                    table_name: request.table_name.clone(),
                    rows_exported,
                    total_rows,
                    status: ExportStatus::Running,
                    error_message: None,
                });

                if row_count < active_batch_size {
                    break;
                }
            }

            if wrote_statements {
                file.write_all(b"\n").map_err(|e| format!("Failed to write SQL: {e}"))?;
            }
        }
        other => {
            return Err(format!("Unsupported export format: {other}"));
        }
    }

    close_table_export_cursor_if_open(state, &pool_key, request, &mut cursor_session, cleanup_error).await;
    file.finish(&format!("{}.sql", request.table_name))?;

    // 8. Emit Done progress
    on_progress(TableExportProgress {
        export_id: request.export_id.clone(),
        table_name: request.table_name.clone(),
        rows_exported,
        total_rows,
        status: ExportStatus::Done,
        error_message: None,
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database_export::{
        build_export_insert_statements, clear_export_cancelled, is_export_cancelled, set_export_cancelled,
    };
    use crate::models::connection::ConnectionConfig;
    #[cfg(unix)]
    use crate::plugins::{
        InstalledPlugin, PluginDriverManifest, PluginDriverSession, PluginManifest, PluginRuntimeEnv,
    };
    use crate::xlsx_export::{build_xlsx_workbook, XlsxWorksheetData};
    use serde_json::json;
    use std::io::Read;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn highgo_agent_cursor_stays_disabled_until_the_experimental_switch_is_on() {
        assert!(!table_export_cursor_effective(DatabaseType::Highgo, TableExportCursorKind::Agent, false));
        assert!(table_export_cursor_effective(DatabaseType::Highgo, TableExportCursorKind::Agent, true));
    }

    #[test]
    fn streaming_switch_leaves_other_cursor_paths_untouched() {
        assert!(table_export_cursor_effective(DatabaseType::Postgres, TableExportCursorKind::Agent, false));
        assert!(table_export_cursor_effective(DatabaseType::Postgres, TableExportCursorKind::Agent, true));
        assert!(table_export_cursor_effective(DatabaseType::Highgo, TableExportCursorKind::ExternalDriver, true));
    }

    #[test]
    fn staged_table_sql_zip_uses_the_destination_name_for_its_parts() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("selected-name.zip");
        std::fs::write(&destination, b"previous export").unwrap();
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": "staged-sql-zip",
            "connectionId": "fixture",
            "database": "main",
            "tableName": "source",
            "filePath": destination,
            "format": "sql",
            "splitMaxMb": crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
        }))
        .unwrap();
        let target = crate::query_result_export::StagedExportTarget::new(&request.file_path).unwrap();
        let mut writer = create_table_export_sql_writer(&request, target.path()).unwrap();
        writer.write_sql_unit(b"INSERT INTO source VALUES (1);\n").unwrap();
        writer.finish("source.sql").unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"previous export");
        let mut archive = zip::ZipArchive::new(std::fs::File::open(target.path()).unwrap()).unwrap();
        let mut sql = String::new();
        archive.by_name("selected-name-part-1.sql").unwrap().read_to_string(&mut sql).unwrap();
        assert_eq!(sql, "INSERT INTO source VALUES (1);\n");
        drop(archive);
        target.discard().unwrap();
    }

    #[test]
    fn sql_export_primary_key_modes_keep_manual_keys_or_exclude_all_keys() {
        let primary_keys = vec!["id".to_string(), "stat_date".to_string()];
        let columns = vec!["id".to_string(), "stat_date".to_string()];
        let extras = vec![Some("auto_increment".to_string()), None];

        assert_eq!(
            sql_export_excluded_primary_keys(
                Some(DatabaseType::Mysql),
                DataGridPrimaryKeyMode::ExcludeGenerated,
                &primary_keys,
                &columns,
                &extras,
            ),
            vec!["id"]
        );
        assert_eq!(
            sql_export_excluded_primary_keys(
                Some(DatabaseType::Mysql),
                DataGridPrimaryKeyMode::ExcludeAll,
                &primary_keys,
                &columns,
                &extras,
            ),
            primary_keys
        );
        assert!(sql_export_excluded_primary_keys(
            Some(DatabaseType::Mysql),
            DataGridPrimaryKeyMode::Include,
            &primary_keys,
            &columns,
            &extras
        )
        .is_empty());
    }

    #[test]
    fn generated_key_export_matches_case_distinct_column_names_exactly() {
        assert!(sql_export_excluded_primary_keys(
            Some(DatabaseType::Postgres),
            DataGridPrimaryKeyMode::ExcludeGenerated,
            &["id".to_string()],
            &["ID".to_string(), "id".to_string()],
            &[Some("identity".to_string()), None],
        )
        .is_empty());
    }

    #[tokio::test]
    async fn postgres_native_sql_export_fetches_only_selected_columns_and_keeps_key_order() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            if sql.ends_with("ORDER BY 1 DESC") {
                Ok(Vec::new())
            } else if sql.contains("FROM \"public\".\"orders\"") {
                Ok(vec![vec!["0x01ff".into()], vec!["__PG_NULL__".into()]])
            } else {
                Ok(vec![vec!["1".into()]])
            }
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, dir.path().join("plugins"));
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/db?sslmode=disable"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        state
            .update_connection_pools(|pools| {
                pools.insert("pg".into(), PoolKind::Postgres(pool));
            })
            .await;

        let path = dir.path().join("orders.sql");
        let mut request: TableExportRequest = serde_json::from_value(json!({
            "exportId": "pg-projection", "connectionId": "pg", "database": "db", "schema": "public",
            "tableName": "orders", "format": "sql", "filePath": path, "whereInput": "id > 0",
            "selectedColumns": [{"sourceIndex": 1, "name": "raw"}]
        }))
        .unwrap();
        let columns = vec!["id".to_string(), "raw".to_string(), "notes".to_string()];
        let types = vec![Some("integer".into()), Some("bytea".into()), Some("text".into())];
        let db = DatabaseType::Postgres;
        let context = table_export_sql_context(db, request.schema.as_deref());
        let projection = SqlExportProjection::resolve(&columns, request.selected_columns.as_deref()).unwrap();
        for order in [None, Some("1 DESC".to_string())] {
            request.order_by = order;
            assert!(try_export_native_table_stream(
                &state,
                "pg",
                &request,
                &path,
                &db,
                &context,
                &columns,
                &columns,
                &types,
                &[],
                Some(&projection),
                &["id".to_string()],
                None,
                None,
                100,
                &|_| {},
                &TableExportCancellation::default(),
                None,
            )
            .await
            .unwrap());
            if request.order_by.is_none() {
                assert_eq!(
                    std::fs::read_to_string(&path).unwrap(),
                    "INSERT INTO \"public\".\"orders\" (\"raw\") VALUES\n(decode('01ff','hex')),\n(NULL);\n"
                );
            }
        }
        drop(state);
        let queries = server.await.unwrap();
        let reads = queries.iter().filter(|sql| sql.contains("FROM \"public\".\"orders\"")).collect::<Vec<_>>();
        assert_eq!(
            reads,
            [
                r#"SELECT "raw" FROM "public"."orders" WHERE (id > 0) ORDER BY "id" ASC"#,
                r#"SELECT "id", "raw", "notes" FROM "public"."orders" WHERE (id > 0) ORDER BY 1 DESC"#,
            ]
        );
    }

    #[test]
    fn sql_export_primary_key_exclusions_resolve_before_projection() {
        let columns = vec!["ID".into(), "id".into(), "name".into()];
        let projection = SqlExportProjection::resolve(
            &columns,
            Some(&[
                crate::types::SqlExportColumnSelection { source_index: 0, name: "ID".into(), name_occurrence: 0 },
                crate::types::SqlExportColumnSelection { source_index: 2, name: "name".into(), name_occurrence: 0 },
            ]),
        )
        .unwrap();
        let excluded = sql_export_excluded_primary_keys(
            Some(DatabaseType::Postgres),
            DataGridPrimaryKeyMode::ExcludeAll,
            &["id".into()],
            &columns,
            &[],
        );
        let statements = build_export_insert_statements_excluding_with_dialect(
            projection.project_insert_options(BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Postgres),
                identifier_quote: None,
                schema: Some("public".into()),
                table_name: Some("users".into()),
                qualified_table_name: None,
                columns: columns.clone(),
                column_types: vec![Some("integer".into()), Some("integer".into()), Some("text".into())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(91), json!(1), json!("Ada")]],
                batch_size: Some(100),
                preserve_original_language: false,
            }),
            &projection.project_excluded_columns(&columns, &excluded),
            SqlInsertDialect::Source,
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("users.sql");
        let mut writer = TableExportSqlWriter::Plain(std::io::BufWriter::new(std::fs::File::create(&output).unwrap()));
        write_sql_export_statements(&mut writer, statements, &mut false).unwrap();
        writer.finish("users.sql").unwrap();
        assert_eq!(
            std::fs::read_to_string(&output).unwrap(),
            "INSERT INTO \"public\".\"users\" (\"ID\", \"name\") VALUES (91, 'Ada');"
        );
    }

    #[test]
    fn sql_export_primary_key_exclusions_preserve_unique_case_fallback() {
        assert_eq!(
            sql_export_excluded_primary_keys(
                Some(DatabaseType::Mysql),
                DataGridPrimaryKeyMode::ExcludeAll,
                &["ID".into()],
                &["id".into(), "name".into()],
                &[],
            ),
            vec!["id"]
        );
        assert!(sql_export_excluded_primary_keys(
            Some(DatabaseType::Mysql),
            DataGridPrimaryKeyMode::ExcludeAll,
            &["Id".into()],
            &["id".into(), "ID".into()],
            &[],
        )
        .is_empty());
    }

    #[test]
    fn split_zip_sql_export_writes_batch_statements_separately() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("export.zip");
        let statement = format!("INSERT INTO t VALUES ('{}');", "x".repeat(700 * 1024));
        let mut writer = crate::export_split_zip::SplitZipExportWriter::create(
            &zip_path,
            crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
            "table",
            "sql",
        )
        .unwrap();
        let mut wrote_statements = false;

        write_sql_export_statements(&mut writer, vec![statement.clone(), statement.clone()], &mut wrote_statements)
            .unwrap();
        writer.finish("table.sql").unwrap();

        let mut archive = zip::ZipArchive::new(std::fs::File::open(zip_path).unwrap()).unwrap();
        let mut sql_parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if entry.name().ends_with(".sql") {
                let mut contents = String::new();
                entry.read_to_string(&mut contents).unwrap();
                sql_parts.push(contents);
            }
        }

        assert_eq!(sql_parts, vec![format!("{statement}\n"), statement]);
        assert!(sql_parts.iter().all(|part| part.len() <= 1024 * 1024));
    }

    #[test]
    fn tdengine_jdbc_table_export_qualifies_reads_counts_and_inserts_without_schema() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id":"conn", "name":"export", "db_type":"jdbc", "host":"localhost", "port":6041,
            "username":"", "password":"", "database":"", "jdbc_driver_class":"com.taosdata.jdbc.ws.WebSocketDriver"
        }))
        .unwrap();
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId":"export", "connectionId":"conn", "database":"metrics", "tableName":"meters",
            "filePath":"meters.sql", "format":"sql"
        }))
        .unwrap();
        let dialect = crate::data::table_read_dialect(&config);
        assert_eq!(dialect, DatabaseType::Tdengine);
        let context = table_export_sql_context(dialect, table_export_schema(dialect, &request));
        let columns = vec!["ts".to_string()];
        for sql in [
            table_cursor_sql(&request, &context, &columns, &[], &columns),
            table_page_sql(&request, &context, &columns, &[], &columns, false, &[], 100, 100),
            table_page_sql(&request, &context, &columns, &[], &columns, true, &[json!(1)], 0, 100),
            count_sql_with_where_and_identifier_quote("meters", context.schema.unwrap(), &dialect, None, None, None),
        ] {
            assert!(sql.contains("FROM `metrics`.`meters`"), "{sql}");
        }
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(dialect),
            identifier_quote: None,
            schema: export_insert_target_schema(&request, dialect),
            table_name: Some(request.table_name),
            qualified_table_name: None,
            columns,
            column_types: vec![Some("TIMESTAMP".into())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1)]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();
        assert!(statements[0].starts_with("INSERT INTO `metrics`.`meters`"), "{statements:?}");
    }

    #[test]
    fn table_export_request_defaults_to_source_dialect_and_batch_insert_mode() {
        let mut payload = json!({
            "exportId": "export-1",
            "connectionId": "conn-1",
            "database": "db",
            "schema": null,
            "tableName": "users",
            "filePath": "users.sql",
            "format": "sql"
        });
        let request: TableExportRequest =
            serde_json::from_value(payload.clone()).expect("deserialize table export request");

        assert_eq!(request.insert_mode, SqlInsertMode::Batch);
        assert_eq!(request.insert_dialect, SqlInsertDialect::Source);

        payload["insertDialect"] = json!("standard");
        let request: TableExportRequest =
            serde_json::from_value(payload).expect("deserialize Standard SQL table export request");
        assert_eq!(request.insert_dialect, SqlInsertDialect::Standard);
        assert_eq!(serde_json::to_value(request).unwrap()["insertDialect"], json!("standard"));
    }

    #[test]
    fn sql_insert_export_rejects_opaque_aggregate_states_only() {
        let types = vec![Some("int".to_string()), Some("agg_state<group_concat(text)>".to_string())];
        assert!(ensure_sql_insert_export_types_supported("sql", &types)
            .unwrap_err()
            .contains("does not support Doris aggregate-state"));
        assert!(ensure_sql_insert_export_types_supported("csv", &types).is_ok());
        assert!(ensure_sql_insert_export_types_supported("sql", &[Some("varbinary(32)".to_string())]).is_ok());
    }

    #[cfg(unix)]
    struct ExternalDriverExportFixture {
        state: AppState,
        request: TableExportRequest,
        calls: std::path::PathBuf,
        output: std::path::PathBuf,
        dir: std::path::PathBuf,
    }

    #[cfg(unix)]
    async fn external_driver_export_fixture(
        rpc_body: &str,
        batch_size: usize,
        row_limit: Option<usize>,
        skip_count: bool,
    ) -> ExternalDriverExportFixture {
        let dir = std::env::temp_dir().join(format!("dbx-jdbc-table-export-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let executable = dir.join("plugin.sh");
        let calls = dir.join("calls.log");
        let script = format!(
            "#!/bin/sh\nCALLS='{}'\nwhile IFS= read -r line; do\n  id=$(printf '%s' \"$line\" | sed -E 's/.*\"id\":([0-9]+).*/\\1/')\n{}\ndone\n",
            calls.display(),
            rpc_body
        );
        std::fs::write(&executable, script).unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();

        let plugin = InstalledPlugin::new(
            PluginManifest {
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
                contributions: Vec::new(),
                ..PluginManifest::default()
            },
            dir.clone(),
            env!("CARGO_PKG_VERSION"),
        );
        let session = Arc::new(
            PluginDriverSession::start_for_test(plugin, "jdbc".to_string(), PluginRuntimeEnv::default())
                .await
                .expect("test JDBC plugin should start"),
        );
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "conn-1",
            "name": "JDBC",
            "db_type": "jdbc",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": "PUBLIC",
            "query_timeout_secs": 30
        }))
        .unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        state.configs.write().await.insert(config.id.clone(), config.clone());
        let export_id = format!("export-{}", uuid::Uuid::new_v4());
        let pool_key =
            format!("{}:session:{}", config.id, table_export_client_session_id(&export_id).replace(':', "_"));
        state
            .update_connection_pools(|connections| {
                connections.insert(
                    pool_key,
                    PoolKind::ExternalDriver { driver_id: "jdbc".to_string(), config: Arc::new(config), session },
                );
            })
            .await;

        let output = dir.join("export.csv");
        let request = TableExportRequest {
            export_id,
            connection_id: "conn-1".to_string(),
            database: "PUBLIC".to_string(),
            schema: Some("PUBLIC".to_string()),
            identifier_quote: None,
            table_name: "EXPORT_SAMPLE".to_string(),
            file_path: output.to_string_lossy().into_owned(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: Some(vec!["id".to_string(), "name".to_string()]),
            selected_columns: None,
            column_types: Some(vec![Some("INTEGER".to_string()), Some("VARCHAR".to_string())]),
            column_extras: None,
            primary_keys: Some(vec!["id".to_string()]),
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count,
            batch_size: Some(batch_size),
            streaming_cursor: false,
            row_limit,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };

        ExternalDriverExportFixture { state, request, calls, output, dir }
    }

    #[cfg(unix)]
    async fn run_external_driver_export(
        fixture: &ExternalDriverExportFixture,
    ) -> Result<Vec<TableExportProgress>, String> {
        let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = progress.clone();
        let result = export_table_data_core(&fixture.state, &fixture.request, move |event| {
            captured.lock().unwrap().push(event);
        })
        .await;
        let events = progress.lock().unwrap().clone();
        result.map(|_| events)
    }

    #[cfg(unix)]
    async fn wait_for_external_driver_call(calls: &std::path::Path, expected: &str) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if std::fs::read_to_string(calls).unwrap_or_default().lines().any(|line| line == expected) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for plugin call: {expected}"));
    }

    #[cfg(unix)]
    fn cleanup_external_driver_export_fixture(fixture: ExternalDriverExportFixture) {
        let _ = std::fs::remove_dir_all(fixture.dir);
    }

    async fn read_table_export_http_request(socket: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;

        let mut request = Vec::new();
        loop {
            let mut chunk = [0_u8; 2048];
            let bytes_read = socket.read(&mut chunk).await.unwrap();
            assert!(bytes_read > 0, "request ended before headers were complete");
            request.extend_from_slice(&chunk[..bytes_read]);
            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                return String::from_utf8(request).unwrap();
            }
        }
    }

    async fn write_table_export_http_json(socket: &mut tokio::net::TcpStream, status: &str, body: &str) {
        use tokio::io::AsyncWriteExt;

        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(response.as_bytes()).await.unwrap();
    }

    fn table_export_query_param(target: &str, name: &str) -> Option<String> {
        target.split_once('?')?.1.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            (key == name).then(|| percent_encoding::percent_decode_str(value).decode_utf8_lossy().into_owned())
        })
    }

    async fn spawn_influxdb_table_export_server() -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut queries = Vec::new();
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_table_export_http_request(&mut socket).await;
                let target = request.lines().next().unwrap().split_whitespace().nth(1).unwrap();
                let query = table_export_query_param(target, "q").expect("InfluxDB request must include q");
                if query != "SHOW DATABASES" {
                    assert_eq!(table_export_query_param(target, "db").as_deref(), Some("dbx_issue_8022"));
                }
                let final_page = query.ends_with("ORDER BY \"time\" LIMIT 1 OFFSET 2");
                let body = match query.as_str() {
                    "SHOW DATABASES" => {
                        r#"{"results":[{"statement_id":0,"series":[{"name":"databases","columns":["name"],"values":[["dbx_issue_8022"]]}]}]}"#
                    }
                    "SHOW TAG KEYS FROM \"weather\"" => {
                        r#"{"results":[{"statement_id":0,"series":[{"name":"weather","columns":["tagKey"],"values":[["location"]]}]}]}"#
                    }
                    "SHOW FIELD KEYS FROM \"weather\"" => {
                        r#"{"results":[{"statement_id":0,"series":[{"name":"weather","columns":["fieldKey","fieldType"],"values":[["temperature","float"]]}]}]}"#
                    }
                    value if value.ends_with("ORDER BY \"time\" LIMIT 1 OFFSET 0") => {
                        r#"{"results":[{"statement_id":0,"series":[{"name":"weather","columns":["time","location","temperature"],"values":[["2023-09-03T12:00:00Z","us-midwest",82]]}]}]}"#
                    }
                    value if value.ends_with("ORDER BY \"time\" LIMIT 1 OFFSET 1") => {
                        r#"{"results":[{"statement_id":0,"series":[{"name":"weather","columns":["time","location","temperature"],"values":[["2023-09-03T12:01:00Z","us-midwest",83]]}]}]}"#
                    }
                    value if value.ends_with("ORDER BY \"time\" LIMIT 1 OFFSET 2") => {
                        r#"{"results":[{"statement_id":0}]}"#
                    }
                    unexpected => panic!("unexpected InfluxDB export query: {unexpected}"),
                };
                queries.push(query);
                write_table_export_http_json(&mut socket, "200 OK", body).await;
                if final_page {
                    break;
                }
            }
            queries
        });
        (format!("http://{address}"), server)
    }

    #[tokio::test]
    async fn influxdb_table_export_exports_paginated_rows() {
        let (base_url, server) = spawn_influxdb_table_export_server().await;
        let port = base_url.rsplit_once(':').unwrap().1.parse::<u16>().unwrap();
        let dir = std::env::temp_dir().join(format!("dbx-influxdb-table-export-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "conn-influxdb-export",
            "name": "InfluxDB export",
            "db_type": "influxdb",
            "host": "127.0.0.1",
            "port": port,
            "username": "",
            "password": "",
            "database": "dbx_issue_8022",
            "query_timeout_secs": 30
        }))
        .unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        state.configs.write().await.insert(config.id.clone(), config);
        let export_id = format!("export-{}", uuid::Uuid::new_v4());
        let output = dir.join("weather.csv");
        let request = TableExportRequest {
            export_id,
            connection_id: "conn-influxdb-export".to_string(),
            database: "dbx_issue_8022".to_string(),
            schema: None,
            identifier_quote: None,
            table_name: "weather".to_string(),
            file_path: output.to_string_lossy().into_owned(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(1),
            row_limit: None,
            date_time_format: None,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };

        export_table_data_core(&state, &request, |_| {}).await.unwrap();
        let queries = tokio::time::timeout(std::time::Duration::from_secs(5), server)
            .await
            .expect("InfluxDB export server did not receive the final page")
            .unwrap();
        let csv = std::fs::read_to_string(&output).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);

        let first_page = queries.iter().find(|query| query.contains("LIMIT 1 OFFSET 0")).unwrap();
        assert!(first_page.contains("ORDER BY \"time\""));
        assert!(!first_page.contains("ORDER BY \"time\", \"location\""));
        assert!(csv.contains("location"));
        assert!(csv.contains("temperature"));
        assert!(csv.contains("us-midwest"));
        assert!(csv.contains("82"));
        assert!(csv.contains("83"));
    }

    /// Read and decompress a single entry from an in-memory XLSX (ZIP) buffer.
    fn read_zip_entry(bytes: &[u8], path: &str) -> String {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.to_vec())).expect("open xlsx as zip archive");
        let mut entry = archive.by_name(path).unwrap_or_else(|_| panic!("missing zip entry: {path}"));
        let mut content = String::new();
        entry.read_to_string(&mut content).expect("read zip entry");
        content
    }

    // -----------------------------------------------------------------------
    // Helper: check that two CSV strings are equivalent by splitting lines
    // -----------------------------------------------------------------------
    fn csv_lines_equal(actual: &str, expected: &str) -> bool {
        let actual_lines: Vec<&str> = actual.lines().collect();
        let expected_lines: Vec<&str> = expected.lines().collect();
        actual_lines == expected_lines
    }

    // -----------------------------------------------------------------------
    // format_csv_rows
    // -----------------------------------------------------------------------

    #[test]
    fn formats_csv_rows_with_multiple_columns() {
        let rows = vec![vec![json!(1), json!("Alice")], vec![json!(2), json!("Bob \"Builder\"")]];
        let out = format_csv_rows(&rows);
        assert!(csv_lines_equal(&out, "\"1\",\"Alice\"\n\"2\",\"Bob \"\"Builder\"\"\""));
    }

    #[test]
    fn formats_csv_rows_with_null_values() {
        let rows = vec![vec![json!(1), Value::Null, json!("active")], vec![json!(2), json!("some notes"), Value::Null]];
        let out = format_csv_rows(&rows);
        assert!(csv_lines_equal(&out, "\"1\",\"\",\"active\"\n\"2\",\"some notes\",\"\""));
    }

    #[test]
    fn formats_csv_rows_with_boolean_and_number_values() {
        let rows = vec![vec![json!(true), json!(2.75)], vec![json!(false), json!(-42)]];
        let out = format_csv_rows(&rows);
        assert!(csv_lines_equal(&out, "\"true\",\"2.75\"\n\"false\",\"-42\""));
    }

    #[test]
    fn formats_csv_rows_returns_empty_string_for_empty_rows() {
        let rows: Vec<Vec<Value>> = vec![];
        let out = format_csv_rows(&rows);
        assert_eq!(out, "");
    }

    #[test]
    fn formats_csv_rows_single_row() {
        let rows = vec![vec![json!("just"), json!("one")]];
        let out = format_csv_rows(&rows);
        assert_eq!(out, "\"just\",\"one\"");
    }

    #[test]
    fn reusable_text_row_buffer_preserves_table_null_semantics() {
        let row = vec![Value::Null, json!(""), json!("line\n\"two\"")];
        let mut output = Vec::new();
        let mut buffer = String::new();

        write_table_text_row(&mut output, true, &row, &mut buffer, CsvQuoteMode::All, None).expect("write csv row");
        assert_eq!(String::from_utf8(output).expect("utf8 csv"), "\n\"\",\"\",\"line\n\"\"two\"\"\"");
    }

    // -----------------------------------------------------------------------
    // format_tsv (Navicat-style TXT export)
    // -----------------------------------------------------------------------

    #[test]
    fn formats_tsv_with_header_and_tab_separated_values() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let rows = vec![vec![json!(1), json!("Alice")], vec![json!(2), json!("Bob")]];
        assert_eq!(format_tsv(&columns, &rows), "id\tname\n1\tAlice\n2\tBob");
    }

    #[test]
    fn formats_tsv_renders_null_as_empty() {
        let columns = vec!["id".to_string(), "note".to_string()];
        let rows = vec![vec![json!(1), Value::Null]];
        assert_eq!(format_tsv(&columns, &rows), "id\tnote\n1\t");
    }

    #[test]
    fn formats_tsv_quotes_fields_containing_tab_or_newline() {
        let columns = vec!["a".to_string(), "b".to_string()];
        let rows = vec![vec![json!("x\ty"), json!("line1\nline2")]];
        assert_eq!(format_tsv(&columns, &rows), "a\tb\n\"x\ty\"\t\"line1\nline2\"");
    }

    #[test]
    fn formats_tsv_escapes_embedded_quotes() {
        let columns = vec!["name".to_string()];
        let rows = vec![vec![json!(r#"Bob "Builder""#)]];
        assert_eq!(format_tsv(&columns, &rows), "name\n\"Bob \"\"Builder\"\"\"");
    }

    #[test]
    fn formats_tsv_rows_returns_empty_for_empty_rows() {
        let rows: Vec<Vec<Value>> = vec![];
        assert_eq!(format_tsv_rows(&rows), "");
    }

    #[test]
    fn highgo_table_export_avoids_unbounded_agent_cursor() {
        assert!(!table_export_cursor_allowed(DatabaseType::Highgo, TableExportCursorKind::Agent));
        assert!(table_export_cursor_allowed(DatabaseType::Highgo, TableExportCursorKind::ExternalDriver));
        assert!(table_export_cursor_allowed(DatabaseType::Oracle, TableExportCursorKind::Agent));
    }

    #[test]
    fn cursor_failure_before_any_page_falls_back_only_when_unsupported() {
        assert_eq!(
            table_export_cursor_failure_action("Unknown method: startTableRead", false),
            TableExportCursorFailure::FallbackToPagination
        );
        assert_eq!(
            table_export_cursor_failure_action("Method not found", false),
            TableExportCursorFailure::FallbackToPagination
        );
        assert_eq!(
            table_export_cursor_failure_action("connection reset by peer", false),
            TableExportCursorFailure::Abort
        );
    }

    #[test]
    fn cursor_failure_after_a_written_page_aborts_instead_of_splicing_pagination() {
        // Even an unsupported-cursor error must not fall back once rows have been
        // written: paginated reads spliced into the same file can duplicate or
        // drop rows.
        assert_eq!(
            table_export_cursor_failure_action("Unknown method: startTableRead", true),
            TableExportCursorFailure::Abort
        );
        assert_eq!(
            table_export_cursor_failure_action("fetch timeout after 30s", true),
            TableExportCursorFailure::Abort
        );
        assert_eq!(table_export_cursor_failure_action("cursor session expired", true), TableExportCursorFailure::Abort);
    }

    #[test]
    fn export_batch_size_respects_row_limit_remaining_rows() {
        assert_eq!(next_export_batch_size(None, 12_000, 10_000), Some(10_000));
        assert_eq!(next_export_batch_size(Some(15_000), 0, 10_000), Some(10_000));
        assert_eq!(next_export_batch_size(Some(15_000), 10_000, 10_000), Some(5_000));
        assert_eq!(next_export_batch_size(Some(15_000), 15_000, 10_000), None);
    }

    #[test]
    fn iotdb_table_export_omits_implicit_time_from_all_query_paths() {
        let request = TableExportRequest {
            export_id: "export-iotdb".to_string(),
            connection_id: "conn-1".to_string(),
            database: "root.test".to_string(),
            schema: Some("root.test".to_string()),
            identifier_quote: None,
            table_name: "device2".to_string(),
            file_path: "device2.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: Some("WHERE temperature > 1".to_string()),
            order_by: Some("Time DESC".to_string()),
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(50),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Iotdb, request.schema.as_deref());
        let columns = vec!["Time".to_string(), "root.test.device2.temperature".to_string()];
        let query_columns = table_export_query_columns(&request, &context, &columns).unwrap();
        assert_eq!(query_columns.as_ref(), &["temperature".to_string()]);
        let table_mode = TableExportSqlContext { iotdb_tree: false, ..context };
        assert_eq!(table_export_query_columns(&request, &table_mode, &columns).unwrap().as_ref(), columns);

        assert_eq!(
            table_cursor_sql(&request, &context, query_columns.as_ref(), &[], &[]),
            "SELECT temperature FROM root.test.device2 WHERE (temperature > 1) ORDER BY Time DESC"
        );
        assert_eq!(
            table_page_sql(&request, &context, query_columns.as_ref(), &[], &[], false, &[], 100, 50),
            "SELECT temperature FROM root.test.device2 WHERE (temperature > 1) ORDER BY Time DESC LIMIT 50 OFFSET 100"
        );

        let csv = format_csv(&columns, &[vec![json!(1_700_000_000_000_i64), json!(21.5)]]);
        assert!(csv.starts_with("\"Time\",\"root.test.device2.temperature\"\n"));
        assert!(csv.contains("\"1700000000000\",\"21.5\""));

        let workbook = build_xlsx_workbook(&XlsxWorksheetData {
            sheet_name: Some("device2".to_string()),
            columns,
            column_types: vec!["INT64".to_string(), "DOUBLE".to_string()],
            column_comments: vec![],
            rows: vec![vec![json!(1_700_000_000_000_i64), json!(21.5)]],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        })
        .unwrap();
        let sheet = read_zip_entry(&workbook, "xl/worksheets/sheet1.xml");
        assert!(sheet.contains("Time"));
        assert!(sheet.contains("root.test.device2.temperature"));
    }

    #[test]
    fn iotdb_measurement_only_export_matches_requested_headers() {
        let labels = vec!["Time".to_owned(), "root.db.d.temperature".to_owned(), "root.db.d.active".to_owned()];
        let columns = vec!["active".to_owned(), "temperature".to_owned()];
        let mut rows = vec![vec![json!("1747308643123456789"), json!(21.5), json!(true)]];
        iotdb_export::align_rows("root.db.d", &columns, &labels, &mut rows, false).unwrap();
        assert_eq!(format_tsv(&columns, &rows), "active\ttemperature\ntrue\t21.5");
        assert_eq!(rows[0], [json!(true), json!(21.5)]);
    }

    #[test]
    fn iotdb_table_export_matches_time_case_insensitively() {
        let request = TableExportRequest {
            export_id: "export-iotdb-case".to_string(),
            connection_id: "conn-1".to_string(),
            database: "root.test".to_string(),
            schema: Some("root.test".to_string()),
            identifier_quote: None,
            table_name: "device2".to_string(),
            file_path: "device2.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(50),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Iotdb, request.schema.as_deref());
        let columns = vec!["tImE".to_string(), "temperature".to_string()];
        let query_columns = table_export_query_columns(&request, &context, &columns).unwrap();

        assert_eq!(
            table_cursor_sql(&request, &context, query_columns.as_ref(), &[], &[]),
            "SELECT temperature FROM root.test.device2"
        );
    }

    #[test]
    fn iotdb_table_export_rejects_only_implicit_time() {
        let request = TableExportRequest {
            export_id: "export-iotdb-time".to_string(),
            connection_id: "conn-1".to_string(),
            database: "root.test".to_string(),
            schema: Some("root.test".to_string()),
            identifier_quote: None,
            table_name: "device2".to_string(),
            file_path: "device2.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(50),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Iotdb, request.schema.as_deref());
        let error = table_export_query_columns(&request, &context, &["TIME".to_string()]).unwrap_err();
        assert_eq!(error, "IoTDB table export requires at least one non-Time column");
    }

    #[test]
    fn iotdb_table_export_does_not_guess_other_device_paths() {
        let request = TableExportRequest {
            export_id: "export-iotdb-other-device".to_string(),
            connection_id: "conn-1".to_string(),
            database: "root.test".to_string(),
            schema: Some("root.test".to_string()),
            identifier_quote: None,
            table_name: "device2".to_string(),
            file_path: "device2.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(50),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Iotdb, request.schema.as_deref());
        let columns = vec![
            "Time".to_string(),
            "root.test.device2.temperature".to_string(),
            "root.other.device.temperature".to_string(),
        ];

        assert_eq!(
            table_export_query_columns(&request, &context, &columns).unwrap().as_ref(),
            &["temperature".to_string(), "root.other.device.temperature".to_string()]
        );
    }

    #[test]
    fn non_iotdb_table_export_preserves_columns_named_time() {
        let request = TableExportRequest {
            export_id: "export-time-column".to_string(),
            connection_id: "conn-1".to_string(),
            database: "app".to_string(),
            schema: None,
            identifier_quote: None,
            table_name: "samples".to_string(),
            file_path: "samples.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(25),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let columns = vec!["Time".to_string(), "value".to_string()];

        for (database_type, cursor_sql, page_sql) in [
            (
                DatabaseType::Mysql,
                "SELECT `Time`, `value` FROM `samples`",
                "SELECT `Time`, `value` FROM `samples` LIMIT 25 OFFSET 10",
            ),
            (
                DatabaseType::Postgres,
                "SELECT \"Time\", \"value\" FROM \"samples\"",
                "SELECT \"Time\", \"value\" FROM \"samples\" LIMIT 25 OFFSET 10",
            ),
        ] {
            let context = table_export_sql_context(database_type, None);
            let query_columns = table_export_query_columns(&request, &context, &columns).unwrap();
            assert!(matches!(query_columns, Cow::Borrowed(_)));
            assert_eq!(table_cursor_sql(&request, &context, query_columns.as_ref(), &[], &[]), cursor_sql);
            assert_eq!(
                table_page_sql(&request, &context, query_columns.as_ref(), &[], &[], false, &[], 10, 25),
                page_sql
            );
        }
    }

    #[test]
    fn oracle_table_cursor_sql_builds_single_ordered_select() {
        let request = TableExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "conn-1".to_string(),
            database: "ORCL".to_string(),
            schema: Some("APP".to_string()),
            identifier_quote: None,
            table_name: "events".to_string(),
            file_path: "events.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: Some("WHERE status = 'active'".to_string()),
            order_by: None,
            skip_count: false,
            streaming_cursor: false,
            batch_size: Some(500),
            row_limit: Some(1000),
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Oracle, request.schema.as_deref());

        let sql = table_cursor_sql(
            &request,
            &context,
            &[String::from("id"), String::from("status")],
            &[],
            &[String::from("id")],
        );

        assert_eq!(
            sql,
            "SELECT \"id\", \"status\" FROM \"APP\".\"events\" WHERE (status = 'active') ORDER BY \"id\" ASC"
        );
        assert!(!sql.contains("OFFSET"));
        assert!(!sql.contains("FETCH NEXT"));
        assert!(!sql.contains("ROWNUM"));
    }

    #[test]
    fn gbase8s_table_export_uses_owner_free_informix_queries() {
        let request = TableExportRequest {
            export_id: "export-gbase8s".to_string(),
            connection_id: "conn-1".to_string(),
            database: "appdb".to_string(),
            schema: Some("gbasedbt".to_string()),
            identifier_quote: Some(String::new()),
            table_name: "orders".to_string(),
            file_path: "orders.txt".to_string(),
            format: "txt".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: false,
            streaming_cursor: false,
            batch_size: Some(50),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let columns = vec!["id".to_string(), "payload".to_string()];
        let primary_keys = vec!["id".to_string()];
        let context = table_export_sql_context(DatabaseType::Gbase8s, request.schema.as_deref());

        assert_eq!(context.database_type, DatabaseType::Informix);
        assert_eq!(context.schema, None);
        assert_eq!(
            table_cursor_sql(&request, &context, &columns, &[], &primary_keys),
            "SELECT id, payload FROM orders ORDER BY id ASC"
        );
        assert_eq!(
            table_page_sql(&request, &context, &columns, &[], &primary_keys, false, &[], 100, 50),
            "SELECT SKIP 100 FIRST 50 id, payload FROM orders ORDER BY id"
        );
        assert_eq!(
            table_page_sql(&request, &context, &columns, &[], &primary_keys, true, &[json!(10)], 0, 50),
            "SELECT FIRST 50 id, payload FROM orders WHERE id > 10 ORDER BY id ASC"
        );
        assert_eq!(
            count_sql_with_where_and_identifier_quote(
                &request.table_name,
                context.schema.unwrap_or(""),
                &context.database_type,
                None,
                None,
                request.identifier_quote.as_deref(),
            ),
            "SELECT COUNT(*) FROM orders"
        );

        let regular_gbase = table_export_sql_context(DatabaseType::Gbase, request.schema.as_deref());
        assert_eq!(regular_gbase.database_type, DatabaseType::Gbase);
        assert_eq!(regular_gbase.schema, Some("gbasedbt"));
        assert_eq!(
            table_page_sql(&request, &regular_gbase, &columns, &[], &primary_keys, false, &[], 100, 50),
            "SELECT \"id\", \"payload\" FROM \"gbasedbt\".\"orders\" ORDER BY \"id\" LIMIT 50 OFFSET 100"
        );

        let informix = table_export_sql_context(DatabaseType::Informix, request.schema.as_deref());
        assert_eq!(informix.database_type, DatabaseType::Informix);
        assert_eq!(informix.schema, Some("gbasedbt"));
        assert_eq!(
            table_page_sql(&request, &informix, &columns, &[], &primary_keys, false, &[], 0, 50),
            "SELECT FIRST 50 id, payload FROM gbasedbt.orders ORDER BY id"
        );
    }

    #[test]
    fn opengauss_table_export_prefers_the_selected_database_quote() {
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": "export-1", "connectionId": "conn-1", "database": "other",
            "schema": "My Schema", "tableName": "Order.Items", "identifierQuote": "\"",
            "filePath": "orders.sql", "format": "sql"
        }))
        .unwrap();
        let context = table_export_sql_context(DatabaseType::OpenGauss, request.schema.as_deref());
        let cols = vec!["a`b".to_string()];
        let select = |pool_quote| {
            let resolved = table_export_request_for_pool(&request, pool_quote, &cols).unwrap();
            table_cursor_sql(&resolved, &context, &cols, &[], &[])
        };
        assert_eq!(select(Some("`".into())), "SELECT `a``b` FROM `My Schema`.`Order.Items`");
        assert_eq!(select(None), r#"SELECT "a`b" FROM "My Schema"."Order.Items""#);
        let mut raw = table_export_request_for_pool(&request, Some("`".into()), &cols).unwrap().into_owned();
        raw.table_name = "`t`".into();
        assert_eq!(
            table_cursor_sql(&raw, &context, &["\"id\"".into()], &[], &["`x`".into()]),
            r#"SELECT `"id"` FROM `My Schema`.```t``` ORDER BY ```x``` ASC"#
        );
    }

    #[test]
    fn opengauss_table_export_rejects_conflicting_clause_quotes_across_modes() {
        let cols = vec!["id".to_string(), "Status".to_string(), "status".to_string()];
        let base = |quote: Option<&str>, where_input: Option<&str>, order_by: Option<&str>| -> TableExportRequest {
            serde_json::from_value(json!({
                "exportId": "export-mode", "connectionId": "conn-1", "database": "b_db",
                "schema": "public", "tableName": "orders", "identifierQuote": quote,
                "whereInput": where_input, "orderBy": order_by,
                "filePath": "orders.csv", "format": "csv"
            }))
            .unwrap()
        };

        // Switching A -> B (or omitted default -> B) with double-quoted column filter/sort must fail closed
        // instead of silently treating `"Status"` as a B-mode string literal and exporting zero rows.
        for quote in [Some("\""), None] {
            for stale_where in [r#""Status" = 'active'"#, r#"'active' = "Status""#, r#"10 < "id""#] {
                let err = table_export_request_for_pool(&base(quote, Some(stale_where), None), Some("`".into()), &cols)
                    .unwrap_err();
                assert!(err.contains("filter"), "{stale_where}: {err}");
            }
            let err =
                table_export_request_for_pool(&base(quote, None, Some(r#""Status" DESC"#)), Some("`".into()), &cols)
                    .unwrap_err();
            assert!(err.contains("sort"), "{err}");

            // Valid manual B-mode filters using double-quoted string literals must NOT be falsely rejected,
            // even when the desktop omits identifierQuote (PG openGauss profile) or sends the default DB's `"`.
            for manual_where in [
                r#"status = "active""#,
                r#"status != "active""#,
                r#"status = "status""#,
                r#"status IN ("active", "pending")"#,
            ] {
                let req = base(quote, Some(manual_where), None);
                let resolved = table_export_request_for_pool(&req, Some("`".into()), &cols).unwrap();
                assert_eq!(resolved.identifier_quote.as_deref(), Some("`"));
                assert_eq!(resolved.where_input.as_deref(), Some(manual_where));
            }
        }

        // Switching B -> A with backtick-quoted filter/sort also fails closed.
        let err = table_export_request_for_pool(
            &base(Some("`"), Some("`Status` = 'active'"), None),
            Some("\"".into()),
            &cols,
        )
        .unwrap_err();
        assert!(err.contains("filter"), "{err}");
        let err = table_export_request_for_pool(&base(Some("`"), None, Some("`Status` ASC")), Some("\"".into()), &cols)
            .unwrap_err();
        assert!(err.contains("sort"), "{err}");

        // Clauses without conflicting quotes (unquoted identifiers, literals containing `"`,
        // or target-quoted identifiers) succeed across modes.
        let safe = base(Some("\""), Some(r#"`a"b` = 'a"b' -- "Status""#), Some("id DESC"));
        let resolved = table_export_request_for_pool(&safe, Some("`".into()), &cols).unwrap();
        assert_eq!(resolved.identifier_quote.as_deref(), Some("`"));
        assert_eq!(resolved.where_input.as_deref(), Some(r#"`a"b` = 'a"b' -- "Status""#));

        // Matching B-mode request preserves manual B-mode double-quoted string literals untouched.
        let manual_b = base(Some("`"), Some(r#"`Status` = "active""#), Some("`Status` ASC"));
        let resolved = table_export_request_for_pool(&manual_b, Some("`".into()), &cols).unwrap();
        assert_eq!(resolved.identifier_quote.as_deref(), Some("`"));
        assert_eq!(resolved.where_input.as_deref(), Some(r#"`Status` = "active""#));
    }

    #[tokio::test]
    async fn opengauss_b_table_export_aborts_before_query_or_file_when_filter_quote_conflicts() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            if sql.contains("datcompatibility") {
                Ok(vec![vec!["B".into()]])
            } else if sql.trim().eq_ignore_ascii_case("SELECT 1") {
                Ok(vec![vec!["1".into()]])
            } else {
                Err(("42601", "data query should not run when filter quotes conflict"))
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-table-export-mode-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "og-export",
            "name": "openGauss B export",
            "db_type": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let export_id = "export-conflict-test";
        let session_id = table_export_client_session_id(export_id);
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.session_pool_key_for_test("og-export", Some("b_db"), &session_id).await;
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key, PoolKind::Postgres(pool));
            })
            .await;

        let output_path = dir.join("orders.csv");
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": export_id,
            "connectionId": "og-export",
            "database": "b_db",
            "schema": "public",
            "tableName": "orders",
            "identifierQuote": "\"",
            "columns": ["id", "Status"],
            "whereInput": "\"Status\" = 'active'",
            "filePath": output_path.to_string_lossy(),
            "format": "csv"
        }))
        .unwrap();

        let err = export_table_data_core(&state, &request, |_| {}).await.unwrap_err();
        assert!(err.contains("filter"), "{err}");
        assert!(!output_path.exists(), "conflicting filter must fail before creating export file");

        drop(state);
        let queries = server.await.unwrap();
        assert!(queries.iter().any(|sql| sql.contains("datcompatibility")), "{queries:?}");
        assert!(
            !queries.iter().any(|sql| sql.contains("orders")),
            "unexpected query after quote mismatch: {queries:?}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn opengauss_b_table_export_validates_omitted_filter_columns_before_query_or_file() {
        let dir = std::env::temp_dir().join(format!("dbx-table-export-omitted-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let output_path = dir.join("orders_subset.csv");

        for (idx, stale_where) in
            [r#""Status" <> 'inactive'"#, r#"('inactive') <> "Status""#, r#"'inactive' /* note */ <> "Status""#]
                .into_iter()
                .enumerate()
        {
            let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
                if sql.contains("datcompatibility") {
                    Ok(vec![vec!["B".into()]])
                } else if sql.contains("pg_attribute") || sql.contains("information_schema.columns") {
                    Ok(vec![vec!["id".into(), "integer".into()], vec!["Status".into(), "text".into()]])
                } else if sql.trim().eq_ignore_ascii_case("SELECT 1") {
                    Ok(vec![vec!["1".into()]])
                } else {
                    Err(("42601", "data query should not run when omitted filter column conflicts"))
                }
            })
            .await;

            let conn_id = format!("og-export-omitted-{idx}");
            let export_id = format!("export-omitted-col-conflict-{idx}");
            let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
                "id": conn_id,
                "name": "openGauss B export omitted",
                "db_type": "opengauss",
                "host": "127.0.0.1",
                "port": port,
                "username": "postgres",
                "password": "",
                "database": "b_db"
            }))
            .unwrap();
            let pool = crate::db::postgres::connect(
                &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
            let session_id = table_export_client_session_id(&export_id);
            state.configs.write().await.insert(config.id.clone(), config);
            let pool_key = state.session_pool_key_for_test(&conn_id, Some("b_db"), &session_id).await;
            state
                .update_connection_pools(|pools| {
                    pools.insert(pool_key, PoolKind::Postgres(pool));
                })
                .await;

            let request: TableExportRequest = serde_json::from_value(json!({
                "exportId": export_id,
                "connectionId": conn_id,
                "database": "b_db",
                "schema": "public",
                "tableName": "orders",
                "identifierQuote": "\"",
                "columns": ["id"],
                "whereInput": stale_where,
                "filePath": output_path.to_string_lossy(),
                "format": "csv"
            }))
            .unwrap();

            let err = export_table_data_core(&state, &request, |_| {}).await.unwrap_err();
            assert!(err.contains("filter"), "{stale_where}: {err}");
            assert!(!output_path.exists(), "conflicting omitted column filter must fail before creating file");

            let queries = server.await.unwrap();
            assert!(
                queries.iter().any(|sql| sql.contains("pg_attribute") || sql.contains("information_schema.columns")),
                "expected full table column lookup for {stale_where}: {queries:?}"
            );
            assert!(
                !queries
                    .iter()
                    .any(|sql| sql.contains("FROM `public`.`orders`") || sql.contains("FROM \"public\".\"orders\"")),
                "data query must not run after omitted filter column conflict for {stale_where}: {queries:?}"
            );
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn opengauss_b_table_export_allows_in_list_literals_matching_omitted_column_names() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            if sql.contains("datcompatibility") {
                Ok(vec![vec!["B".into()]])
            } else if sql.contains("pg_attribute") || sql.contains("information_schema.columns") {
                Ok(vec![
                    vec!["id".into(), "integer".into()],
                    vec!["channel".into(), "text".into()],
                    vec!["email".into(), "text".into()],
                ])
            } else if sql.contains("COUNT(*)") {
                Ok(vec![vec!["1".into()]])
            } else if sql.contains("FROM `public`.`orders`") {
                if sql.contains("OFFSET 1") {
                    Ok(vec![])
                } else {
                    Ok(vec![vec!["42".into()]])
                }
            } else {
                Ok(vec![vec!["1".into()]])
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-table-export-inlist-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "og-export-inlist",
            "name": "openGauss B export IN list",
            "db_type": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let export_id = "export-inlist-valid";
        let session_id = table_export_client_session_id(export_id);
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.session_pool_key_for_test("og-export-inlist", Some("b_db"), &session_id).await;
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key, PoolKind::Postgres(pool));
            })
            .await;

        let output_path = dir.join("orders_inlist.csv");
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": export_id,
            "connectionId": "og-export-inlist",
            "database": "b_db",
            "schema": "public",
            "tableName": "orders",
            "columns": ["id"],
            "whereInput": "`channel` IN (\"email\", \"sms\")",
            "skipCount": true,
            "filePath": output_path.to_string_lossy(),
            "format": "csv",
            "csvWithoutBom": true
        }))
        .unwrap();

        export_table_data_core(&state, &request, |_| {})
            .await
            .expect("valid B-mode IN list literal matching omitted column name must succeed");
        let csv = std::fs::read_to_string(&output_path).unwrap();
        assert!(csv.contains("42"), "{csv}");

        drop(state);
        let _ = server.await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn opengauss_b_table_export_cancellation_during_delayed_metadata_preserves_existing_file() {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let entered_srv = entered.clone();
        let release_srv = release.clone();
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server_async(move |sql| {
            let entered = entered_srv.clone();
            let release = release_srv.clone();
            async move {
                if sql.contains("datcompatibility") {
                    Ok(vec![vec!["B".into()]])
                } else if sql.contains("pg_attribute") || sql.contains("information_schema.columns") {
                    entered.notify_one();
                    release.notified().await;
                    Ok(vec![vec!["id".into(), "integer".into()]])
                } else {
                    Ok(vec![vec!["1".into()]])
                }
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-table-export-cancel-meta-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "og-export-cancel",
            "name": "openGauss B export cancel",
            "db_type": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let export_id = format!("export-cancel-meta-{}", uuid::Uuid::new_v4());
        let session_id = table_export_client_session_id(&export_id);
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.session_pool_key_for_test("og-export-cancel", Some("b_db"), &session_id).await;
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key, PoolKind::Postgres(pool));
            })
            .await;

        let output_path = dir.join("existing.csv");
        let sentinel = "id,name\n1,must-not-truncate\n";
        std::fs::write(&output_path, sentinel).unwrap();

        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": export_id,
            "connectionId": "og-export-cancel",
            "database": "b_db",
            "schema": "public",
            "tableName": "orders",
            "identifierQuote": "\"",
            "columns": ["id"],
            "whereInput": "\"Status\" <> 'inactive'",
            "filePath": output_path.to_string_lossy(),
            "format": "csv"
        }))
        .unwrap();

        let state_run = state.clone();
        let saw_cancelled = Arc::new(AtomicBool::new(false));
        let saw_cancelled_cb = saw_cancelled.clone();
        let handle = tokio::spawn(async move {
            export_table_data_core(&state_run, &request, move |progress| {
                if matches!(progress.status, ExportStatus::Cancelled) {
                    saw_cancelled_cb.store(true, Ordering::SeqCst);
                }
            })
            .await
        });

        entered.notified().await;
        set_export_cancelled(&export_id).await;
        let result = tokio::time::timeout(Duration::from_secs(3), handle)
            .await
            .expect("export must return promptly after cancellation during metadata lookup")
            .unwrap();
        assert!(result.is_ok(), "{result:?}");
        assert!(saw_cancelled.load(Ordering::SeqCst), "expected Cancelled progress status");
        assert_eq!(
            std::fs::read_to_string(&output_path).unwrap(),
            sentinel,
            "cancelling during delayed metadata lookup must not truncate existing CSV file"
        );

        clear_export_cancelled(&export_id).await;
        release.notify_one();
        drop(state);
        let _ = server.await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn opengauss_b_table_export_empty_metadata_fails_closed_before_exporting_all_rows() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            if sql.contains("datcompatibility") {
                Ok(vec![vec!["B".into()]])
            } else if sql.contains("pg_attribute")
                || sql.contains("information_schema.columns")
                || sql.contains("pg_catalog.pg_class")
            {
                Ok(vec![])
            } else if sql.contains("WHERE 1 = 0") {
                Err(("42P01", "relation lookup unavailable"))
            } else if sql.trim().eq_ignore_ascii_case("SELECT 1") {
                Ok(vec![vec!["1".into()]])
            } else {
                Err(("42601", "data query must not run when metadata is empty"))
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-table-export-empty-meta-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "og-export-empty-meta",
            "name": "openGauss B export empty metadata",
            "db_type": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let export_id = "export-empty-meta";
        let session_id = table_export_client_session_id(export_id);
        state.configs.write().await.insert(config.id.clone(), config);
        let pool_key = state.session_pool_key_for_test("og-export-empty-meta", Some("b_db"), &session_id).await;
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key, PoolKind::Postgres(pool));
            })
            .await;

        let output_path = dir.join("orders_empty_meta.csv");
        let request: TableExportRequest = serde_json::from_value(json!({
            "exportId": export_id,
            "connectionId": "og-export-empty-meta",
            "database": "b_db",
            "schema": "public",
            "tableName": "orders",
            "identifierQuote": "\"",
            "columns": ["id"],
            "whereInput": "\"Status\" <> 'inactive'",
            "filePath": output_path.to_string_lossy(),
            "format": "csv"
        }))
        .unwrap();

        let err = export_table_data_core(&state, &request, |_| {}).await.unwrap_err();
        assert!(err.contains("could not resolve full table columns"), "{err}");
        assert!(!output_path.exists(), "empty metadata must fail closed before creating file");

        drop(state);
        let queries = server.await.unwrap();
        assert!(queries.iter().any(|sql| sql.contains("WHERE 1 = 0")), "{queries:?}");
        assert!(
            !queries.iter().any(|sql| sql.contains("COUNT(*)") || sql.contains("SELECT `id`")),
            "data/count query must not run when metadata is empty: {queries:?}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn gaussdb_m_table_export_uses_backticks_across_all_query_paths() {
        let request = TableExportRequest {
            export_id: "export-gaussdb-m".to_string(),
            connection_id: "conn-1".to_string(),
            database: "app".to_string(),
            schema: Some("app_schema".to_string()),
            identifier_quote: Some("`".to_string()),
            table_name: "order".to_string(),
            file_path: "order.csv".to_string(),
            format: "csv".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: false,
            streaming_cursor: false,
            batch_size: Some(100),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let columns = vec!["id".to_string(), "DisplayName".to_string()];
        let primary_keys = vec!["id".to_string()];
        let context = table_export_sql_context(DatabaseType::Gaussdb, request.schema.as_deref());

        assert_eq!(
            table_cursor_sql(&request, &context, &columns, &[], &primary_keys),
            "SELECT id, `DisplayName` FROM app_schema.`order` ORDER BY id ASC"
        );
        assert_eq!(
            table_page_sql(&request, &context, &columns, &[], &primary_keys, false, &[], 100, 100),
            "SELECT id, `DisplayName` FROM app_schema.`order` ORDER BY id LIMIT 100 OFFSET 100"
        );
        assert_eq!(
            table_page_sql(&request, &context, &columns, &[], &primary_keys, true, &[json!(10)], 0, 100,),
            "SELECT id, `DisplayName` FROM app_schema.`order` WHERE id > 10 ORDER BY id ASC LIMIT 100"
        );
        assert_eq!(
            count_sql_with_where_and_identifier_quote(
                &request.table_name,
                request.schema.as_deref().unwrap(),
                &DatabaseType::Gaussdb,
                None,
                None,
                request.identifier_quote.as_deref(),
            ),
            "SELECT COUNT(*) FROM app_schema.`order`"
        );
    }

    #[test]
    fn mysql_sql_table_export_selects_spatial_columns_as_wkb_markers() {
        let request = TableExportRequest {
            export_id: "export-mysql-spatial".to_string(),
            connection_id: "conn-1".to_string(),
            database: "app".to_string(),
            schema: None,
            identifier_quote: None,
            table_name: "spatial_data".to_string(),
            file_path: "spatial_data.sql".to_string(),
            format: "sql".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(100),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let columns = vec!["id".to_string(), "geom".to_string(), "name".to_string()];
        let column_types = vec![Some("int".to_string()), Some("geometry".to_string()), Some("varchar".to_string())];
        let primary_keys = vec!["id".to_string()];
        let context = table_export_sql_context(DatabaseType::Mysql, None);

        let cursor_sql = table_cursor_sql(&request, &context, &columns, &column_types, &primary_keys);
        assert!(cursor_sql.contains("ST_SRID(`geom`), ':', HEX(ST_AsWKB(`geom`))"));
        assert!(cursor_sql.contains("AS `geom`"));
        assert!(!cursor_sql.contains("SELECT `id`, `geom`, `name`"));

        let page_sql = table_page_sql(&request, &context, &columns, &column_types, &primary_keys, false, &[], 0, 100);
        assert!(page_sql.contains("ST_AsWKB(`geom`)"));
        assert!(page_sql.contains("LIMIT 100 OFFSET 0"));

        let mut csv_request = request;
        csv_request.format = "csv".to_string();
        let csv_sql = table_cursor_sql(&csv_request, &context, &columns, &column_types, &primary_keys);
        assert_eq!(csv_sql, "SELECT `id`, `geom`, `name` FROM `spatial_data` ORDER BY `id` ASC");
    }

    #[test]
    fn oracle_requested_export_columns_omit_synthetic_rowid_and_keep_metadata_aligned() {
        let columns = vec!["__DBX_ROWID".to_string(), "ID".to_string(), "NAME".to_string()];
        let column_types = vec![Some("VARCHAR2".to_string()), Some("NUMBER".to_string()), Some("VARCHAR2".to_string())];
        let primary_keys = vec!["__DBX_ROWID".to_string()];

        let (columns, column_types, primary_keys) =
            resolve_requested_export_columns(DatabaseType::Oracle, &columns, Some(&column_types), Some(&primary_keys));

        assert_eq!(columns, vec!["ID", "NAME"]);
        assert_eq!(column_types, vec![Some("NUMBER".to_string()), Some("VARCHAR2".to_string())]);
        assert!(primary_keys.is_empty());

        let request = TableExportRequest {
            export_id: "export-rowid".to_string(),
            connection_id: "conn-1".to_string(),
            database: "ORCL".to_string(),
            schema: Some("APP".to_string()),
            identifier_quote: None,
            table_name: "USERS".to_string(),
            file_path: "users.sql".to_string(),
            format: "sql".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: false,
            streaming_cursor: false,
            batch_size: Some(100),
            row_limit: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };
        let context = table_export_sql_context(DatabaseType::Oracle, request.schema.as_deref());
        let sql = table_cursor_sql(&request, &context, &columns, &[], &primary_keys);
        assert_eq!(sql, "SELECT \"ID\", \"NAME\" FROM \"APP\".\"USERS\"");

        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Oracle),
            identifier_quote: request.identifier_quote,
            schema: request.schema,
            table_name: Some(request.table_name),
            qualified_table_name: None,
            columns,
            column_types,
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();
        assert_eq!(statements, vec!["INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');"]);
    }

    #[test]
    fn export_insert_target_schema_respects_omit_database_qualifier() {
        let mut request = TableExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "conn-1".to_string(),
            database: "warehouse".to_string(),
            schema: Some("warehouse".to_string()),
            identifier_quote: None,
            table_name: "events".to_string(),
            file_path: "events.sql".to_string(),
            format: "sql".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(100),
            row_limit: None,
            date_time_format: None,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: None,
        };

        // Default / explicit false: keep the existing qualified target.
        assert_eq!(export_insert_target_schema(&request, DatabaseType::Mysql), Some("warehouse".to_string()));
        request.omit_database_qualifier = Some(false);
        assert_eq!(export_insert_target_schema(&request, DatabaseType::Mysql), Some("warehouse".to_string()));
        // Opt-in: the INSERT target drops the database/schema qualifier.
        request.omit_database_qualifier = Some(true);
        assert_eq!(export_insert_target_schema(&request, DatabaseType::Mysql), None);
    }

    #[test]
    fn mysql_sql_export_omits_database_qualifier_for_the_insert_target() {
        // Mirrors the SQL-writer options build for the "sql" format (issue #10771): the read
        // keeps the qualified name while the INSERT target follows omitDatabaseQualifier.
        let mut request = TableExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "conn-1".to_string(),
            database: "warehouse".to_string(),
            schema: Some("warehouse".to_string()),
            identifier_quote: None,
            table_name: "events".to_string(),
            file_path: "events.sql".to_string(),
            format: "sql".to_string(),
            insert_mode: Default::default(),
            insert_dialect: Default::default(),
            csv_quote_mode: CsvQuoteMode::All,
            csv_without_bom: false,
            null_literal: String::new(),
            columns: None,
            selected_columns: None,
            column_types: None,
            column_extras: None,
            primary_keys: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            where_input: None,
            order_by: None,
            skip_count: true,
            streaming_cursor: false,
            batch_size: Some(100),
            row_limit: None,
            date_time_format: None,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            split_max_mb: None,
            omit_database_qualifier: Some(true),
        };

        let build = |request: &TableExportRequest| {
            build_export_insert_statements(BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Mysql),
                identifier_quote: request.identifier_quote.clone(),
                schema: export_insert_target_schema(request, DatabaseType::Mysql),
                table_name: Some(request.table_name.clone()),
                qualified_table_name: None,
                columns: vec!["id".to_string()],
                column_types: vec![Some("int".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1)]],
                batch_size: Some(100),
                preserve_original_language: false,
            })
            .unwrap()
        };

        assert_eq!(build(&request), vec!["INSERT INTO `events` (`id`) VALUES (1);"]);

        request.omit_database_qualifier = None;
        assert_eq!(build(&request), vec!["INSERT INTO `warehouse`.`events` (`id`) VALUES (1);"]);
    }

    #[test]
    fn requested_export_columns_preserve_regular_oracle_and_non_oracle_columns() {
        let oracle_columns = vec!["ROW_ID".to_string(), "NAME".to_string()];
        let (resolved_oracle, _, _) =
            resolve_requested_export_columns(DatabaseType::Oracle, &oracle_columns, None, None);
        assert_eq!(resolved_oracle, oracle_columns);

        let mysql_columns = vec!["__DBX_ROWID".to_string(), "name".to_string()];
        let (resolved_mysql, _, _) = resolve_requested_export_columns(DatabaseType::Mysql, &mysql_columns, None, None);
        assert_eq!(resolved_mysql, mysql_columns);
    }

    #[test]
    fn requested_sql_exports_resolve_column_metadata_for_mysql_and_sqlserver() {
        let table_columns = vec![
            crate::db::ColumnInfo {
                name: "ID".to_string(),
                data_type: "int".to_string(),
                extra: Some("auto_increment".to_string()),
                ..Default::default()
            },
            crate::db::ColumnInfo {
                name: "virtual_total".to_string(),
                data_type: "geometry".to_string(),
                extra: Some("VIRTUAL GENERATED".to_string()),
                ..Default::default()
            },
        ];
        let requested_columns = vec!["virtual_total".to_string(), "id".to_string(), "missing".to_string()];

        assert!(requested_sql_export_needs_column_metadata(DatabaseType::Mysql, "SQL"));
        assert!(requested_sql_export_needs_column_metadata(DatabaseType::SqlServer, "sql"));
        for format in ["csv", "json", "xlsx"] {
            assert!(!requested_sql_export_needs_column_metadata(DatabaseType::Mysql, format));
        }
        assert!(requested_sql_export_needs_column_metadata(DatabaseType::Postgres, "sql"));
        assert!(!requested_sql_export_needs_column_metadata(DatabaseType::Postgres, "csv"));
        assert!(!requested_sql_export_needs_column_metadata(DatabaseType::SqlServer, "csv"));
        assert_eq!(
            resolve_requested_export_column_types(
                DatabaseType::Mysql,
                &requested_columns,
                &[Some("".to_string()), Some("bigint".to_string())],
                &table_columns,
            ),
            vec![Some("geometry".to_string()), Some("bigint".to_string()), None]
        );
        assert_eq!(
            resolve_requested_export_column_extras(DatabaseType::Mysql, &requested_columns, &table_columns),
            vec![Some("VIRTUAL GENERATED".to_string()), Some("auto_increment".to_string()), None]
        );

        let postgres_columns = vec![
            crate::db::ColumnInfo {
                name: "search_vector".to_string(),
                data_type: "tsvector".to_string(),
                ..Default::default()
            },
            crate::db::ColumnInfo {
                name: "SEARCH_VECTOR".to_string(),
                data_type: "tsvector".to_string(),
                extra: Some("generated always as (to_tsvector('simple', 'x')) stored".to_string()),
                ..Default::default()
            },
        ];
        assert_eq!(
            resolve_requested_export_column_extras(
                DatabaseType::Postgres,
                &["search_vector".to_string(), "SEARCH_VECTOR".to_string()],
                &postgres_columns,
            ),
            vec![None, Some("generated always as (to_tsvector('simple', 'x')) stored".to_string())]
        );

        // SQL Server: result-set types report `rowversion` as `varbinary`, so the
        // table metadata types must win — this is what makes the `timestamp` /
        // `computed` omission rules hit on grid SQL exports.
        let sqlserver_columns = vec![
            crate::db::ColumnInfo { name: "id".to_string(), data_type: "int".to_string(), ..Default::default() },
            crate::db::ColumnInfo {
                name: "row_version".to_string(),
                data_type: "timestamp".to_string(),
                ..Default::default()
            },
            crate::db::ColumnInfo {
                name: "total".to_string(),
                data_type: "int".to_string(),
                extra: Some("computed".to_string()),
                ..Default::default()
            },
        ];
        let sqlserver_requested = vec!["id".to_string(), "row_version".to_string(), "total".to_string()];
        assert_eq!(
            resolve_requested_export_column_types(
                DatabaseType::SqlServer,
                &sqlserver_requested,
                &[Some("int4".to_string()), Some("varbinary".to_string()), Some("int4".to_string())],
                &sqlserver_columns,
            ),
            vec![Some("int".to_string()), Some("timestamp".to_string()), Some("int".to_string())]
        );
        assert_eq!(
            resolve_requested_export_column_extras(DatabaseType::SqlServer, &sqlserver_requested, &sqlserver_columns),
            vec![None, None, Some("computed".to_string())]
        );
    }

    #[test]
    fn requested_column_extras_stay_aligned_with_filtered_columns() {
        let columns = vec!["table_id".to_string(), "table_name".to_string()];
        let extras = vec![Some("identity(1,1)".to_string()), None];
        assert_eq!(
            resolve_requested_column_extras_by_position(DatabaseType::SqlServer, &columns, Some(&extras)),
            vec![Some("identity(1,1)".to_string()), None]
        );
        assert!(resolve_requested_column_extras_by_position(DatabaseType::SqlServer, &columns, None).is_empty());

        // The synthetic ROWID column never reaches the export, so its EXTRA entry
        // must be dropped with it instead of shifting the remaining columns.
        let oracle_columns = vec!["__DBX_ROWID".to_string(), "id".to_string()];
        let oracle_extras = vec![Some("synthetic".to_string()), Some("identity".to_string())];
        assert_eq!(
            resolve_requested_column_extras_by_position(DatabaseType::Oracle, &oracle_columns, Some(&oracle_extras)),
            vec![Some("identity".to_string())]
        );
    }

    #[test]
    fn agent_table_read_unsupported_detects_old_agent_errors() {
        assert!(is_agent_table_read_unsupported("Agent RPC error (-1): unknown method: start_table_read"));
        assert!(is_agent_table_read_unsupported("Agent RPC error (-32601): Method not found"));
        assert!(!is_agent_table_read_unsupported("ORA-00933: SQL command not properly ended"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_table_export_reads_all_cursor_pages() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"],[2,"Grace"]],"affected_rows":0,"execution_time_ms":1,"session_id":"cursor-1","has_more":true}}\n' "$id"
      ;;
    *'"method":"fetchQueryPage"'*)
      echo fetchQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[3,"Linus"]],"affected_rows":0,"execution_time_ms":1,"session_id":null,"has_more":false}}\n' "$id"
      ;;
    *'"method":"executeQuery"'*)
      echo executeQuery >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["count"],"rows":[[3]],"affected_rows":0,"execution_time_ms":1}}\n' "$id"
      ;;
    *'"method":"closeQuerySession"'*)
      echo closeQuerySession >> "$CALLS"
      printf '{"id":%s,"result":{"ok":true}}\n' "$id"
      ;;
  esac"#,
            2,
            None,
            false,
        )
        .await;

        let progress = run_external_driver_export(&fixture).await.expect("multi-page JDBC export should succeed");
        let csv = std::fs::read_to_string(&fixture.output).unwrap();
        assert!(csv.contains("\"1\",\"Ada\""));
        assert!(csv.contains("\"2\",\"Grace\""));
        assert!(csv.contains("\"3\",\"Linus\""));
        assert_eq!(csv.matches("\"Ada\"").count(), 1);
        assert_eq!(
            std::fs::read_to_string(&fixture.calls).unwrap(),
            "executeQuery\nexecuteQueryPage\nfetchQueryPage\n"
        );
        assert_eq!(progress.last().and_then(|event| event.total_rows), Some(3));
        assert!(matches!(progress.last().map(|event| &event.status), Some(ExportStatus::Done)));
        assert!(fixture.state.with_connection_pools(|pools| pools.is_empty()).await);

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[test]
    fn external_driver_sql_export_without_split_writes_plain_sql() {
        // The fallback export future is too large for the default test-thread
        // stack in debug builds; mirror the dedicated-thread pattern used by
        // the other fallback-path tests.
        let handle = std::thread::Builder::new()
            .name("table-export-plain-sql".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("build table export plain SQL test runtime")
                    .block_on(run_external_driver_sql_export_without_split_writes_plain_sql(false));
            })
            .expect("spawn table export plain SQL test thread");
        if let Err(panic) = handle.join() {
            std::panic::resume_unwind(panic);
        }
    }

    #[cfg(unix)]
    async fn run_external_driver_sql_export_without_split_writes_plain_sql(select_name: bool) {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"],[2,"Grace"]],"affected_rows":0,"execution_time_ms":1,"session_id":null,"has_more":false}}\n' "$id"
      ;;
  esac"#,
            2,
            None,
            true,
        )
        .await;
        let output = fixture.dir.join("export.sql");
        let mut request = fixture.request.clone();
        request.format = "sql".to_string();
        request.file_path = output.to_string_lossy().into_owned();
        if select_name {
            request.selected_columns = Some(vec![crate::types::SqlExportColumnSelection {
                source_index: 1,
                name: "name".into(),
                name_occurrence: 0,
            }]);
        }

        let terminal = Arc::new(std::sync::Mutex::new(None::<ExportStatus>));
        let captured = terminal.clone();
        export_table_data_core(&fixture.state, &request, move |event| {
            *captured.lock().unwrap() = Some(event.status);
        })
        .await
        .expect("plain JDBC SQL export should succeed");

        let sql = std::fs::read_to_string(&output).unwrap();
        // Default batch insert mode emits one multi-row INSERT statement.
        assert_eq!(sql.matches("INSERT INTO").count(), 1, "both rows should be exported: {sql}");
        assert!(sql.contains("Ada"));
        assert!(sql.contains("Grace"));
        if select_name {
            assert!(sql.contains("(name) VALUES"), "{sql}");
            assert!(!sql.contains("(id,"), "{sql}");
        }
        assert!(sql.ends_with(";\n"));
        // Without `split_max_mb` the fallback arm must keep producing a plain
        // SQL file, not a zip archive.
        assert!(!sql.starts_with("PK"));
        assert_eq!(std::fs::read_to_string(&fixture.calls).unwrap(), "executeQueryPage\n");
        assert!(matches!(*terminal.lock().unwrap(), Some(ExportStatus::Done)));

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[test]
    fn external_driver_sql_export_honors_split_max_mb_into_zip_parts() {
        // See external_driver_sql_export_without_split_writes_plain_sql: the
        // fallback export future needs a larger-than-default test stack.
        let handle = std::thread::Builder::new()
            .name("table-export-split-sql".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("build table export split SQL test runtime")
                    .block_on(run_external_driver_sql_export_honors_split_max_mb_into_zip_parts(false));
            })
            .expect("spawn table export split SQL test thread");
        if let Err(panic) = handle.join() {
            std::panic::resume_unwind(panic);
        }
    }

    #[cfg(unix)]
    async fn run_external_driver_sql_export_honors_split_max_mb_into_zip_parts(select_name: bool) {
        // Two cursor pages: 200 wide rows (~1.2MB of INSERT statements) then a
        // short 100-row page. The first page alone must exceed the 1MB part
        // threshold, forcing the second page into a new zip part, and every
        // part must still contain only complete statements.
        let fixture = external_driver_export_fixture(
            r#"LONG=$(head -c 6000 /dev/zero | tr '\0' 'x')
ROWS=''
i=1
while [ $i -le 100 ]; do ROWS="$ROWS,[$i,\"$LONG\"]"; i=$((i+1)); done
ROWS=${ROWS#,}
case "$line" in
  *'"method":"executeQueryPage"'*)
    echo executeQueryPage >> "$CALLS"
    printf '{"id":%s,"result":{"columns":["id","name"],"rows":[%s,%s],"affected_rows":0,"execution_time_ms":1,"session_id":"cursor-1","has_more":true}}\n' "$id" "$ROWS" "$ROWS"
    ;;
  *'"method":"fetchQueryPage"'*)
    echo fetchQueryPage >> "$CALLS"
    printf '{"id":%s,"result":{"columns":["id","name"],"rows":[%s],"affected_rows":0,"execution_time_ms":1,"session_id":null,"has_more":false}}\n' "$id" "$ROWS"
    ;;
  *'"method":"closeQuerySession"'*)
    echo closeQuerySession >> "$CALLS"
    printf '{"id":%s,"result":{"ok":true}}\n' "$id"
    ;;
esac"#,
            200,
            None,
            true,
        )
        .await;
        let zip_path = fixture.dir.join("export.zip");
        let mut request = fixture.request.clone();
        request.format = "sql".to_string();
        request.file_path = zip_path.to_string_lossy().into_owned();
        request.split_max_mb = Some(crate::export_split_zip::MIN_SPLIT_PART_MAX_MB);
        if select_name {
            request.selected_columns = Some(vec![crate::types::SqlExportColumnSelection {
                source_index: 1,
                name: "name".into(),
                name_occurrence: 0,
            }]);
        }

        let terminal = Arc::new(std::sync::Mutex::new(None::<ExportStatus>));
        let captured = terminal.clone();
        export_table_data_core(&fixture.state, &request, move |event| {
            *captured.lock().unwrap() = Some(event.status);
        })
        .await
        .expect("split JDBC SQL export should succeed");

        // The final page reports `has_more: false` with no session id, so the
        // cursor is closed implicitly and no closeQuerySession RPC is issued.
        assert_eq!(std::fs::read_to_string(&fixture.calls).unwrap(), "executeQueryPage\nfetchQueryPage\n");
        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut sql_parts = Vec::new();
        let mut manifest = None;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if entry.name() == "manifest.json" {
                let mut contents = Vec::new();
                entry.read_to_end(&mut contents).unwrap();
                manifest = Some(serde_json::from_slice::<serde_json::Value>(&contents).unwrap());
                continue;
            }
            let mut contents = String::new();
            entry.read_to_string(&mut contents).unwrap();
            sql_parts.push((entry.name().to_string(), contents));
        }
        sql_parts.sort_by(|a, b| a.0.cmp(&b.0));

        assert!(
            sql_parts.len() >= 2,
            "expected the fallback SQL export to be split into multiple parts, got {}",
            sql_parts.len()
        );
        for (name, contents) in &sql_parts {
            assert!(!contents.is_empty(), "{name} must not be empty");
            // The part boundary may only land between the fallback arm's
            // per-batch writes, never inside a statement. A batched INSERT now
            // spans several lines (one tuple per line, issue #9814), so walk
            // each part statement by statement instead of line by line: every
            // statement must start at a line beginning and every part must end
            // on a closed statement.
            let mut inside_statement = false;
            for line in contents.lines().filter(|line| !line.trim().is_empty()) {
                let trimmed = line.trim();
                if trimmed.starts_with("--") {
                    continue;
                }
                assert!(
                    inside_statement || trimmed.starts_with("INSERT INTO"),
                    "{name} has a malformed line from a mid-statement cut: {line}"
                );
                inside_statement = !trimmed.ends_with(';');
            }
            assert!(!inside_statement, "{name} ends inside a statement");
        }
        // All 300 rows must be present across the parts: every row value is
        // `(n, 'xxxx…')`, so one `, '` occurrence per row.
        let combined: String = sql_parts.iter().map(|(_, contents)| contents.as_str()).collect();
        if select_name {
            assert!(combined.contains("(name) VALUES"));
            assert!(!combined.contains("(id,"));
            assert_eq!(combined.matches("('x").count(), 300);
        } else {
            assert_eq!(combined.matches(", '").count(), 300);
        }

        let manifest = manifest.expect("split export must contain a manifest");
        assert_eq!(manifest["totalParts"].as_u64().unwrap() as usize, sql_parts.len());
        assert_eq!(manifest["sourceFileName"], "EXPORT_SAMPLE.sql");
        assert!(matches!(*terminal.lock().unwrap(), Some(ExportStatus::Done)));

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[test]
    fn external_driver_sql_export_selected_columns_preserve_cursor_pages_and_zip_parts() {
        let handle = std::thread::Builder::new()
            .name("table-export-selected-columns".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                    run_external_driver_sql_export_without_split_writes_plain_sql(true).await;
                    run_external_driver_sql_export_honors_split_max_mb_into_zip_parts(true).await;
                });
            })
            .unwrap();
        if let Err(panic) = handle.join() {
            std::panic::resume_unwind(panic);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_table_export_does_not_repeat_legacy_one_shot_results() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"error":{"message":"Unsupported JDBC plugin method: executeQueryPage"}}\n' "$id"
      ;;
    *'"method":"executeQuery"'*)
      echo executeQuery >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"],[2,"Grace"],[3,"Linus"]],"affected_rows":0,"execution_time_ms":1}}\n' "$id"
      ;;
  esac"#,
            2,
            None,
            true,
        )
        .await;

        run_external_driver_export(&fixture).await.expect("legacy JDBC export should succeed");
        let csv = std::fs::read_to_string(&fixture.output).unwrap();
        assert_eq!(csv.matches("\"Ada\"").count(), 1);
        assert_eq!(csv.matches("\"Grace\"").count(), 1);
        assert_eq!(csv.matches("\"Linus\"").count(), 1);
        assert_eq!(std::fs::read_to_string(&fixture.calls).unwrap(), "executeQueryPage\nexecuteQuery\n");

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_table_export_closes_cursor_at_row_limit() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"]],"affected_rows":0,"execution_time_ms":1,"session_id":"cursor-1","has_more":true}}\n' "$id"
      ;;
    *'"method":"closeQuerySession"'*)
      echo closeQuerySession >> "$CALLS"
      printf '{"id":%s,"result":{"ok":true}}\n' "$id"
      ;;
  esac"#,
            1,
            Some(1),
            true,
        )
        .await;

        run_external_driver_export(&fixture).await.expect("row-limited JDBC export should succeed");
        assert_eq!(std::fs::read_to_string(&fixture.calls).unwrap(), "executeQueryPage\ncloseQuerySession\n");
        assert!(fixture.state.with_connection_pools(|pools| pools.is_empty()).await);

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[test]
    fn external_driver_table_export_closes_cursor_after_fetch_error() {
        let handle = std::thread::Builder::new()
            .name("table-export-fetch-error".to_string())
            .stack_size(8 * 1024 * 1024)
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("build table export fetch error test runtime")
                    .block_on(run_external_driver_table_export_closes_cursor_after_fetch_error());
            })
            .expect("spawn table export fetch error test thread");
        if let Err(panic) = handle.join() {
            std::panic::resume_unwind(panic);
        }
    }

    #[cfg(unix)]
    async fn run_external_driver_table_export_closes_cursor_after_fetch_error() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"],[2,"Grace"]],"affected_rows":0,"execution_time_ms":1,"session_id":"cursor-1","has_more":true}}\n' "$id"
      ;;
    *'"method":"fetchQueryPage"'*)
      echo fetchQueryPage >> "$CALLS"
      printf '{"id":%s,"error":{"message":"simulated fetch failure"}}\n' "$id"
      ;;
    *'"method":"closeQuerySession"'*)
      echo closeQuerySession >> "$CALLS"
      printf '{"id":%s,"result":{"ok":true}}\n' "$id"
      ;;
  esac"#,
            2,
            None,
            true,
        )
        .await;

        let error = run_external_driver_export(&fixture).await.expect_err("fetch errors must fail the export");
        assert!(error.starts_with("simulated fetch failure"));
        assert_eq!(
            std::fs::read_to_string(&fixture.calls).unwrap(),
            "executeQueryPage\nfetchQueryPage\ncloseQuerySession\n"
        );
        assert!(fixture.state.with_connection_pools(|pools| pools.is_empty()).await);

        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_table_export_cancels_blocked_execute() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      sleep 30
      ;;
  esac"#,
            2,
            None,
            true,
        )
        .await;

        let export = Box::pin(run_external_driver_export(&fixture));
        let cancel = async {
            wait_for_external_driver_call(&fixture.calls, "executeQueryPage").await;
            set_export_cancelled(&fixture.request.export_id).await;
            tokio::time::Instant::now()
        };
        let (result, cancel_requested_at) =
            tokio::time::timeout(Duration::from_secs(7), async { tokio::join!(export, cancel) })
                .await
                .expect("blocked JDBC execute should be interrupted promptly");
        let progress = result.expect("cancelled JDBC export should complete without an error");

        assert!(cancel_requested_at.elapsed() < Duration::from_secs(2));
        assert!(matches!(progress.last().map(|event| &event.status), Some(ExportStatus::Cancelled)));
        assert!(fixture.state.with_connection_pools(|pools| pools.is_empty()).await);
        clear_export_cancelled(&fixture.request.export_id).await;
        cleanup_external_driver_export_fixture(fixture);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn external_driver_table_export_cancels_blocked_fetch() {
        let fixture = external_driver_export_fixture(
            r#"  case "$line" in
    *'"method":"executeQueryPage"'*)
      echo executeQueryPage >> "$CALLS"
      printf '{"id":%s,"result":{"columns":["id","name"],"rows":[[1,"Ada"],[2,"Grace"]],"affected_rows":0,"execution_time_ms":1,"session_id":"cursor-1","has_more":true}}\n' "$id"
      ;;
    *'"method":"fetchQueryPage"'*)
      echo fetchQueryPage >> "$CALLS"
      sleep 30
      ;;
  esac"#,
            2,
            None,
            true,
        )
        .await;

        let export = Box::pin(run_external_driver_export(&fixture));
        let cancel = async {
            wait_for_external_driver_call(&fixture.calls, "fetchQueryPage").await;
            set_export_cancelled(&fixture.request.export_id).await;
            tokio::time::Instant::now()
        };
        let (result, cancel_requested_at) =
            tokio::time::timeout(Duration::from_secs(7), async { tokio::join!(export, cancel) })
                .await
                .expect("blocked JDBC fetch should be interrupted promptly");
        let progress = result.expect("cancelled JDBC export should complete without an error");

        assert!(cancel_requested_at.elapsed() < Duration::from_secs(2));
        assert!(matches!(progress.last().map(|event| &event.status), Some(ExportStatus::Cancelled)));
        assert!(fixture.state.with_connection_pools(|pools| pools.is_empty()).await);
        clear_export_cancelled(&fixture.request.export_id).await;
        cleanup_external_driver_export_fixture(fixture);
    }

    #[test]
    fn writes_json_row_without_allocating_object_map() {
        let mut out = Vec::new();
        write_json_row_object(
            &mut out,
            &["id".to_string(), "name".to_string(), "missing".to_string()],
            &[json!(1), json!("Ada")],
        )
        .unwrap();

        assert_eq!(String::from_utf8(out).unwrap(), "{\n  \"id\": 1,\n  \"name\": \"Ada\"\n}");
    }

    #[test]
    fn formats_csv_rows_escapes_embedded_commas_and_newlines() {
        let rows = vec![vec![json!("hello,world"), json!("line1\nline2")]];
        let out = format_csv_rows(&rows);
        assert!(out.contains("\"hello,world\""));
        assert!(out.contains("\"line1\nline2\""));
        let records: Vec<Vec<String>> = csv::ReaderBuilder::new()
            .has_headers(false)
            .from_reader(out.as_bytes())
            .records()
            .map(|record| record.unwrap().iter().map(str::to_string).collect())
            .collect();
        assert_eq!(records, vec![vec!["hello,world".to_string(), "line1\nline2".to_string()]]);
    }

    // -----------------------------------------------------------------------
    // Cancellation flow
    // -----------------------------------------------------------------------

    #[test]
    fn cancellation_set_and_cleared_correctly() {
        let export_id = "test-cancel-1";

        assert!(!poll_is_cancelled(export_id));
        block_on(set_export_cancelled(export_id));
        assert!(poll_is_cancelled(export_id));
        block_on(clear_export_cancelled(export_id));
        assert!(!poll_is_cancelled(export_id));
    }

    #[test]
    fn cancellation_is_id_scoped() {
        let id_a = "cancel-scope-a";
        let id_b = "cancel-scope-b";

        block_on(set_export_cancelled(id_a));
        assert!(poll_is_cancelled(id_a));
        assert!(!poll_is_cancelled(id_b));
        block_on(clear_export_cancelled(id_a));
    }

    // -----------------------------------------------------------------------
    // XLSX workbook integration
    // -----------------------------------------------------------------------

    #[test]
    fn builds_xlsx_workbook_with_table_export_data() {
        let data = XlsxWorksheetData {
            sheet_name: Some("employees".to_string()),
            columns: vec!["id".to_string(), "name".to_string(), "salary".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![
                vec![json!(1), json!("Alice"), json!(75000.50)],
                vec![json!(2), json!("Bob"), json!(82000)],
                vec![json!(3), Value::Null, json!(0)],
            ],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        };
        let workbook = build_xlsx_workbook(&data).expect("XLSX build should succeed");

        assert_eq!(workbook[0], 0x50, "Should be a ZIP (PK) archive");
        assert_eq!(workbook[1], 0x4b);

        // Entries are Deflate-compressed; assert on their decompressed contents.
        let workbook_xml = read_zip_entry(&workbook, "xl/workbook.xml");
        let sheet = read_zip_entry(&workbook, "xl/worksheets/sheet1.xml");
        assert!(workbook_xml.contains("name=\"employees\""));
        assert!(sheet.contains("<v>75000.5</v>"));
        assert!(sheet.contains("Alice"));
    }

    // -----------------------------------------------------------------------
    // CSV header + rows (format_csv) — basic integration check
    // -----------------------------------------------------------------------

    #[test]
    fn format_csv_produces_header_and_rows() {
        let out = format_csv(
            &["col1".to_string(), "col2".to_string()],
            &[vec![json!("a"), json!("b")], vec![json!("c"), json!("d")]],
        );
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 3, "header + 2 data rows = 3 lines");
        assert_eq!(lines[0], "\"col1\",\"col2\"");
        assert_eq!(lines[1], "\"a\",\"b\"");
        assert_eq!(lines[2], "\"c\",\"d\"");
    }

    // -----------------------------------------------------------------------
    // Helpers for async cancellation in tests
    // -----------------------------------------------------------------------

    fn poll_is_cancelled(export_id: &str) -> bool {
        block_on(is_export_cancelled(export_id))
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Runtime::new().expect("create tokio runtime").block_on(future)
    }
}
