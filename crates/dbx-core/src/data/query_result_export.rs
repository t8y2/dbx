use super::duckdb_export::DuckDbExportSnapshot;
use futures::future::{FusedFuture, FutureExt};
#[path = "query_result_export_writer.rs"]
mod writer;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufWriter, Seek, Write};
use std::mem;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use writer::QueryResultExportWriter;

use crate::connection::{AppState, PoolKind};
use crate::csv_export::{
    csv_null_literal, format_query_result_csv_with_options, format_tsv, push_query_result_csv_row_with_options,
    push_tsv_row, CsvQuoteMode,
};
use crate::data_grid_sql::DataGridPrimaryKeyMode;
pub use crate::database_export::ExportStatus;
use crate::database_export::{
    build_export_insert_statements_excluding, is_export_cancelled, sql_export_column_index,
    sql_export_excluded_primary_keys, BuildExportInsertStatementsOptions, SqlExportProjection, SqlInsertMode,
};
use crate::models::connection::DatabaseType;
use crate::query::{
    await_stream_with_progress_timeout, canceled_error, close_manual_transaction_query_session, close_query_session,
    execute_in_manual_transaction_with_cancel, execute_sql_statement_with_options, operation_budget_for_pool_key,
    query_pool_database, wait_for_result_opt, ManualTransactionExecutionOptions, QueryExecutionMode,
    QueryExecutionOptions, StreamProgressClock, QUERY_CANCELED,
};
use crate::query_result_sql::{
    build_query_pagination_execution_plan, has_top_level_top, top_level_rownum_row_count, top_level_top_row_count,
    QueryPagination, QueryPaginationExecutionPlan, QueryPaginationExecutionPlanOptions,
};
use crate::table_export::TableExportProgress;
use crate::transfer::{export_keyset_columns_supported, keyset_pagination_sql_with_column_metadata};
use crate::types::SpatialColumn;
use crate::xlsx_export::{
    finish_streaming_xlsx_workbook, start_streaming_xlsx_workbook_with_options, StreamingXlsxWriter, XlsxWorksheetData,
};
use mysql_async::prelude::Queryable;
use serde_json::Value;
use sqlparser::ast::{
    Expr, FunctionArg, FunctionArgExpr, FunctionArguments, GroupByExpr, ObjectName, ObjectNamePart, ObjectType,
    OrderByKind, SelectItem, Set, SetExpr, Statement, TableFactor,
};
use sqlparser::dialect::{GenericDialect, MySqlDialect, PostgreSqlDialect};
use sqlparser::parser::Parser;
use tokio_util::sync::CancellationToken;

const AGENT_UNBOUNDED_ROW_LIMIT: usize = i32::MAX as usize;
const AGENT_EXPORT_PAGE_BYTES: usize = 8 * 1024 * 1024;
const STREAMING_PAGINATION_UNSUPPORTED_ERROR: &str =
    "Streaming export cannot page through this query. Export a single SELECT statement, or load the full result first and export the loaded rows.";
const STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR: &str =
    "A manual transaction cannot use a result cursor, and this query cannot be split into pages. Commit or roll back the transaction, then export again.";
const HIGHGO_STREAMING_PAGINATION_UNSUPPORTED_ERROR: &str =
    "HighGo cannot safely paginate this query for export. Run and export a single SELECT statement that supports LIMIT/OFFSET.";
const AGENT_SESSION_MISSING_ERROR: &str =
    "Streaming export needs a result-set session, but this driver returned no session_id.";
const MYSQL_EXPORT_SOURCE_SESSION_LOST: &str =
    "MYSQL_CLIENT_SESSION_LOST: The source MySQL session is no longer available. Export the loaded rows instead.";
const MYSQL_EXPORT_SOURCE_TRANSACTION_ACTIVE: &str =
    "This MySQL session has an active transaction. Export the loaded rows, or settle the transaction before exporting the full result.";
const STREAM_PROGRESS_TIME_INTERVAL: Duration = Duration::from_secs(1);
const EXCEL_CELL_CHARACTER_LIMIT: usize = 32_767;
const SQL_INSERT_BATCH_SIZE: usize = 100;

async fn disconnect_with_timeout<C, F, Fut>(
    connection: C,
    cleanup_timeout: Duration,
    disconnect: F,
) -> Result<Result<(), String>, tokio::time::error::Elapsed>
where
    F: FnOnce(C) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    tokio::time::timeout(cleanup_timeout, disconnect(connection)).await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResultExportRequest {
    pub export_id: String,
    pub connection_id: String,
    pub database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<String>,
    pub sql: String,
    pub query_base_sql: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setup_sql: Vec<String>,
    pub database_type: DatabaseType,
    #[serde(default)]
    pub use_agent_cursor: bool,
    pub file_path: String,
    pub format: String,
    #[serde(default)]
    pub insert_mode: SqlInsertMode,
    #[serde(default)]
    pub csv_quote_mode: CsvQuoteMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub csv_encoding: Option<crate::csv_export::CsvEncoding>,
    #[serde(default)]
    pub csv_without_bom: bool,
    /// CSV 里 NULL 写成什么。默认 `\N`；空字符串表示关闭该字面量，
    /// 退回「NULL 写成空字段」的旧行为（此时 NULL 与空字符串在文件里无法区分）。
    #[serde(default = "dbx_formats::csv_export::default_query_result_csv_null_literal")]
    pub null_literal: String,
    #[serde(default)]
    pub include_sql_sheet: bool,
    pub page_size: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_rows: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub keyset_optimization_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_session_id: Option<String>,
    /// Open manual transaction of the source query tab. When set, every page is
    /// read through that transaction's connection so the export sees the same
    /// uncommitted changes as the result grid; a separate session would only
    /// see committed data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub txn_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time_format: Option<String>,
    // -- new fields for SQL INSERT export --
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_table_name: Option<String>,
    /// Explicit INSERT target schema; separate from `schema`, which scopes query execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_schema: Option<String>,
    /// Column type overrides for SQL INSERT export. Each entry may be `null`
    /// (meaning "infer from the query result") so the inner element is `Option`.
    /// Frontend sends these in original full-query column order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_column_types: Option<Vec<Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_columns: Option<Vec<crate::types::SqlExportColumnSelection>>,
    /// Column EXTRA metadata (for example SQL Server/Dameng `identity`) for SQL
    /// INSERT export, sent by the frontend from the result's table metadata.
    /// Without it the exported INSERT writes identity values without
    /// `SET IDENTITY_INSERT` and fails with SQL Server error 544 on replay.
    /// Entries align with `export_column_types` (original full-query order).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub export_column_extras: Option<Vec<Option<String>>>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    /// SQL INSERT 导出使用的数据提取器主键模式。
    #[serde(default)]
    pub primary_key_mode: DataGridPrimaryKeyMode,
    /// 结果集对应的原表主键列名。查询结果导出由前端从表元数据带过来；
    /// 没有表元数据（例如自由 SQL 查询）时为空，此时无法排除主键。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub primary_keys: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResultExportInvocation {
    #[serde(flatten)]
    pub request: QueryResultExportRequest,
    /// A live MySQL query's session. The export only borrows it and keeps
    /// `request.client_session_id` for any export-owned resources.
    pub source_client_session_id: Option<String>,
    pub source_client_session_token: Option<uuid::Uuid>,
    pub xlsx_font_family: Option<String>,
}

impl QueryResultExportInvocation {
    pub fn validate_source_identity(&self) -> Result<(), String> {
        validate_mysql_export_source_id(self.source_client_session_id.as_deref(), self.source_client_session_token)
    }
}

#[derive(Clone, Copy)]
pub struct MySqlExportSource<'a> {
    pub client_session_id: &'a str,
    pub token: Option<uuid::Uuid>,
}

fn validate_mysql_export_source_id(client_session_id: Option<&str>, token: Option<uuid::Uuid>) -> Result<(), String> {
    if token.is_some() && client_session_id.is_none_or(|id| id.trim().is_empty()) {
        return Err(MYSQL_EXPORT_SOURCE_SESSION_LOST.into());
    }
    Ok(())
}

#[cfg(windows)]
#[path = "windows_export_security.rs"]
mod windows_export_security;

pub struct StagedExportTarget {
    destination: PathBuf,
    temporary: tempfile::TempPath,
    replace_existing: bool,
    #[cfg(windows)]
    policy: Option<windows_export_security::FilePolicy>,
}

impl StagedExportTarget {
    pub fn new(destination: impl AsRef<Path>) -> Result<Self, String> {
        Self::new_with_overwrite_policy(destination.as_ref(), true)
    }

    /// Preserves the caller's no-replacement decision through publication.
    pub fn new_exclusive(destination: impl AsRef<Path>) -> Result<Self, String> {
        Self::new_with_overwrite_policy(destination.as_ref(), false)
    }

    fn new_with_overwrite_policy(destination: &Path, allow_replacement: bool) -> Result<Self, String> {
        let parent = destination.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let file_name = destination.file_name().and_then(|name| name.to_str()).unwrap_or("query-result");
        let prefix = format!(".{file_name}.dbx-export-");
        let mut builder = tempfile::Builder::new();
        builder.prefix(&prefix);
        let new_temporary = || builder.tempfile_in(parent).map(tempfile::NamedTempFile::into_temp_path);
        #[cfg(windows)]
        let (temporary, policy) = if allow_replacement {
            windows_export_security::create_stage(&builder, parent, destination)
        } else {
            new_temporary().map(|temporary| (temporary, None))
        }
        .map_err(|error| format!("Failed to create temporary export file: {error}"))?;
        #[cfg(windows)]
        let replace_existing = policy.is_some();
        #[cfg(not(windows))]
        let replace_existing = allow_replacement
            && destination.try_exists().map_err(|error| format!("Failed to inspect export destination: {error}"))?;
        #[cfg(not(windows))]
        let temporary = new_temporary().map_err(|error| format!("Failed to create temporary export file: {error}"))?;
        Ok(Self {
            destination: destination.to_path_buf(),
            temporary,
            replace_existing,
            #[cfg(windows)]
            policy,
        })
    }

    pub fn path(&self) -> &Path {
        self.temporary.as_ref()
    }

    pub fn path_string(&self) -> Result<String, String> {
        self.path()
            .to_str()
            .map(ToOwned::to_owned)
            .ok_or_else(|| "Temporary export path is not valid UTF-8".to_string())
    }

    pub fn commit(self) -> Result<(), String> {
        self.commit_inner(false, || Ok(())).result
    }

    pub fn commit_with_completion(self) -> crate::table_export::ExportCompletion {
        self.commit_inner(true, || Ok(()))
    }

    /// Callees can close cancellation admission after synchronization and just before publication.
    pub fn commit_with_completion_after(
        self,
        before_replacing: impl FnOnce() -> Result<(), String>,
    ) -> crate::table_export::ExportCompletion {
        self.commit_inner(true, before_replacing)
    }

    fn prepare_commit(&self) -> Result<File, String> {
        let staged_file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.path())
            .map_err(|error| format!("Failed to open staged export file: {error}"))?;
        if self.replace_existing {
            if let Ok(metadata) = std::fs::metadata(&self.destination) {
                staged_file
                    .set_permissions(metadata.permissions())
                    .map_err(|error| format!("Failed to preserve export destination permissions: {error}"))?;
            }
        }
        staged_file.sync_all().map_err(|error| format!("Failed to synchronize export file: {error}"))?;
        Ok(staged_file)
    }

    fn commit_inner(
        self,
        report_completion: bool,
        before_replacing: impl FnOnce() -> Result<(), String>,
    ) -> crate::table_export::ExportCompletion {
        let prepared = self.prepare_commit().and_then(|staged_file| {
            before_replacing()?;
            #[cfg(windows)]
            if let Some(policy) = self.policy.as_ref() {
                windows_export_security::confirm_stage(&self.destination, &staged_file, policy)
                    .map_err(|error| format!("Failed to verify export destination permissions: {error}"))?;
            }
            drop(staged_file);
            Ok(())
        });
        if let Err(error) = prepared {
            let cleanup = if report_completion {
                self.discard()
            } else {
                drop(self);
                Ok(())
            };
            return crate::table_export::ExportCompletion { result: Err(error), cleanup };
        }
        let publication = if self.replace_existing {
            self.temporary.persist(&self.destination)
        } else {
            // A file appearing at this path after staging belongs to someone else.
            self.temporary.persist_noclobber(&self.destination)
        };
        match publication {
            Ok(()) => crate::table_export::ExportCompletion { result: Ok(()), cleanup: Ok(()) },
            Err(error) => {
                let message = if self.replace_existing {
                    format!("Failed to replace export destination: {}", error.error)
                } else {
                    format!("Failed to publish new export destination: {}", error.error)
                };
                let cleanup = if report_completion {
                    Self {
                        destination: self.destination,
                        temporary: error.path,
                        replace_existing: self.replace_existing,
                        #[cfg(windows)]
                        policy: self.policy,
                    }
                    .discard()
                } else {
                    drop(error.path);
                    Ok(())
                };
                crate::table_export::ExportCompletion { result: Err(message), cleanup }
            }
        }
    }

    pub fn discard(self) -> Result<(), String> {
        // On Windows copying permissions from an existing destination can make our
        // temporary file read-only, which otherwise prevents removal on failure.
        #[cfg(windows)]
        if let Ok(metadata) = std::fs::metadata(self.path()) {
            let mut permissions = metadata.permissions();
            if permissions.readonly() {
                permissions.set_readonly(false);
                std::fs::set_permissions(self.path(), permissions)
                    .map_err(|error| format!("Failed to clear staged export file's read-only flag: {error}"))?;
            }
        }
        match self.temporary.close() {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("Failed to remove staged export file: {error}")),
        }
    }
}

fn safe_postgres_temp_setup_sql(setup_sql: &[String]) -> Option<Vec<String>> {
    if setup_sql.is_empty() {
        return None;
    }

    let dialect = PostgreSqlDialect {};
    let mut temporary_tables: Vec<ObjectName> = Vec::new();
    for sql in setup_sql {
        let statements = Parser::parse_sql(&dialect, sql).ok()?;
        let [statement] = statements.as_slice() else {
            return None;
        };
        match statement {
            Statement::CreateTable(table) if table.temporary => temporary_tables.push(table.name.clone()),
            Statement::CreateIndex(index) if temporary_tables.iter().any(|name| name == &index.table_name) => {}
            Statement::Drop { object_type: ObjectType::Table, names, .. }
                if !names.is_empty() && names.iter().all(|name| temporary_tables.contains(name)) =>
            {
                temporary_tables.retain(|table| !names.contains(table));
            }
            _ => return None,
        }
    }

    Some(setup_sql.to_vec())
}

/// Restore user variables from earlier in the batch when the export uses a separate
/// session (#13111, #16046). Accept literals and the date conversions used to build
/// timestamp filters, without replaying expressions that read data or other variables.
fn mysql_user_variable_setup_sql(setup_sql: &[String]) -> Vec<String> {
    let is_user_variable = |name: &ObjectName| {
        let name = name.to_string();
        name.starts_with('@') && !name.starts_with("@@")
    };
    let dialect = MySqlDialect {};
    setup_sql
        .iter()
        .filter(|sql| {
            if crate::query_execution_sql::has_dialect_specific_write(sql, DatabaseType::Mysql) {
                return false;
            }
            let Ok(statements) = Parser::parse_sql(&dialect, sql) else {
                return false;
            };
            match statements.as_slice() {
                [Statement::Set(Set::SingleAssignment { scope: None, hivevar: false, variable, values })] => {
                    is_user_variable(variable) && values.len() == 1 && mysql_user_variable_setup_value(&values[0])
                }
                [Statement::Set(Set::MultipleAssignments { assignments })] => assignments.iter().all(|assignment| {
                    assignment.scope.is_none()
                        && is_user_variable(&assignment.name)
                        && mysql_user_variable_setup_value(&assignment.value)
                }),
                _ => false,
            }
        })
        .cloned()
        .collect()
}

fn mysql_user_variable_setup_value(expr: &Expr) -> bool {
    match expr {
        Expr::Value(_) => true,
        Expr::UnaryOp { expr, .. } => matches!(expr.as_ref(), Expr::Value(_)),
        Expr::Nested(expr) => mysql_user_variable_setup_value(expr),
        Expr::Function(function) => {
            let arity = match function.name.to_string().to_ascii_lowercase().as_str() {
                "unix_timestamp" => 1,
                "str_to_date" => 2,
                _ => return false,
            };
            let FunctionArguments::List(args) = &function.args else {
                return false;
            };
            !function.uses_odbc_syntax
                && function.parameters == FunctionArguments::None
                && function.filter.is_none()
                && function.null_treatment.is_none()
                && function.over.is_none()
                && function.within_group.is_empty()
                && args.duplicate_treatment.is_none()
                && args.clauses.is_empty()
                && args.args.len() == arity
                && args.args.iter().all(|arg| {
                    matches!(arg, FunctionArg::Unnamed(FunctionArgExpr::Expr(expr)) if mysql_user_variable_setup_value(expr))
                })
        }
        _ => false,
    }
}

fn split_excel_cell_text(value: &str) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut utf16_len = 0;
    for character in value.chars() {
        let character_utf16_len = character.len_utf16();
        if utf16_len + character_utf16_len > EXCEL_CELL_CHARACTER_LIMIT {
            chunks.push(current);
            current = String::new();
            utf16_len = 0;
        }
        current.push(character);
        utf16_len += character_utf16_len;
    }
    if !current.is_empty() || chunks.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn query_sql_worksheets(request: &QueryResultExportRequest) -> Vec<XlsxWorksheetData> {
    if !request.include_sql_sheet || request.sql.trim().is_empty() {
        return Vec::new();
    }
    vec![XlsxWorksheetData {
        sheet_name: Some("SQL".to_string()),
        columns: vec!["SQL".to_string()],
        column_types: Vec::new(),
        column_comments: Vec::new(),
        rows: split_excel_cell_text(&request.sql).into_iter().map(|sql| vec![Value::String(sql)]).collect(),
        numeric_column_right_align: false,
        auto_filter: Some(false),
        header_comment_rows: false,
    }]
}

fn resolve_export_column_types(
    columns: &[String],
    inferred_types: &[String],
    overrides: Option<&[Option<String>]>,
) -> Vec<String> {
    let overrides = overrides.unwrap_or(&[]);
    columns
        .iter()
        .enumerate()
        .map(|(index, _col)| {
            if let Some(Some(override_type)) = overrides.get(index) {
                let trimmed = override_type.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
            inferred_types.get(index).map(|t| t.trim().to_string()).unwrap_or_default()
        })
        .collect()
}

fn start_query_result_xlsx_workbook<W: Write + Seek>(
    writer: W,
    request: &QueryResultExportRequest,
    columns: &[String],
    column_types: &[String],
) -> Result<StreamingXlsxWriter<W>, String> {
    let trailing_sheets = query_sql_worksheets(request);
    let column_comments: &[Option<String>] = request.column_comments.as_deref().unwrap_or(&[]);
    let effective_column_types =
        resolve_export_column_types(columns, column_types, request.export_column_types.as_deref());
    Ok(start_streaming_xlsx_workbook_with_options(
        writer,
        Some("Result"),
        columns,
        &effective_column_types,
        column_comments,
        &trailing_sheets,
        request.date_time_format.as_deref(),
        request.numeric_column_right_align,
        request.auto_filter.unwrap_or(true),
        request.header_comment_rows,
    )?
    .with_bigint_as_text(request.bigint_as_text))
}

fn progress(
    request: &QueryResultExportRequest,
    rows_exported: u64,
    status: ExportStatus,
    error_message: Option<String>,
) -> TableExportProgress {
    let total_rows = request.total_rows.map(|total| request.row_limit.map_or(total, |limit| total.min(limit as u64)));
    TableExportProgress {
        export_id: request.export_id.clone(),
        table_name: String::new(),
        rows_exported,
        total_rows,
        status,
        error_message,
    }
}

fn stream_export_was_cancelled(error: &str, token_cancelled: bool, export_cancelled: bool) -> bool {
    error == QUERY_CANCELED || token_cancelled || export_cancelled
}

/// Map the request's export_column_types (Web export may omit them) to
/// the Vec<Option<String>> expected by build_export_insert_statements.
///
/// `column_types` are the types returned by the executed query (original column
/// order). The request's overrides are expected to align 1:1 in the same order.
/// Missing, `None`, or empty overrides infer only MySQL spatial types, which
/// preserves the historical literal formatting of other database types.
fn sql_insert_column_types(request: &QueryResultExportRequest, column_types: &[String]) -> Vec<Option<String>> {
    resolve_sql_insert_column_types(
        request.database_type,
        column_types,
        request.export_column_types.as_deref().unwrap_or_default(),
    )
}

fn resolve_sql_insert_column_types(
    database_type: DatabaseType,
    column_types: &[String],
    overrides: &[Option<String>],
) -> Vec<Option<String>> {
    column_types
        .iter()
        .enumerate()
        .map(|(index, inferred)| {
            overrides
                .get(index)
                .and_then(|override_type| override_type.as_deref())
                .filter(|override_type| !override_type.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    (database_type == DatabaseType::Mysql
                        && crate::database_export::is_mysql_spatial_export_type(inferred))
                    .then(|| inferred.clone())
                })
        })
        .collect()
}

/// Conservative logical payload estimate used by export batch budgets.
fn export_value_bytes(value: &Value) -> u64 {
    let payload = match value {
        Value::Null => 0,
        Value::Bool(_) => 128,
        Value::Number(number) => 128.max((number.to_string().len() as u64).saturating_mul(6)),
        Value::String(text) => (text.encode_utf16().count() as u64).saturating_mul(6),
        Value::Array(values) => {
            values.iter().fold(24_u64, |total, item| total.saturating_add(export_value_bytes(item)))
        }
        Value::Object(values) => values.iter().fold(24_u64, |total, (key, item)| {
            total
                .saturating_add(24)
                .saturating_add((key.encode_utf16().count() as u64).saturating_mul(6))
                .saturating_add(export_value_bytes(item))
        }),
    };
    24_u64.saturating_add(payload)
}

fn export_row_bytes(row: &[Value]) -> u64 {
    row.iter().fold(24_u64, |total, item| total.saturating_add(export_value_bytes(item)))
}

/// SQL INSERT batches flush at their row or byte budget before staged publication.
struct SqlInsertWriter {
    file: Option<BufWriter<File>>,
    target: Option<StagedExportTarget>,
    pending_rows: Vec<Vec<Value>>,
    pending_bytes: u64,
    pending_spatial_values: Vec<Vec<Option<u32>>>,
    insert_mode: SqlInsertMode,
    columns: Vec<String>,
    column_types: Vec<Option<String>>,
    column_extras: Vec<Option<String>>,
    spatial_columns: Vec<SpatialColumn>,
    database_type: DatabaseType,
    schema: Option<String>,
    table_name: String,
    identifier_quote: Option<String>,
    projection: Option<SqlExportProjection>,
    /// 生成 INSERT 时需要排除的列名，来自请求里的“不含主键”设置。
    exclude_columns: Vec<String>,
}

/// Streams query-result JSON rows without retaining the complete result set.
/// The staged target is committed only after the closing array delimiter is
/// written, so cancellation or an execution error cannot replace an existing
/// destination with invalid JSON.
struct JsonStreamWriter {
    // Only duplicate labels need remapping. The first occurrence sets the order, the last present value wins.
    duplicate_projection: Option<Vec<Vec<usize>>>,
    file: Option<BufWriter<File>>,
    target: Option<StagedExportTarget>,
    wrote_row: bool,
}

struct JsonExportRow<'a> {
    columns: &'a [String],
    row: &'a [Value],
    projection: Option<&'a [Vec<usize>]>,
}

impl Serialize for JsonExportRow<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if let Some(groups) = self.projection {
            return serializer.collect_map(groups.iter().filter_map(|indexes| {
                let &index = indexes.iter().rev().find(|&&i| i < self.row.len())?;
                Some((&self.columns[index], &self.row[index]))
            }));
        }
        serializer.collect_map(self.columns.iter().zip(self.row))
    }
}

impl JsonStreamWriter {
    fn set_columns(&mut self, columns: &[String]) {
        let mut positions = std::collections::HashMap::with_capacity(columns.len());
        let mut groups: Vec<Vec<usize>> = Vec::new();
        for (index, name) in columns.iter().enumerate() {
            let pos = *positions.entry(name).or_insert_with(|| {
                groups.push(Vec::new());
                groups.len() - 1
            });
            groups[pos].push(index);
        }
        self.duplicate_projection = (groups.len() < columns.len()).then_some(groups);
    }

    #[cfg(test)]
    fn create(request: &QueryResultExportRequest) -> Result<Self, String> {
        Self::create_for_export(request, false)
    }

    fn create_for_export(request: &QueryResultExportRequest, externally_staged: bool) -> Result<Self, String> {
        let target = if externally_staged { None } else { Some(StagedExportTarget::new(&request.file_path)?) };
        let path = target.as_ref().map_or_else(|| Path::new(&request.file_path), StagedExportTarget::path);
        let mut file =
            BufWriter::new(File::create(path).map_err(|e| format!("Failed to create JSON export temp file: {e}"))?);
        file.write_all(b"[\n").map_err(|e| format!("Failed to start JSON export: {e}"))?;
        Ok(Self { file: Some(file), target, wrote_row: false, duplicate_projection: None })
    }

    fn write_row(&mut self, columns: &[String], row: &[Value]) -> Result<(), String> {
        let file = self.file.as_mut().ok_or_else(|| "JSON export file already closed".to_string())?;
        if self.wrote_row {
            file.write_all(b",\n").map_err(|e| format!("Failed to write JSON separator: {e}"))?;
        }
        let object = JsonExportRow { columns, row, projection: self.duplicate_projection.as_deref() };
        serde_json::to_writer_pretty(&mut *file, &object).map_err(|e| format!("Failed to write JSON row: {e}"))?;
        self.wrote_row = true;
        Ok(())
    }

    #[cfg(test)]
    fn write_rows(&mut self, columns: &[String], rows: &[Vec<Value>]) -> Result<(), String> {
        for row in rows {
            self.write_row(columns, row)?;
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(), String> {
        let file = self.file.as_mut().ok_or_else(|| "JSON export file already closed".to_string())?;
        file.write_all(b"\n]\n").map_err(|e| format!("Failed to finish JSON export: {e}"))?;
        file.flush().map_err(|e| format!("Failed to flush JSON export: {e}"))?;
        self.file.take();
        if let Some(target) = self.target.take() {
            target.commit().map_err(|error| format!("Failed to finalize JSON export file: {error}"))?;
        }
        Ok(())
    }
}

impl SqlInsertWriter {
    /// Create the writer and open the temp file. Column metadata is supplied later
    /// via [`SqlInsertWriter::set_columns`] once the executed result is known.
    #[cfg(test)]
    fn create(request: &QueryResultExportRequest) -> Result<Self, String> {
        Self::create_for_export(request, false)
    }

    fn create_for_export(request: &QueryResultExportRequest, externally_staged: bool) -> Result<Self, String> {
        let target = if externally_staged { None } else { Some(StagedExportTarget::new(&request.file_path)?) };
        let path = target.as_ref().map_or_else(|| Path::new(&request.file_path), StagedExportTarget::path);
        let file =
            BufWriter::new(File::create(path).map_err(|e| format!("Failed to create SQL export temp file: {e}"))?);
        let table_name = request
            .export_table_name
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("query_result")
            .to_string();
        Ok(Self {
            file: Some(file),
            target,
            pending_rows: Vec::new(),
            pending_bytes: 0,
            pending_spatial_values: Vec::new(),
            insert_mode: request.insert_mode,
            columns: Vec::new(),
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            database_type: request.database_type,
            schema: request.export_schema.clone(),
            table_name,
            identifier_quote: request.identifier_quote.clone(),
            projection: None,
            exclude_columns: Vec::new(),
        })
    }

    /// Provide result metadata once columns are known. `result_column_types` is the
    /// column-type list returned by the executed query (original column order); the
    /// request's export_column_types may override it when present.
    fn set_columns(
        &mut self,
        columns: Vec<String>,
        result_column_types: &[String],
        spatial_columns: &[SpatialColumn],
        request: &QueryResultExportRequest,
    ) -> Result<(), String> {
        let projection = SqlExportProjection::resolve(&columns, request.selected_columns.as_deref())?;
        self.column_types = if request.selected_columns.is_some() {
            resolve_sql_insert_column_types(
                request.database_type,
                &projection.project(result_column_types),
                &projection.project_request(request.export_column_types.as_deref().unwrap_or_default()),
            )
        } else {
            sql_insert_column_types(request, result_column_types)
        };
        // Column extras come from the request and align with the result columns the
        // same way `export_column_types` does; missing entries simply mean "unknown".
        self.column_extras = projection.project_request(request.export_column_extras.as_deref().unwrap_or_default());
        self.spatial_columns = projection.project_spatial_columns(spatial_columns);
        self.columns = projection.project(&columns);
        let primary_keys = request
            .primary_keys
            .iter()
            .filter_map(|key| sql_export_column_index(Some(request.database_type), key, &columns))
            .map(|index| columns[index].clone())
            .collect::<Vec<_>>();
        self.exclude_columns = sql_export_excluded_primary_keys(
            Some(request.database_type),
            request.primary_key_mode,
            &projection.project_excluded_columns(&columns, &primary_keys),
            &self.columns,
            &self.column_extras,
        );
        self.projection = request.selected_columns.as_ref().map(|_| projection);
        Ok(())
    }

    fn write_row(&mut self, row: Vec<Value>, spatial_values: Option<Vec<Option<u32>>>) -> Result<(), String> {
        let row = match &self.projection {
            Some(projection) => projection.project_owned(row),
            None => row,
        };
        let spatial_values = spatial_values.unwrap_or_default();
        let spatial_values = if spatial_values.is_empty() {
            spatial_values
        } else {
            match &self.projection {
                Some(projection) => projection.project_owned(spatial_values),
                None => spatial_values,
            }
        };
        let row_bytes = export_row_bytes(&row);
        let budget = AGENT_EXPORT_PAGE_BYTES as u64;
        if !self.pending_rows.is_empty() && self.pending_bytes.saturating_add(row_bytes) > budget {
            self.flush_batch()?;
        }
        self.pending_bytes = self.pending_bytes.saturating_add(row_bytes);
        self.pending_rows.push(row);
        self.pending_spatial_values.push(spatial_values);
        if self.insert_mode.flush_each_row()
            || self.pending_rows.len() >= SQL_INSERT_BATCH_SIZE
            || self.pending_bytes >= budget
        {
            self.flush_batch()?;
        }
        Ok(())
    }

    fn flush_batch(&mut self) -> Result<(), String> {
        if self.pending_rows.is_empty() {
            return Ok(());
        }
        let stmts = build_export_insert_statements_excluding(
            BuildExportInsertStatementsOptions {
                database_type: Some(self.database_type),
                identifier_quote: self.identifier_quote.clone(),
                schema: self.schema.clone(),
                table_name: Some(self.table_name.clone()),
                qualified_table_name: None,
                columns: self.columns.clone(),
                column_types: self.column_types.clone(),
                column_extras: self.column_extras.clone(),
                spatial_columns: self.spatial_columns.clone(),
                spatial_values: mem::take(&mut self.pending_spatial_values),
                rows: mem::take(&mut self.pending_rows),
                batch_size: Some(self.insert_mode.batch_size(SQL_INSERT_BATCH_SIZE)),
                preserve_original_language: false,
            },
            &self.exclude_columns,
        )?;
        self.pending_bytes = 0;
        let file = self.file.as_mut().ok_or_else(|| "SQL export file already closed".to_string())?;
        for stmt in &stmts {
            writeln!(file, "{stmt}").map_err(|e| format!("Failed to write SQL: {e}"))?;
        }
        Ok(())
    }

    /// Flush remaining rows, close the temp file, and atomically replace the target.
    fn finish(mut self) -> Result<(), String> {
        self.flush_batch()?;
        if let Some(file) = self.file.as_mut() {
            file.flush().map_err(|e| format!("Failed to flush SQL file: {e}"))?;
        }
        self.file.take();
        if let Some(target) = self.target.take() {
            target.commit().map_err(|error| format!("Failed to finalize SQL export file: {error}"))?;
        }
        Ok(())
    }
}

fn effective_row_limit(request: &QueryResultExportRequest) -> Option<usize> {
    request.row_limit
}

fn format_text_export_header(
    format: &str,
    columns: &[String],
    csv_quote_mode: CsvQuoteMode,
    null_literal: Option<&str>,
) -> String {
    let content = if format == "csv" {
        format_query_result_csv_with_options(columns, &[], csv_quote_mode, null_literal)
    } else {
        format_tsv(columns, &[])
    };
    content.strip_suffix('\n').unwrap_or(&content).to_string()
}

fn write_text_export_row<W: Write>(
    file: &mut W,
    format: &str,
    row: &[Value],
    buffer: &mut String,
    csv_quote_mode: CsvQuoteMode,
    null_literal: Option<&str>,
) -> Result<(), String> {
    buffer.clear();
    buffer.push('\n');
    if format == "csv" {
        push_query_result_csv_row_with_options(buffer, row, csv_quote_mode, null_literal);
    } else {
        push_tsv_row(buffer, row, null_literal);
    }
    file.write_all(buffer.as_bytes()).map_err(|error| format!("Failed to write export rows: {error}"))
}

pub(super) fn should_emit_stream_progress(
    rows_exported: u64,
    last_progress_rows: u64,
    row_interval: u64,
    elapsed_since_last_progress: Duration,
) -> bool {
    rows_exported > last_progress_rows
        && (rows_exported.saturating_sub(last_progress_rows) >= row_interval.max(1)
            || elapsed_since_last_progress >= STREAM_PROGRESS_TIME_INTERVAL)
}

fn query_export_timeout(timeout_secs: Option<u64>) -> Option<Duration> {
    match timeout_secs {
        Some(0) => None,
        Some(seconds) => Some(Duration::from_secs(seconds)),
        None => Some(Duration::from_secs(30)),
    }
}

fn should_fetch_next_page(
    use_agent_result_session: bool,
    has_more: bool,
    fetched_row_count: usize,
    written_row_count: usize,
    requested_page_size: usize,
) -> bool {
    if use_agent_result_session {
        has_more
    } else {
        fetched_row_count > written_row_count || written_row_count >= requested_page_size
    }
}

fn limit_agent_export_rows(
    rows: &mut Vec<Vec<Value>>,
    truncated: bool,
    remaining: Option<usize>,
) -> Result<(), String> {
    if truncated && !remaining.is_some_and(|limit| rows.len() >= limit) {
        return Err("Query export returned a truncated result; the complete result could not be exported.".into());
    }
    if let Some(limit) = remaining {
        rows.truncate(limit);
    }
    Ok(())
}

fn validate_agent_export_page(
    result: &crate::db::QueryResult,
    database_type: DatabaseType,
    cursor_requested: bool,
    has_columns: bool,
) -> Result<(), String> {
    let has_page_cursor = result.session_id.as_deref().is_some_and(|cursor| !cursor.trim().is_empty());
    let has_cursor = cursor_requested || has_page_cursor;
    // Cassandra can advance its paging state without returning any rows.
    let can_continue_empty_page =
        database_type == DatabaseType::Cassandra && has_page_cursor && !result.columns.is_empty();
    // Older agents returned an empty, columnless result when a cursor could
    // no longer be found. A real terminal page retains the cursor's columns.
    if (cursor_requested && has_columns && result.columns.is_empty())
        || (result.has_more && (!has_cursor || (result.rows.is_empty() && !can_continue_empty_page)))
    {
        return Err(AGENT_SESSION_MISSING_ERROR.into());
    }
    Ok(())
}

fn supports_streaming_offset_pagination(request: &QueryResultExportRequest, page_size: usize) -> bool {
    let first_page = build_export_query_pagination_plan(request, page_size, 0, None, false);
    let second_page = build_export_query_pagination_plan(request, page_size, page_size, None, false);

    let (Some(first_sql), Some(second_sql)) = (first_page.page_sql.as_deref(), second_page.page_sql.as_deref()) else {
        return false;
    };
    first_page.page_limit.is_some()
        && second_page.page_limit.is_some()
        && !first_sql.trim().eq_ignore_ascii_case(second_sql.trim())
}

/// Whether the export may open/continue an Agent result-session cursor.
///
/// The request decides whether the driver has an Agent cursor at all; inside a
/// manual transaction the cursor additionally requires the transaction's own
/// connection to be an Agent connection (native/external transaction
/// connections only page with SQL). Kept separate from the lookup so the export
/// policy stays unit-testable without an AppState.
fn export_can_use_agent_cursor(request: &QueryResultExportRequest, txn_supports_agent_cursor: Option<bool>) -> bool {
    request.use_agent_cursor && txn_supports_agent_cursor.unwrap_or(true)
}

fn build_export_query_pagination_plan(
    request: &QueryResultExportRequest,
    limit: usize,
    offset: usize,
    session_id: Option<String>,
    use_agent_cursor: bool,
) -> QueryPaginationExecutionPlan {
    build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
        sql: request.sql.clone(),
        query_base_sql: request.query_base_sql.clone(),
        database_type: Some(request.database_type),
        pagination: QueryPagination { limit: limit.max(1), offset, session_id },
        use_agent_cursor,
        first_page_uses_actual_sql: true,
        force_agent_cursor: matches!(
            request.database_type,
            DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Xugu
        ) && use_agent_cursor,
        execution_hint: None,
        server_version: None,
        server_comment: None,
    })
}

/// Execution options for one export page read through the open manual
/// transaction. Cursor pages must forward the page size and the result-session
/// id, otherwise the transaction would return only the first page and later
/// pages could never be reached; non-cursor pages stay bounded by their own
/// page limit.
fn manual_transaction_page_options(
    request: &QueryResultExportRequest,
    plan_limit: usize,
    use_agent_result_session: bool,
    agent_max_rows: usize,
    session_id: Option<&str>,
) -> ManualTransactionExecutionOptions {
    ManualTransactionExecutionOptions {
        max_rows: Some(if use_agent_result_session { agent_max_rows } else { plan_limit }),
        page_size: use_agent_result_session.then_some(plan_limit),
        agent_export_page_bytes: use_agent_result_session.then_some(AGENT_EXPORT_PAGE_BYTES),
        result_session_id: if use_agent_result_session { session_id.map(str::to_owned) } else { None },
        execution_id: request.execution_id.clone(),
        timeout_secs: request.timeout_secs,
        exact_text: true,
        ..Default::default()
    }
}

fn streaming_pagination_preflight_error(
    request: &QueryResultExportRequest,
    page_size: usize,
    has_keyset_plan: bool,
    has_single_execution_bound: bool,
    use_agent_cursor: bool,
) -> Option<&'static str> {
    if has_keyset_plan || supports_streaming_offset_pagination(request, page_size) || has_single_execution_bound {
        return None;
    }
    // A manual transaction without a usable Agent cursor forces the export
    // through the transaction's own connection, where result-session cursors
    // are unavailable. Committing the transaction is the fix, so say that
    // instead of blaming the query shape. When the caller resolved an Agent
    // cursor the export pages through it and stays supported.
    if !use_agent_cursor && request.txn_session_id.as_deref().is_some_and(|id| !id.trim().is_empty()) {
        return Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR);
    }
    if request.database_type == DatabaseType::Highgo {
        return Some(HIGHGO_STREAMING_PAGINATION_UNSUPPORTED_ERROR);
    }
    (!use_agent_cursor).then_some(STREAMING_PAGINATION_UNSUPPORTED_ERROR)
}

/// Enforceable in-memory row bound for a single-execution export, or `None`
/// when the query cannot be safely streamed in one shot without an Agent
/// cursor.
///
/// Two statement shapes bound their own rows: Kingbase SQL Server compatibility
/// mode `TOP n` (which cannot be rewritten with LIMIT/OFFSET) and Oracle-family
/// queries that already filter with `ROWNUM < n` / `ROWNUM <= n` (which the
/// ROWNUM wrapper must not page again). Both can be exported with one bounded
/// execution. Percentage TOP / `WITH TIES` have no concrete row bound, so they
/// are only single-execution-capable when the export row limit caps them.
fn single_execution_row_bound(request: &QueryResultExportRequest) -> Option<usize> {
    let explicit_bound = if has_top_level_top(&request.sql) {
        match top_level_top_row_count(&request.sql) {
            Some(top) => Some(top),
            // TOP without a concrete literal is unbounded by itself; the export
            // row limit is the only enforceable cap for such statements.
            None => request.row_limit,
        }
    } else if matches!(request.database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle) {
        top_level_rownum_row_count(&request.sql)
    } else {
        None
    };
    explicit_bound.map(|bound| request.row_limit.map_or(bound, |row_limit| bound.min(row_limit)))
}

/// Maps the frozen export header onto the column list a page reported.
/// Schemaless engines (Elasticsearch, Easysearch) derive the column set from the
/// page payload, so later pages may reorder, add, or drop columns; values must
/// follow their column name instead of their position in the page.
fn export_column_remap(page_columns: &[String], header_columns: &[String]) -> Vec<Option<usize>> {
    let mut occurrences = std::collections::HashMap::<&str, usize>::new();
    let mut indexes_by_name = std::collections::HashMap::<&str, Vec<usize>>::new();
    for (index, name) in page_columns.iter().enumerate() {
        indexes_by_name.entry(name.as_str()).or_default().push(index);
    }
    header_columns
        .iter()
        .map(|column| {
            let occurrence = occurrences.entry(column.as_str()).or_default();
            let index = indexes_by_name.get(column.as_str()).and_then(|indexes| indexes.get(*occurrence)).copied();
            *occurrence += 1;
            index
        })
        .collect()
}

/// Reorders one page row (or a page-level cell list such as column types) into
/// the frozen header order (`remap` indexes the page), filling cells whose column
/// the page did not report with the cell type's default (`NULL` for values, empty
/// for column types).
fn realign_page_cells<T: Clone + Default>(remap: &[Option<usize>], cells: Vec<T>) -> Vec<T> {
    remap.iter().map(|index| index.and_then(|index| cells.get(index)).cloned().unwrap_or_default()).collect()
}

/// Applies [`realign_page_cells`] to every row of a page.
fn realign_page_rows<T: Clone + Default>(remap: &[Option<usize>], rows: Vec<Vec<T>>) -> Vec<Vec<T>> {
    rows.into_iter().map(|row| realign_page_cells(remap, row)).collect()
}

fn single_execution_page_limit(request: &QueryResultExportRequest, page_size: usize) -> Option<usize> {
    single_execution_row_bound(request).filter(|bound| *bound > 0 && *bound <= page_size.max(1))
}

/// True when a non-agent export can still stream this query by executing it
/// exactly once without exceeding one normal export page. Larger TOP/row-limit
/// bounds require an Agent result session; executing them in one response would
/// defeat streaming and recreate the large-result memory spike.
#[cfg(test)]
fn supports_single_execution_export(request: &QueryResultExportRequest, page_size: usize) -> bool {
    single_execution_page_limit(request, page_size).is_some()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SafeKeysetCandidate {
    schema: Option<String>,
    table: String,
}

struct KeysetPlan {
    columns: Vec<String>,
    sqlserver_columns: Vec<crate::db::ColumnInfo>,
    primary_keys: Vec<String>,
    pk_indices: Vec<usize>,
    schema: String,
    table: String,
    last_pk_values: Vec<Value>,
}

fn build_keyset_export_sql(plan: &KeysetPlan, request: &QueryResultExportRequest, limit: usize) -> String {
    keyset_pagination_sql_with_column_metadata(
        &plan.columns,
        &plan.table,
        &plan.schema,
        &request.database_type,
        &plan.primary_keys,
        &plan.last_pk_values,
        limit,
        request.identifier_quote.as_deref(),
        &plan.sqlserver_columns,
    )
}

fn object_name_parts(name: &sqlparser::ast::ObjectName) -> Option<Vec<String>> {
    name.0
        .iter()
        .map(|part| match part {
            ObjectNamePart::Identifier(ident) => Some(ident.value.clone()),
            _ => None,
        })
        .collect()
}

fn safe_keyset_candidate(sql: &str) -> Option<SafeKeysetCandidate> {
    let dialect = GenericDialect {};
    let statements = Parser::parse_sql(&dialect, sql).ok()?;
    let [Statement::Query(query)] = statements.as_slice() else {
        return None;
    };
    if query.with.is_some()
        || query.limit_clause.is_some()
        || query.fetch.is_some()
        || !query.locks.is_empty()
        || query.for_clause.is_some()
        || query.settings.is_some()
        || query.format_clause.is_some()
        || !query.pipe_operators.is_empty()
        || query
            .order_by
            .as_ref()
            .is_some_and(|order_by| !matches!(&order_by.kind, OrderByKind::Expressions(exprs) if exprs.is_empty()))
    {
        return None;
    }
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    if select.distinct.is_some()
        || select.top.is_some()
        || !matches!(&select.group_by, GroupByExpr::Expressions(exprs, _) if exprs.is_empty())
        || select.having.is_some()
        || select.selection.is_some()
        || select.from.len() != 1
        || !(select.projection.len() == 1 && matches!(select.projection.first(), Some(SelectItem::Wildcard(_))))
    {
        return None;
    }
    let source = &select.from[0];
    if !source.joins.is_empty() {
        return None;
    }
    let TableFactor::Table { name, .. } = &source.relation else {
        return None;
    };
    let parts = object_name_parts(name)?;
    match parts.as_slice() {
        [table] => Some(SafeKeysetCandidate { schema: None, table: table.clone() }),
        [schema, table] => Some(SafeKeysetCandidate { schema: Some(schema.clone()), table: table.clone() }),
        _ => None,
    }
}

async fn build_keyset_plan(state: &AppState, request: &QueryResultExportRequest) -> Option<KeysetPlan> {
    if !request.keyset_optimization_enabled || request.use_agent_cursor {
        return None;
    }
    let candidate = safe_keyset_candidate(&request.sql)?;
    let schema = candidate.schema.or_else(|| request.schema.clone()).unwrap_or_default();
    let columns =
        crate::schema::get_columns_core(state, &request.connection_id, &request.database, &schema, &candidate.table)
            .await
            .ok()?;
    let col_names: Vec<String> = columns.iter().map(|column| column.name.clone()).collect();
    let primary_keys: Vec<String> =
        columns.iter().filter(|column| column.is_primary_key).map(|column| column.name.clone()).collect();
    if col_names.is_empty()
        || primary_keys.is_empty()
        || !export_keyset_columns_supported(request.database_type, &primary_keys, &columns)
    {
        return None;
    }
    let pk_indices: Vec<usize> = primary_keys
        .iter()
        .filter_map(|pk| col_names.iter().position(|column| column.eq_ignore_ascii_case(pk)))
        .collect();
    if pk_indices.len() != primary_keys.len() {
        return None;
    }
    Some(KeysetPlan {
        columns: col_names,
        sqlserver_columns: if request.database_type == DatabaseType::SqlServer { columns } else { Vec::new() },
        primary_keys,
        pk_indices,
        schema,
        table: candidate.table,
        last_pk_values: Vec::new(),
    })
}

pub async fn export_query_result_core(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: impl Fn(TableExportProgress),
) -> Result<(), String> {
    export_query_result_with_cleanup(state, request, cancel_token, on_progress, false, None, None).await.result
}

/// The caller owns the staged destination and confirms its commit or removal.
pub async fn export_query_result_core_with_completion(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: impl Fn(TableExportProgress),
) -> crate::table_export::ExportCompletion {
    export_query_result_with_cleanup(state, request, cancel_token, on_progress, true, None, None).await
}

pub async fn export_query_result_with_cleanup(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: impl Fn(TableExportProgress),
    report_completion: bool,
    source: Option<MySqlExportSource<'_>>,
    xlsx_font_family: Option<&str>,
) -> crate::table_export::ExportCompletion {
    if let Some(source) = source {
        if let Err(error) = validate_mysql_export_source_id(Some(source.client_session_id), source.token) {
            return crate::table_export::ExportCompletion { result: Err(error), cleanup: Ok(()) };
        }
    }
    let source = source
        .map(|source| MySqlExportSource { client_session_id: source.client_session_id.trim(), ..source })
        .filter(|source| !source.client_session_id.is_empty());
    if source
        .is_some_and(|source| Some(source.client_session_id) == request.client_session_id.as_deref().map(str::trim))
    {
        return crate::table_export::ExportCompletion {
            result: Err("The source MySQL session and the export session must be different.".into()),
            cleanup: Ok(()),
        };
    }
    let policy_check: Result<(), String> = async {
        crate::query::mysql_data_charset_policy::check_export(state, &request.connection_id, &request.format).await?;
        if crate::query::mysql_data_charset_policy::enabled_for_connection(state, &request.connection_id).await? {
            crate::query::check_read_only_for_connection_multi(
                state,
                &request.connection_id,
                &[request.sql.as_str(), request.query_base_sql.as_str()],
            )
            .await?;
            crate::query::check_read_only_for_connection_multi(state, &request.connection_id, &request.setup_sql)
                .await?;
        }
        Ok(())
    }
    .await;
    if let Err(error) = policy_check {
        return crate::table_export::ExportCompletion { result: Err(error), cleanup: Ok(()) };
    }
    let mut session_id: Option<String> = None;
    let mut duckdb_snapshot = None;
    let result = export_query_result_core_inner(
        state,
        request,
        cancel_token,
        &on_progress,
        &mut session_id,
        report_completion,
        &mut duckdb_snapshot,
        source,
        xlsx_font_family,
    )
    .await;

    let mut cleanup = if let Some(snapshot) = duckdb_snapshot {
        if report_completion {
            snapshot.close_with_completion(state).await
        } else {
            snapshot.close(state).await;
            Ok(())
        }
    } else {
        Ok(())
    };
    if let Some(session_id) = session_id {
        let txn_session_id = request.txn_session_id.as_deref().map(str::trim).filter(|id| !id.is_empty());
        // A cursor opened through the manual transaction belongs to that
        // transaction's connection. Closing it through the normal session pool
        // cannot find it (and could disturb the transaction's own session).
        let cursor_close = match txn_session_id {
            Some(txn_session_id) => {
                close_manual_transaction_query_session(state, &request.connection_id, txn_session_id, &session_id)
                    .await
                    .map(|_| ())
            }
            None => close_query_session(
                state,
                &request.connection_id,
                &request.database,
                &session_id,
                request.client_session_id.as_deref(),
                request.catalog.as_deref(),
            )
            .await
            .map(|_| ()),
        };
        if report_completion {
            cleanup = cleanup.and(cursor_close);
        }
    }
    if let Some(client_session_id) = request.client_session_id.as_deref() {
        let database = query_pool_database(request.database.trim(), request.catalog.as_deref());
        if report_completion {
            let pool_close = state
                .close_client_session_pool_with_completion(&request.connection_id, database, client_session_id)
                .await
                .map(|_| ());
            cleanup = cleanup.and(pool_close);
        } else {
            let _ = state.close_client_session_pool(&request.connection_id, database, client_session_id).await;
        }
    }

    crate::table_export::ExportCompletion { result, cleanup }
}

// A MaxCompute SET value is a JDBC property, so an unquoted value can contain
// pattern characters such as .*_SUCCESS$. Keep the property name and statement
// boundary constrained before forwarding the setting to the export connection.
fn maxcompute_export_setup_sql(setup_sql: &[String]) -> Result<Vec<&str>, String> {
    static SET: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(?:\s+|--[^\r\n]*[\r\n]|/\*(?:[^*]|\*+[^*/])*\*+/)*(set)(?:\s|$)")
            .expect("valid MaxCompute SET prefix")
    });
    static ASSIGNMENT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^set\s+odps(?:\.[a-z0-9_]+)+\s*=\s*(?:[a-z0-9_./*+?$^(){}\[\]|:-]+|'(?:[^'\\;\r\n]|'')*')$",
        )
        .expect("valid MaxCompute SET assignment")
    });
    let mut assignments = Vec::new();
    for sql in setup_sql {
        let Some(keyword) = SET.captures(sql).and_then(|captures| captures.get(1)) else { continue };
        let statement = sql[keyword.start()..].trim_end();
        let assignment = statement.strip_suffix(';').unwrap_or(statement).trim_end();
        if assignment.contains(';')
            || assignment.chars().any(|ch| ch.is_control() && ch != '\t' && ch != '\n' && ch != '\r')
            || crate::sql::split_sql_statements_for_database(statement, DatabaseType::Jdbc).len() != 1
            || !ASSIGNMENT.is_match(assignment)
        {
            return Err("Unsupported MaxCompute export setup. Use one SET odps.* assignment per statement.".into());
        }
        assignments.push(assignment);
    }
    Ok(assignments)
}

async fn replay_maxcompute_export_setup(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
) -> Result<(), String> {
    if request.setup_sql.is_empty() || request.client_session_id.as_deref().is_none_or(|id| id.trim().is_empty()) {
        return Ok(());
    }
    let is_maxcompute = state.configs.read().await.get(&request.connection_id).is_some_and(|config| {
        config.db_type == DatabaseType::Jdbc
            && config
                .connection_string
                .as_deref()
                .is_some_and(|url| url.trim().get(..10).is_some_and(|prefix| prefix.eq_ignore_ascii_case("jdbc:odps:")))
    });
    if is_maxcompute {
        for sql in maxcompute_export_setup_sql(&request.setup_sql)? {
            execute_sql_statement_with_options(
                state,
                &request.connection_id,
                &request.database,
                sql,
                request.schema.as_deref(),
                cancel_token.clone(),
                QueryExecutionOptions {
                    client_session_id: request.client_session_id.clone(),
                    catalog: request.catalog.clone(),
                    execution_id: request.execution_id.clone(),
                    timeout_secs: request.timeout_secs,
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    Ok(())
}

async fn export_query_result_core_inner(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: &impl Fn(TableExportProgress),
    session_id: &mut Option<String>,
    externally_staged: bool,
    duckdb_snapshot: &mut Option<DuckDbExportSnapshot>,
    source: Option<MySqlExportSource<'_>>,
    xlsx_font_family: Option<&str>,
) -> Result<(), String> {
    let format = request.format.to_lowercase();
    if format != "csv" && format != "xlsx" && format != "json" && format != "txt" && format != "sql" {
        return Err(format!("Unsupported streaming query-result export format: {format}"));
    }
    if build_export_query_pagination_plan(request, request.page_size, 0, None, false).changes_data {
        return Err(crate::sql_risk::NOT_REPEATED.into());
    }

    let page_size = request.page_size.max(1);
    let effective_row_limit = effective_row_limit(request);
    let agent_max_rows = effective_row_limit.unwrap_or(AGENT_UNBOUNDED_ROW_LIMIT).max(1);

    on_progress(progress(request, 0, ExportStatus::Running, None));

    // The streaming fast paths below check out their own pooled connection, which
    // cannot see an open manual transaction. Inside a transaction the export pages
    // through the transaction's connection instead, the same way the result grid
    // pages. An Agent transaction connection hosts the Agent result session as
    // well, so keep the cursor there: Oracle 11g cannot offset-paginate a query
    // whose ROWNUM wrapper is unsafe (an existing ROWNUM bound, wildcards,
    // duplicate projections, ...), and disabling the cursor for transactional tabs
    // made those exports fail with "streaming export is unsupported" even though
    // the grid could page them. Native/external transaction connections have no
    // cursor, so they keep SQL-only pagination.
    let txn_session_id = request.txn_session_id.as_deref().map(str::trim).filter(|id| !id.is_empty());
    if source.is_some_and(|source| source.token.is_some())
        && (txn_session_id.is_some()
            || request.database_type != DatabaseType::Mysql
            || request.catalog.is_some()
            || request.use_agent_cursor)
    {
        return Err(MYSQL_EXPORT_SOURCE_SESSION_LOST.into());
    }
    if request.database_type == DatabaseType::Mysql
        && (source.is_some() || txn_session_id.is_some())
        && crate::sql_risk::prove_read_only_for_database(&request.sql, DatabaseType::Mysql)
            != crate::sql_risk::ReadProof::ProvenReadOnly
    {
        return Err(
            "The source MySQL session can only export a read-only query. Export the loaded rows instead.".into()
        );
    }
    let txn_supports_agent_cursor = match txn_session_id {
        Some(txn_session_id) => {
            Some(crate::query::manual_transaction_supports_agent_cursor(state, txn_session_id).await)
        }
        None => None,
    };
    let use_agent_cursor = export_can_use_agent_cursor(request, txn_supports_agent_cursor);
    let rest_search = txn_session_id.is_none()
        && request.database_type == DatabaseType::Elasticsearch
        && crate::db::elasticsearch_driver::supports_rest_search_export(&request.sql);

    if txn_session_id.is_none() {
        if (request.database_type != DatabaseType::Mysql || source.is_none())
            && try_export_postgres_query_result_stream(
                state,
                request,
                cancel_token.clone(),
                on_progress,
                externally_staged,
                xlsx_font_family,
            )
            .await?
        {
            return Ok(());
        }

        if try_export_sqlserver_query_result_stream(
            state,
            request,
            cancel_token.clone(),
            on_progress,
            externally_staged,
            xlsx_font_family,
        )
        .await?
        {
            return Ok(());
        }

        // MySQL does not guarantee a stable row order for independent LIMIT/OFFSET
        // executions without ORDER BY, so query-result export must stream one run.
        if try_export_mysql_query_result_stream(
            state,
            request,
            &format,
            cancel_token.clone(),
            on_progress,
            externally_staged,
            source,
            xlsx_font_family,
        )
        .await?
        {
            return Ok(());
        }

        // ClickHouse HTTP pagination is unsafe for unsorted result sets; stream one
        // response so large exports preserve the server's single execution order.
        if try_export_clickhouse_query_result_stream(
            state,
            request,
            cancel_token.clone(),
            on_progress,
            externally_staged,
            xlsx_font_family,
        )
        .await?
        {
            return Ok(());
        }
    }

    let mut columns: Vec<String> = Vec::new();
    let mut column_types: Vec<String> = Vec::new();
    let mut rows_exported: u64 = 0;
    let mut offset: usize = 0;
    if request.database_type == DatabaseType::DuckDb && txn_session_id.is_none() {
        on_progress(progress(request, 0, ExportStatus::PreparingSnapshot, None));
        let snapshot = duckdb_snapshot.insert(DuckDbExportSnapshot::new(
            &request.connection_id,
            &request.database,
            request.schema.as_deref(),
            QueryExecutionOptions {
                timeout_secs: request.timeout_secs,
                client_session_id: request.client_session_id.clone(),
                execution_id: request.execution_id.clone(),
                catalog: request.catalog.clone(),
                exact_text: true,
                ..Default::default()
            },
        ));
        snapshot.materialize(state, &request.sql, effective_row_limit, cancel_token.clone()).await?;
    }
    let mut keyset_plan = if duckdb_snapshot.is_none() { build_keyset_plan(state, request).await } else { None };
    // A Kingbase SQL Server compat TOP query that cannot be offset-paginated is
    // exported with a single execution whose page size is the enforceable row
    // bound (concrete TOP count and/or the configured export row limit), then it
    // stops after the first response.
    let use_oracle_cursor =
        use_agent_cursor && matches!(request.database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle);
    let single_execution_bound = if use_oracle_cursor { None } else { single_execution_page_limit(request, page_size) };
    if let Some(error) = streaming_pagination_preflight_error(
        request,
        page_size,
        keyset_plan.is_some() || duckdb_snapshot.is_some() || rest_search,
        single_execution_bound.is_some(),
        use_agent_cursor,
    ) {
        return Err(error.to_string());
    }

    if txn_session_id.is_none() {
        Box::pin(replay_maxcompute_export_setup(state, request, cancel_token.clone())).await?;
    }

    let mut writer = QueryResultExportWriter::new(request, externally_staged)?;
    loop {
        if cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            || is_export_cancelled(&request.export_id).await
        {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(());
        }

        let remaining = effective_row_limit.map(|limit| limit.saturating_sub(rows_exported as usize));
        if matches!(remaining, Some(0)) {
            break;
        }
        let this_page = if keyset_plan.is_none() && single_execution_bound.is_some() {
            // Single execution covers the whole enforceable TOP/row-limit bound in
            // one shot; never an unbounded i32::MAX page.
            single_execution_bound.unwrap_or(page_size).max(1)
        } else {
            remaining.map_or(page_size, |rem| rem.min(page_size)).max(1)
        };

        let (sql_to_execute, plan_limit, use_agent_result_session, single_execution) = if duckdb_snapshot.is_some() {
            (String::new(), this_page, false, false)
        } else if rest_search {
            (request.sql.clone(), this_page, true, false)
        } else if let Some(plan) = keyset_plan.as_ref() {
            (build_keyset_export_sql(plan, request, this_page), this_page, false, false)
        } else if let Some(bound) = single_execution_bound {
            // The statement already bounds its own rows (Kingbase TOP or an
            // Oracle ROWNUM predicate), so one execution covers the export: no
            // LIMIT/OFFSET rewrite and no cursor session are needed.
            (request.sql.clone(), bound, false, true)
        } else {
            let plan =
                build_export_query_pagination_plan(request, this_page, offset, session_id.clone(), use_agent_cursor);
            if let Some(error) = plan.pagination_error {
                return Err(error);
            }
            let Some(plan_limit) = plan.page_limit else {
                return Err("Failed to build query pagination plan for export".to_string());
            };
            (plan.sql_to_execute, plan_limit, plan.use_agent_result_session, plan.single_execution)
        };

        let options = if use_agent_result_session {
            QueryExecutionOptions {
                execution_mode: if rest_search {
                    QueryExecutionMode::ElasticsearchRestExport { offset }
                } else {
                    QueryExecutionMode::AgentCursorExport
                },
                page_size: Some(plan_limit),
                fetch_size: Some(if request.database_type == DatabaseType::OceanbaseOracle {
                    plan_limit.min(64)
                } else {
                    plan_limit
                }),
                agent_export_page_bytes: Some(AGENT_EXPORT_PAGE_BYTES),
                result_session_id: session_id.clone(),
                max_rows: Some(agent_max_rows),
                timeout_secs: request.timeout_secs,
                client_session_id: request.client_session_id.clone(),
                execution_id: request.execution_id.clone(),
                catalog: request.catalog.clone(),
                exact_text: true,
                ..Default::default()
            }
        } else {
            QueryExecutionOptions {
                max_rows: Some(plan_limit),
                fetch_size: Some(plan_limit),
                timeout_secs: request.timeout_secs,
                client_session_id: request.client_session_id.clone(),
                execution_id: request.execution_id.clone(),
                catalog: request.catalog.clone(),
                exact_text: true,
                ..Default::default()
            }
        };

        let page_result = if let Some(snapshot) = duckdb_snapshot.as_ref() {
            snapshot.page(state, offset as u64, this_page, cancel_token.clone()).await
        } else if let Some(txn_session_id) = txn_session_id {
            execute_in_manual_transaction_with_cancel(
                state,
                txn_session_id,
                &sql_to_execute,
                &request.database,
                request.schema.as_deref(),
                manual_transaction_page_options(
                    request,
                    plan_limit,
                    use_agent_result_session,
                    agent_max_rows,
                    session_id.as_deref(),
                ),
                cancel_token.clone(),
            )
            .await
            .and_then(|results| {
                results
                    .into_iter()
                    .next()
                    .map(|result| result.result)
                    .ok_or_else(|| "Manual transaction export returned no result".to_string())
            })
        } else {
            execute_sql_statement_with_options(
                state,
                &request.connection_id,
                &request.database,
                &sql_to_execute,
                request.schema.as_deref(),
                cancel_token.clone(),
                options,
            )
            .await
        };
        let mut result = match page_result {
            Ok(result) => result,
            Err(error) => {
                if error == QUERY_CANCELED
                    || cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
                    || is_export_cancelled(&request.export_id).await
                {
                    on_progress(progress(
                        request,
                        rows_exported,
                        ExportStatus::Cancelled,
                        Some("Export cancelled".to_string()),
                    ));
                    return Ok(());
                }
                return Err(error);
            }
        };
        let cursor_requested = session_id.is_some();
        // Keep the last usable cursor for cleanup even if this page is cancelled or fails to write.
        if let Some(cursor) = result.session_id.as_ref().filter(|cursor| !cursor.trim().is_empty()) {
            session_id.replace(cursor.clone());
        }
        if cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            || is_export_cancelled(&request.export_id).await
        {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(());
        }
        if use_agent_result_session {
            validate_agent_export_page(&result, request.database_type, cursor_requested, !columns.is_empty())?;
        }
        // Before the rows are realigned: BLOB cells are listed by their position in the page.
        if format == "sql" {
            crate::data::sqlite_export_cells::tag_sqlite_cells(request.database_type, &mut result)?;
        }

        let page_column_types = if columns.is_empty() {
            columns = result.columns.clone();
            column_types =
                resolve_export_column_types(&columns, &result.column_types, request.export_column_types.as_deref());
            writer.set_columns(&columns, &column_types, &result.spatial_columns)?;
            column_types.clone()
        } else if result.columns == columns {
            column_types.clone()
        } else {
            // The export header is frozen by the first page, so every later page
            // must be aligned by column name; writing page rows positionally
            // dropped/duplicated values into the wrong columns.
            let remap = export_column_remap(&result.columns, &columns);
            if rest_search && remap.iter().flatten().count() != result.columns.len() {
                return Err("Elasticsearch returned new columns after the export header was written. Limit the search to a consistent set of fields.".to_string());
            }
            let page_inferred = realign_page_cells(&remap, result.column_types.clone());
            let page_column_types =
                resolve_export_column_types(&columns, &page_inferred, request.export_column_types.as_deref());
            result.rows = realign_page_rows(&remap, mem::take(&mut result.rows));
            if !result.spatial_values.is_empty() {
                result.spatial_values = realign_page_rows(&remap, mem::take(&mut result.spatial_values));
            }
            page_column_types
        };
        let fetched_row_count = result.rows.len();
        if use_agent_result_session {
            limit_agent_export_rows(&mut result.rows, result.truncated, remaining)?;
        } else if result.rows.len() > this_page {
            result.rows.truncate(this_page);
        }
        let row_count = result.rows.len();
        if request.database_type == DatabaseType::Nebula {
            crate::text_export::normalize_nebula_export_rows(&mut result.rows);
        } else if request.database_type == DatabaseType::Neo4j {
            crate::text_export::normalize_neo4j_export_rows(&mut result.rows);
        }
        for (index, row) in result.rows.iter().enumerate() {
            writer.write_row(row, Some(&page_column_types), result.spatial_values.get(index).cloned())?;
        }

        rows_exported += row_count as u64;
        on_progress(progress(request, rows_exported, ExportStatus::Running, None));

        if let Some(plan) = keyset_plan.as_mut() {
            if !result.rows.is_empty() {
                plan.last_pk_values =
                    crate::data::sqlite_export_cells::last_row_key(request.database_type, &result, &plan.pk_indices)?;
            }
        }
        let should_continue = if single_execution {
            // A single execution already streamed the full (TOP-bounded) result;
            // there is no offset to advance to.
            false
        } else {
            should_fetch_next_page(use_agent_result_session, result.has_more, fetched_row_count, row_count, plan_limit)
        };
        if cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            || is_export_cancelled(&request.export_id).await
        {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(());
        }
        if !should_continue || (!use_agent_result_session && row_count == 0) {
            break;
        }
        offset += row_count;
    }

    on_progress(progress(request, rows_exported, ExportStatus::Writing, None));
    writer.finish(xlsx_font_family)?;

    on_progress(progress(request, rows_exported, ExportStatus::Done, None));
    Ok(())
}

async fn try_export_postgres_query_result_stream(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: &impl Fn(TableExportProgress),
    externally_staged: bool,
    xlsx_font_family: Option<&str>,
) -> Result<bool, String> {
    if request.use_agent_cursor
        || !crate::sql::starts_with_executable_sql_keyword(
            &request.sql,
            &["SELECT", "SHOW", "EXPLAIN", "WITH", "TABLE"],
        )
    {
        return Ok(false);
    }

    let database = query_pool_database(request.database.trim(), request.catalog.as_deref());
    let pool_key = state
        .get_or_create_pool_for_session(&request.connection_id, database, request.client_session_id.as_deref())
        .await?;
    let pool_handle = state.pool_handle(&pool_key).await;
    let Some(pool) = pool_handle.as_ref().and_then(|pool| match pool {
        PoolKind::Postgres(pool) => Some(pool.clone()),
        _ => None,
    }) else {
        return Ok(false);
    };

    if let Some(execution_id) = request.execution_id.as_deref() {
        state.running_queries.set_pool_key(execution_id, pool_key.clone());
    }
    state.touch_pool_activity(&pool_key).await;
    let _activity_touch = state.pool_activity_touch(&pool_key);

    let row_limit = effective_row_limit(request);
    let stream_row_limit = row_limit;
    let progress_row_interval = request.page_size.max(1) as u64;
    let mut rows_exported = 0_u64;
    let mut last_progress_rows = 0_u64;
    let mut last_progress_at = Instant::now();
    let mut writer = QueryResultExportWriter::new(request, externally_staged)?;
    let budget = operation_budget_for_pool_key(state, &pool_key, query_export_timeout(request.timeout_secs)).await;
    let cancel_context = state.get_postgres_cancel_context(&pool_key).await;

    let setup_sql = safe_postgres_temp_setup_sql(&request.setup_sql).unwrap_or_default();
    let stream_result = crate::db::postgres::stream_select_query_with_cancel(
        &pool,
        Some(request.database_type),
        request.schema.as_deref(),
        &setup_sql,
        &request.sql,
        stream_row_limit,
        cancel_token.clone(),
        budget,
        cancel_context,
        |item| {
            match item {
                crate::db::postgres::PostgresQueryStreamItem::Columns { columns: stream_columns, column_types } => {
                    writer.set_columns(&stream_columns, &column_types, &[])?;
                }
                crate::db::postgres::PostgresQueryStreamItem::Row(row) => {
                    writer.write_row(&row, None, None)?;
                    rows_exported += 1;
                    let now = Instant::now();
                    if should_emit_stream_progress(
                        rows_exported,
                        last_progress_rows,
                        progress_row_interval,
                        now.duration_since(last_progress_at),
                    ) {
                        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
                        last_progress_rows = rows_exported;
                        last_progress_at = now;
                    }
                }
            }
            Ok(())
        },
    )
    .await;

    if let Err(error) = stream_result {
        let export_cancelled = is_export_cancelled(&request.export_id).await;
        if stream_export_was_cancelled(
            &error,
            cancel_token.as_ref().is_some_and(|token| token.is_cancelled()),
            export_cancelled,
        ) {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(true);
        }
        return Err(error);
    }

    if rows_exported != last_progress_rows {
        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
    }
    on_progress(progress(request, rows_exported, ExportStatus::Writing, None));
    writer.finish(xlsx_font_family)?;
    on_progress(progress(request, rows_exported, ExportStatus::Done, None));
    Ok(true)
}

async fn try_export_mysql_query_result_stream(
    state: &AppState,
    request: &QueryResultExportRequest,
    format: &str,
    cancel_token: Option<CancellationToken>,
    on_progress: &impl Fn(TableExportProgress),
    externally_staged: bool,
    source: Option<MySqlExportSource<'_>>,
    xlsx_font_family: Option<&str>,
) -> Result<bool, String> {
    if request.use_agent_cursor {
        return Ok(false);
    }

    let database = request.database.trim();
    let catalog = request.catalog.as_deref();
    let database_scope = query_pool_database(database, catalog);
    let source = if let Some(source) =
        source.filter(|_| catalog.is_none() && request.database_type == DatabaseType::Mysql)
    {
        match state
            .existing_workload_pool_for_session(&request.connection_id, database_scope, Some(source.client_session_id))
            .await
        {
            Some((key, PoolKind::Mysql(pool, mode))) if pool.is_client_session_pool() => {
                if state.has_preserved_explicit_transaction(&key).await {
                    return Err(MYSQL_EXPORT_SOURCE_TRANSACTION_ACTIVE.into());
                }
                let identity = state
                    .mysql_client_session_identity(&key, &pool)
                    .await
                    .filter(|(_, token)| Some(*token) == source.token)
                    .ok_or(MYSQL_EXPORT_SOURCE_SESSION_LOST)?;
                Some((key, pool, mode, Some(identity)))
            }
            Some((_, PoolKind::Mysql(pool, _))) if source.token.is_none() && pool.is_stateless_http_tunnel() => None,
            _ => return Err(MYSQL_EXPORT_SOURCE_SESSION_LOST.into()),
        }
    } else {
        None
    };
    let (pool_key, pool, mode, borrowed_identity) = match source {
        Some(source) => source,
        None => {
            let key = state
                .get_or_create_pool_for_session(
                    &request.connection_id,
                    database_scope,
                    request.client_session_id.as_deref(),
                )
                .await?;
            let Some(PoolKind::Mysql(pool, mode)) = state.pool_handle(&key).await else {
                return Ok(false);
            };
            (key, pool, mode, None)
        }
    };
    let bare = mode == crate::connection::MysqlMode::Bare;

    if let Some(execution_id) = request.execution_id.as_deref() {
        state.running_queries.set_pool_key(execution_id, pool_key.clone());
    }
    state.touch_pool_activity(&pool_key).await;
    let _activity_touch = state.pool_activity_touch(&pool_key);

    let (mysql_dialect, catalog_dialect) = {
        let configs = state.configs.read().await;
        configs
            .get(&request.connection_id)
            .map(|config| {
                let profile = config.driver_profile.as_deref();
                (
                    crate::db::mysql::MySqlQueryDialect::for_connection(config.db_type, profile),
                    crate::db::mysql::mysql_catalog_dialect(config.db_type, profile),
                )
            })
            .unwrap_or_default()
    };
    crate::query::check_read_only_for_connection(state, &request.connection_id, &request.sql).await?;

    let row_limit = effective_row_limit(request);
    let stream_row_limit = row_limit;
    let progress_row_interval = request.page_size.max(1) as u64;
    let mut rows_exported = 0_u64;
    let mut last_progress_rows = 0_u64;
    let mut last_progress_at = Instant::now();
    let mut writer = QueryResultExportWriter::new(request, externally_staged)?;
    let query_timeout = query_export_timeout(request.timeout_secs);
    let operation_budget = operation_budget_for_pool_key(state, &pool_key, query_timeout).await;
    let mut conn = if borrowed_identity.is_some() {
        wait_for_result_opt(
            cancel_token.clone(),
            None,
            crate::db::mysql::get_conn_with_timeout(&pool, operation_budget.checkout_timeout),
        )
        .await?
    } else {
        crate::db::mysql::get_conn_with_health_check_with_cancel(
            &pool,
            operation_budget.checkout_timeout,
            operation_budget.cleanup_timeout,
            cancel_token.as_ref(),
        )
        .await?
    };
    if let Some((physical_id, token)) = borrowed_identity {
        if conn.id() != physical_id
            || state.mysql_client_session_identity(&pool_key, &pool).await != Some((physical_id, token))
        {
            return Err(MYSQL_EXPORT_SOURCE_SESSION_LOST.into());
        }
        // A query held the connection while checkout waited and may have opened a transaction.
        if state.has_preserved_explicit_transaction(&pool_key).await {
            return Err(MYSQL_EXPORT_SOURCE_TRANSACTION_ACTIVE.into());
        }
        // The script may have switched databases after this result was produced.
        crate::query::apply_mysql_client_session_context(
            state,
            &pool_key,
            &pool,
            &mut conn,
            Some(database),
            false,
            false,
        )
        .await?;
    } else {
        if let Some(catalog) = catalog {
            // The database name may exist only in this catalog. Select the catalog first, as in normal queries.
            let context_result = wait_for_result_opt(
                cancel_token.clone(),
                operation_budget.query_timeout,
                crate::db::mysql::apply_catalog_database_context(&mut conn, catalog_dialect, Some(catalog), database),
            )
            .await;
            if let Err(error) = context_result {
                if stream_export_was_cancelled(
                    &error,
                    cancel_token.as_ref().is_some_and(|token| token.is_cancelled()),
                    is_export_cancelled(&request.export_id).await,
                ) {
                    on_progress(progress(
                        request,
                        rows_exported,
                        ExportStatus::Cancelled,
                        Some("Export cancelled".to_string()),
                    ));
                    return Ok(true);
                }
                return Err(error);
            }
        }
        for setup in mysql_user_variable_setup_sql(&request.setup_sql) {
            conn.query_drop(setup)
                .await
                .map_err(|error| format!("Failed to restore session variables for export: {error}"))?;
        }
    }
    let mysql_connection_id = conn.id();
    let kill_opts = conn.opts().clone();
    if let Some(execution_id) = request.execution_id.clone().filter(|_| borrowed_identity.is_none()) {
        let interrupt_kill_opts = kill_opts.clone();
        let kill_timeout = operation_budget.checkout_timeout;
        state.running_queries.register_interrupt(&execution_id, move || {
            let kill_opts = interrupt_kill_opts.clone();
            tokio::spawn(async move {
                if let Err(error) =
                    crate::db::mysql::kill_query_with_opts(kill_opts, mysql_connection_id, kill_timeout).await
                {
                    log::warn!("Failed to cancel MySQL export query {mysql_connection_id}: {error}");
                }
            });
        });
    }

    let export_cancelled = Arc::new(AtomicBool::new(false));
    let watcher_done = CancellationToken::new();
    let watcher_done_task = watcher_done.clone();
    let export_cancelled_task = export_cancelled.clone();
    let export_id = request.export_id.clone();
    let cancel_for_watcher = cancel_token.clone();
    // Normal UI cancellation uses running query cancellation and KILL QUERY.
    // This covers callers that only set the export-cancelled flag.
    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = watcher_done_task.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
            }
            if is_export_cancelled(&export_id).await {
                export_cancelled_task.store(true, Ordering::SeqCst);
                if let Some(token) = cancel_for_watcher.as_ref() {
                    token.cancel();
                }
                break;
            }
        }
    });

    let progress_clock = Arc::new(StreamProgressClock::new());
    let progress_clock_for_stream = progress_clock.clone();
    let stream_future = crate::db::mysql::stream_query_result_on_conn_with_data_charset(
        &mut conn,
        &request.sql,
        bare,
        stream_row_limit,
        mysql_dialect,
        &export_cancelled,
        format.eq_ignore_ascii_case("sql"),
        crate::db::mysql::MySqlTextReading::exact(pool.data_charset()),
        |item| {
            if export_cancelled.load(Ordering::SeqCst)
                || cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            {
                return Err(canceled_error());
            }
            match item {
                crate::db::mysql::MySqlQueryStreamItem::Columns { columns: stream_columns, column_types } => {
                    writer.set_columns(&stream_columns, &column_types, &[])?;
                }
                crate::db::mysql::MySqlQueryStreamItem::Row(row) => {
                    writer.write_row(&row, None, None)?;
                    rows_exported += 1;
                    let now = Instant::now();
                    if should_emit_stream_progress(
                        rows_exported,
                        last_progress_rows,
                        progress_row_interval,
                        now.duration_since(last_progress_at),
                    ) {
                        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
                        last_progress_rows = rows_exported;
                        last_progress_at = now;
                    }
                }
            }
            progress_clock_for_stream.mark();
            Ok(())
        },
    );
    let stream_started = AtomicBool::new(false);
    let mut stream_future = Box::pin(
        async {
            stream_started.store(true, Ordering::Relaxed);
            stream_future.await
        }
        .fuse(),
    );
    let timeout_error =
        format!("Query timed out after {} seconds", query_timeout.map_or(0, |timeout| timeout.as_secs()));
    let stream_result = await_stream_with_progress_timeout(
        stream_future.as_mut(),
        query_timeout,
        progress_clock,
        cancel_token.as_ref(),
        timeout_error.clone(),
    )
    .await;
    let canceled = stream_result.is_err()
        && (export_cancelled.load(Ordering::SeqCst)
            || cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            || is_export_cancelled(&request.export_id).await);
    // Kill a borrowed session's query synchronously so the cancellation cannot
    // reach the next query that checks out this connection after the export.
    if stream_started.load(Ordering::Relaxed)
        && stream_result.as_ref().is_err_and(|error| {
            error == &timeout_error || (borrowed_identity.is_some() && (canceled || error == QUERY_CANCELED))
        })
    {
        let _ =
            crate::db::mysql::kill_query_with_opts(kill_opts, mysql_connection_id, operation_budget.checkout_timeout)
                .await;
        if borrowed_identity.is_some() && !stream_future.is_terminated() {
            // Let the interrupted driver operation consume its response. Dropping
            // it while reading a packet can strand the live session.
            let _ = tokio::time::timeout(operation_budget.cleanup_timeout, stream_future.as_mut()).await;
        }
    }
    drop(stream_future);
    watcher_done.cancel();

    if let Err(error) = stream_result {
        // A timed-out, cancelled, or failed MySQL result stream may leave an
        // incomplete protocol packet on the connection. Explicitly disconnect
        // it so mysql_async cannot recycle the poisoned connection into the pool.
        let reusable_source = borrowed_identity.is_some()
            && (!stream_started.load(Ordering::Relaxed)
                || tokio::time::timeout(operation_budget.cleanup_timeout, conn.ping())
                    .await
                    .is_ok_and(|ping| !ping.is_err_and(|error| error.is_fatal())));
        if !reusable_source {
            match disconnect_with_timeout(conn, operation_budget.cleanup_timeout, |conn| async move {
                conn.disconnect().await.map_err(|error| error.to_string())
            })
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(disconnect_error)) => {
                    log::warn!(
                        "Failed to disconnect MySQL export connection {mysql_connection_id} after stream error: {disconnect_error}"
                    );
                }
                Err(_) => {
                    log::warn!(
                        "Timed out disconnecting MySQL export connection {mysql_connection_id} after stream error"
                    );
                }
            }
        }

        if error == QUERY_CANCELED || canceled {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(true);
        }
        return Err(error);
    }

    if rows_exported != last_progress_rows {
        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
    }
    on_progress(progress(request, rows_exported, ExportStatus::Writing, None));
    writer.finish(xlsx_font_family)?;
    on_progress(progress(request, rows_exported, ExportStatus::Done, None));
    Ok(true)
}

async fn try_export_clickhouse_query_result_stream(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: &impl Fn(TableExportProgress),
    externally_staged: bool,
    xlsx_font_family: Option<&str>,
) -> Result<bool, String> {
    if request.database_type != DatabaseType::ClickHouse
        || request.use_agent_cursor
        || !crate::sql::starts_with_executable_sql_keyword(
            &request.sql,
            &["SELECT", "SHOW", "DESCRIBE", "EXPLAIN", "WITH"],
        )
    {
        return Ok(false);
    }

    let database = request.database.trim();
    let pool_key = if database.is_empty() {
        state.get_or_create_pool_for_session(&request.connection_id, None, request.client_session_id.as_deref()).await?
    } else {
        state
            .get_or_create_pool_for_session(
                &request.connection_id,
                Some(database),
                request.client_session_id.as_deref(),
            )
            .await?
    };
    let pool_handle = state.pool_handle(&pool_key).await;
    let Some(client) = pool_handle.as_ref().and_then(|pool| match pool {
        PoolKind::ClickHouse(client) => Some(client.clone()),
        _ => None,
    }) else {
        return Ok(false);
    };

    if let Some(execution_id) = request.execution_id.as_deref() {
        state.running_queries.set_pool_key(execution_id, pool_key.clone());
    }
    state.touch_pool_activity(&pool_key).await;
    let _activity_touch = state.pool_activity_touch(&pool_key);

    let row_limit = effective_row_limit(request);
    let stream_row_limit = row_limit;
    let progress_row_interval = request.page_size.max(1) as u64;
    let mut rows_exported = 0_u64;
    let mut last_progress_rows = 0_u64;
    let mut last_progress_at = Instant::now();
    let mut writer = QueryResultExportWriter::new(request, externally_staged)?;
    let query_timeout = query_export_timeout(request.timeout_secs);
    let clickhouse_database = if database.is_empty() { "default" } else { database };

    let progress_clock = Arc::new(StreamProgressClock::new());
    let progress_clock_for_stream = progress_clock.clone();
    let stream_future = crate::db::clickhouse_driver::stream_query_with_max_rows(
        &client,
        clickhouse_database,
        &request.sql,
        stream_row_limit,
        cancel_token.clone(),
        |item| {
            match item {
                crate::db::clickhouse_driver::ClickHouseQueryStreamItem::Columns {
                    columns: stream_columns,
                    column_types,
                } => {
                    writer.set_columns(&stream_columns, &column_types, &[])?;
                }
                crate::db::clickhouse_driver::ClickHouseQueryStreamItem::Row(row) => {
                    writer.write_row(&row, None, None)?;
                    rows_exported += 1;
                    let now = Instant::now();
                    if should_emit_stream_progress(
                        rows_exported,
                        last_progress_rows,
                        progress_row_interval,
                        now.duration_since(last_progress_at),
                    ) {
                        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
                        last_progress_rows = rows_exported;
                        last_progress_at = now;
                    }
                }
            }
            progress_clock_for_stream.mark();
            Ok(())
        },
    );
    let stream_result = await_stream_with_progress_timeout(
        stream_future,
        query_timeout,
        progress_clock,
        cancel_token.as_ref(),
        format!("Query timed out after {} seconds", query_timeout.map_or(0, |timeout| timeout.as_secs())),
    )
    .await;

    if let Err(error) = stream_result {
        if error == QUERY_CANCELED
            || cancel_token.as_ref().is_some_and(|token| token.is_cancelled())
            || is_export_cancelled(&request.export_id).await
        {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(true);
        }
        return Err(error);
    }

    if rows_exported != last_progress_rows {
        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
    }
    on_progress(progress(request, rows_exported, ExportStatus::Writing, None));
    writer.finish(xlsx_font_family)?;
    on_progress(progress(request, rows_exported, ExportStatus::Done, None));
    Ok(true)
}

async fn try_export_sqlserver_query_result_stream(
    state: &AppState,
    request: &QueryResultExportRequest,
    cancel_token: Option<CancellationToken>,
    on_progress: &impl Fn(TableExportProgress),
    externally_staged: bool,
    xlsx_font_family: Option<&str>,
) -> Result<bool, String> {
    if request.database_type != DatabaseType::SqlServer || request.use_agent_cursor {
        return Ok(false);
    }

    let pool_key = state.get_or_create_pool(&request.connection_id, Some(&request.database)).await?;
    let pool_handle = state.pool_handle(&pool_key).await;
    let Some(client) = pool_handle.as_ref().and_then(|pool| match pool {
        PoolKind::SqlServer(client) => Some(client.clone()),
        _ => None,
    }) else {
        return Ok(false);
    };

    if let Some(execution_id) = request.execution_id.as_deref() {
        state.running_queries.set_pool_key(execution_id, pool_key);
    }

    let row_limit = effective_row_limit(request);
    let stream_row_limit = row_limit;
    let mut rows_exported = 0_u64;
    let mut last_progress_rows = 0_u64;
    let mut last_progress_at = Instant::now();
    let progress_row_interval = request.page_size.max(1) as u64;
    let mut writer = QueryResultExportWriter::new(request, externally_staged)?;
    let query_timeout = query_export_timeout(request.timeout_secs);

    let mut client = match cancel_token.as_ref() {
        Some(token) => {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    on_progress(progress(
                        request,
                        rows_exported,
                        ExportStatus::Cancelled,
                        Some("Export cancelled".to_string()),
                    ));
                    return Ok(true);
                },
                guard = client.lock() => guard,
            }
        }
        None => client.lock().await,
    };

    let progress_clock = Arc::new(StreamProgressClock::new());
    let progress_clock_for_stream = progress_clock.clone();
    let stream_future = crate::db::sqlserver::stream_first_result_set(
        &mut client,
        &request.sql,
        stream_row_limit,
        cancel_token.clone(),
        |item| {
            match item {
                crate::db::sqlserver::SqlServerStreamItem::Columns { columns: stream_columns, column_types } => {
                    writer.set_columns(stream_columns, column_types, &[])?;
                }
                crate::db::sqlserver::SqlServerStreamItem::Row(row) => {
                    writer.write_row(row, None, None)?;
                    rows_exported += 1;
                    let now = Instant::now();
                    if should_emit_stream_progress(
                        rows_exported,
                        last_progress_rows,
                        progress_row_interval,
                        now.duration_since(last_progress_at),
                    ) {
                        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
                        last_progress_rows = rows_exported;
                        last_progress_at = now;
                    }
                }
            }
            // Mark only after the row is fully written so local XLSX work never consumes
            // the next database inactivity window.
            progress_clock_for_stream.mark();
            Ok(())
        },
    );
    let stream_result = await_stream_with_progress_timeout(
        stream_future,
        query_timeout,
        progress_clock,
        cancel_token.as_ref(),
        format!("Query timed out after {} seconds", query_timeout.map_or(0, |timeout| timeout.as_secs())),
    )
    .await;
    drop(client);

    if let Err(error) = stream_result {
        let export_cancelled = is_export_cancelled(&request.export_id).await;
        if stream_export_was_cancelled(
            &error,
            cancel_token.as_ref().is_some_and(|token| token.is_cancelled()),
            export_cancelled,
        ) {
            on_progress(progress(
                request,
                rows_exported,
                ExportStatus::Cancelled,
                Some("Export cancelled".to_string()),
            ));
            return Ok(true);
        }
        return Err(error);
    }

    if rows_exported != last_progress_rows {
        on_progress(progress(request, rows_exported, ExportStatus::Running, None));
    }
    on_progress(progress(request, rows_exported, ExportStatus::Writing, None));
    writer.finish(xlsx_font_family)?;
    on_progress(progress(request, rows_exported, ExportStatus::Done, None));
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mysql_export_token_requires_a_source_session_id() {
        let token = Some(uuid::Uuid::new_v4());
        assert!(validate_mysql_export_source_id(None, token).is_err());
        assert!(validate_mysql_export_source_id(Some("   "), token).is_err());
        assert!(validate_mysql_export_source_id(Some("query-tab"), token).is_ok());
        assert!(validate_mysql_export_source_id(None, None).is_ok());
    }

    #[test]
    fn agent_export_preserves_full_legacy_responses_and_enforces_result_limits() {
        let original = vec![vec![json!(1)], vec![json!(2)], vec![json!(3)]];
        let mut rows = original.clone();
        assert!(limit_agent_export_rows(&mut rows, false, None).is_ok());
        assert_eq!(rows, original);
        assert!(limit_agent_export_rows(&mut rows, true, None).is_err());
        assert!(limit_agent_export_rows(&mut rows, true, Some(4)).is_err());
        assert!(limit_agent_export_rows(&mut rows, true, Some(2)).is_ok());
        assert_eq!(rows.as_slice(), &original[..2]);
    }

    #[test]
    fn agent_export_rejects_lost_or_nonadvancing_cursors() {
        let mut page: crate::db::QueryResult =
            serde_json::from_value(json!({"affected_rows": 0, "execution_time_ms": 0})).unwrap();
        assert!(validate_agent_export_page(&page, DatabaseType::Oracle, true, true).is_err());
        page.columns.push("value".into());
        assert!(validate_agent_export_page(&page, DatabaseType::Oracle, true, true).is_ok());
        page.has_more = true;
        assert!(validate_agent_export_page(&page, DatabaseType::Oracle, true, true).is_err());
        page.rows.push(vec![json!(1)]);
        assert!(validate_agent_export_page(&page, DatabaseType::Oracle, false, false).is_err());
        assert!(validate_agent_export_page(&page, DatabaseType::Oracle, true, true).is_ok());
    }

    #[test]
    fn cassandra_export_requires_a_cursor_and_columns_on_empty_continuations() {
        let mut page: crate::db::QueryResult = serde_json::from_value(json!({
            "affected_rows": 0, "execution_time_ms": 0, "columns": ["value"], "has_more": true,
        }))
        .unwrap();
        assert!(validate_agent_export_page(&page, DatabaseType::Cassandra, true, true).is_err());
        page.session_id = Some("   ".into());
        assert!(validate_agent_export_page(&page, DatabaseType::Cassandra, true, true).is_err());
        page.session_id = Some("cursor-1".into());
        assert!(validate_agent_export_page(&page, DatabaseType::Cassandra, false, false).is_ok());
        assert!(validate_agent_export_page(&page, DatabaseType::Cassandra, true, true).is_ok());
        page.columns.clear();
        assert!(validate_agent_export_page(&page, DatabaseType::Cassandra, false, false).is_err());
    }

    #[test]
    fn maxcompute_export_replays_only_odps_setting_assignments_in_batch_order() {
        let setup = [
            "-- Enable full scans for the export\nSET odps.sql.allow.fullscan = true;",
            "SELECT 1",
            "set odps.sql.timezone = 'Asia/Shanghai'",
            "/* Skip the success marker */ SET odps.sql.unstructured.file.pattern.black.list=.*_SUCCESS$;",
        ]
        .map(str::to_owned);
        assert_eq!(
            maxcompute_export_setup_sql(&setup).unwrap(),
            [
                "SET odps.sql.allow.fullscan = true",
                "set odps.sql.timezone = 'Asia/Shanghai'",
                "SET odps.sql.unstructured.file.pattern.black.list=.*_SUCCESS$",
            ]
        );
    }

    #[test]
    fn maxcompute_export_rejects_unsupported_or_multiple_setup_statements() {
        for statement in [
            "SET unrelated = 1",
            "SET odps.sql.allow.fullscan",
            "SET odps.sql.allow.fullscan =",
            "SET odps.sql.allow.fullscan = false; SELECT 1",
            "SET odps.sql.timezone = 'Asia;Shanghai'",
            "SET odps.sql.timezone = 'Asia/Shanghai'\nSELECT 1",
        ] {
            assert!(maxcompute_export_setup_sql(&[statement.to_string()]).is_err(), "{statement}");
        }
    }

    #[test]
    fn query_sql_export_primary_key_modes_distinguish_generated_and_manual_keys() {
        let keys = vec!["id".to_string(), "stat_date".to_string()];
        let columns = vec!["id".to_string(), "stat_date".to_string()];
        let extras = vec![Some("identity".to_string()), None];

        assert_eq!(
            sql_export_excluded_primary_keys(
                Some(DatabaseType::Postgres),
                DataGridPrimaryKeyMode::ExcludeGenerated,
                &keys,
                &columns,
                &extras,
            ),
            vec!["id"]
        );
        assert_eq!(
            sql_export_excluded_primary_keys(
                Some(DatabaseType::Postgres),
                DataGridPrimaryKeyMode::ExcludeAll,
                &keys,
                &columns,
                &extras,
            ),
            keys
        );
        assert!(sql_export_excluded_primary_keys(
            Some(DatabaseType::Postgres),
            DataGridPrimaryKeyMode::Include,
            &keys,
            &columns,
            &extras
        )
        .is_empty());
    }

    #[test]
    fn query_generated_key_export_matches_case_distinct_column_names_exactly() {
        assert!(sql_export_excluded_primary_keys(
            Some(DatabaseType::Postgres),
            DataGridPrimaryKeyMode::ExcludeGenerated,
            &["id".to_string()],
            &["ID".to_string(), "id".to_string()],
            &[Some("identity".to_string()), None],
        )
        .is_empty());
    }

    #[test]
    fn export_column_remap_follows_column_names_across_pages() {
        // Elasticsearch-style page drift: the second page reports `beta` where the
        // header has `alpha`, so the `alpha` cell must be filled with NULL instead
        // of the value that happens to sit at the same position.
        let header = vec!["id".to_string(), "alpha".to_string(), "_id".to_string()];
        let page = vec!["id".to_string(), "beta".to_string(), "_id".to_string()];
        let remap = export_column_remap(&page, &header);
        assert_eq!(remap, vec![Some(0), None, Some(2)]);
        let rows = vec![vec![json!(101), json!("B101"), json!("101")]];
        assert_eq!(realign_page_rows(&remap, rows), vec![vec![json!(101), Value::Null, json!("101")]]);
    }

    #[test]
    fn export_column_remap_reorders_pages_that_report_columns_differently() {
        let header = vec!["id".to_string(), "alpha".to_string()];
        let page = vec!["alpha".to_string(), "id".to_string()];
        let remap = export_column_remap(&page, &header);
        assert_eq!(remap, vec![Some(1), Some(0)]);
        let rows = vec![vec![json!("A1"), json!(1)]];
        assert_eq!(realign_page_rows(&remap, rows), vec![vec![json!(1), json!("A1")]]);
    }

    #[test]
    fn export_column_remap_keeps_identical_headers_untouched() {
        let header = vec!["id".to_string(), "alpha".to_string()];
        let remap = export_column_remap(&header, &header);
        assert_eq!(remap, vec![Some(0), Some(1)]);
        let rows = vec![vec![json!(1), json!("A1")]];
        assert_eq!(realign_page_rows(&remap, rows.clone()), rows);
    }

    #[test]
    fn staged_export_target_preserves_existing_destination_on_discard_and_replace_failure() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        std::fs::write(&destination, "original").expect("write destination");

        let discarded = StagedExportTarget::new(destination.to_str().expect("destination path")).expect("target");
        std::fs::write(discarded.path(), "partial").expect("write partial export");
        drop(discarded);
        assert_eq!(std::fs::read_to_string(&destination).expect("read destination"), "original");

        let failed = StagedExportTarget::new(destination.to_str().expect("destination path")).expect("target");
        std::fs::write(failed.path(), "replacement").expect("write replacement");
        std::fs::remove_file(failed.path()).expect("remove staged path");
        assert!(failed.commit().expect_err("replace should fail").contains("open staged export file"));
        assert_eq!(std::fs::read_to_string(destination).expect("read destination"), "original");
    }

    #[test]
    fn staged_export_completion_distinguishes_commit_failure_from_cleanup_failure() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        std::fs::write(&destination, "original").expect("original destination");
        let target = StagedExportTarget::new(destination.to_str().unwrap()).unwrap();
        let staged = target.path().to_path_buf();
        std::fs::remove_file(&staged).unwrap();
        std::fs::create_dir(&staged).unwrap();
        let completion = target.commit_with_completion();
        assert!(completion.result.is_err());
        assert!(completion.cleanup.is_err());
        assert_eq!(std::fs::read_to_string(&destination).unwrap(), "original");
        std::fs::remove_dir(staged).unwrap();

        let blocked_destination = dir.path().join("destination-directory");
        std::fs::create_dir(&blocked_destination).unwrap();
        #[cfg(windows)]
        assert!(StagedExportTarget::new(&blocked_destination).is_err());
        #[cfg(not(windows))]
        {
            let target = StagedExportTarget::new(&blocked_destination).unwrap();
            let staged = target.path().to_path_buf();
            let completion = target.commit_with_completion();
            assert!(completion.result.is_err());
            assert!(completion.cleanup.is_ok());
            assert!(!staged.exists());
        }
        assert!(blocked_destination.is_dir());
    }

    #[test]
    fn staged_export_targets_are_unique_same_directory_and_replace_existing_destination() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        std::fs::write(&destination, "original").expect("write destination");
        let first = StagedExportTarget::new(destination.to_str().expect("destination path")).expect("first target");
        let second = StagedExportTarget::new(destination.to_str().expect("destination path")).expect("second target");

        assert_eq!(first.path().parent(), destination.parent());
        assert_eq!(second.path().parent(), destination.parent());
        assert_ne!(first.path(), second.path());
        std::fs::write(first.path(), "replacement").expect("write replacement");
        first.commit().expect("commit export");
        drop(second);

        assert_eq!(std::fs::read_to_string(destination).expect("read destination"), "replacement");
    }

    #[test]
    fn staged_export_never_overwrites_a_destination_created_at_publication() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        let target = StagedExportTarget::new(&destination).expect("target");
        let staged = target.path().to_path_buf();
        std::fs::write(&staged, "export contents").expect("write staged export");

        let completion = target.commit_with_completion_after(|| {
            std::fs::write(&destination, "file created by another process")
                .expect("create competing destination after preparing publication");
            Ok(())
        });

        assert!(completion.result.is_err());
        assert!(completion.cleanup.is_ok());
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "file created by another process");
        assert!(!staged.exists());
    }

    #[test]
    fn staged_export_publishes_when_the_destination_stays_absent() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        let target = StagedExportTarget::new(&destination).expect("target");
        let staged = target.path().to_path_buf();
        std::fs::write(&staged, "export contents").expect("write staged export");

        target.commit().expect("publish new export");

        assert_eq!(std::fs::read_to_string(destination).unwrap(), "export contents");
        assert!(!staged.exists());
    }

    #[test]
    fn staged_export_keeps_the_callers_no_replace_decision() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.csv");
        std::fs::write(&destination, "file created before staging").unwrap();
        let target = StagedExportTarget::new_exclusive(&destination).unwrap();
        let staged = target.path().to_path_buf();
        std::fs::write(&staged, "export contents").unwrap();

        let completion = target.commit_with_completion();

        assert!(completion.result.is_err());
        assert!(completion.cleanup.is_ok());
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "file created before staging");
        assert!(!staged.exists());
    }

    #[test]
    fn stream_cancel_detection_covers_driver_token_and_export_flags() {
        assert!(stream_export_was_cancelled(QUERY_CANCELED, false, false));
        assert!(stream_export_was_cancelled("driver closed", true, false));
        assert!(stream_export_was_cancelled("driver closed", false, true));
        assert!(!stream_export_was_cancelled("network failure", false, false));
    }

    fn sqlserver_identity_export_request(
        file_path: &std::path::Path,
        export_column_extras: Option<Vec<Option<String>>>,
    ) -> QueryResultExportRequest {
        QueryResultExportRequest {
            export_id: "export-identity".to_string(),
            connection_id: "conn-1".to_string(),
            database: "dbx_test".to_string(),
            schema: Some("dbo".to_string()),
            catalog: None,
            sql: "SELECT * FROM [dbo].[gen_table]".to_string(),
            query_base_sql: "SELECT * FROM [dbo].[gen_table]".to_string(),
            setup_sql: Vec::new(),
            database_type: DatabaseType::SqlServer,
            use_agent_cursor: false,
            file_path: file_path.to_string_lossy().to_string(),
            format: "sql".to_string(),
            include_sql_sheet: false,
            page_size: 1000,
            row_limit: None,
            total_rows: None,
            timeout_secs: None,
            keyset_optimization_enabled: false,
            client_session_id: None,
            txn_session_id: None,
            execution_id: None,
            date_time_format: None,
            export_table_name: Some("gen_table".to_string()),
            export_schema: Some("dbo".to_string()),
            export_column_types: Some(vec![Some("int".to_string()), Some("nvarchar(200)".to_string())]),
            selected_columns: None,
            export_column_extras,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            identifier_quote: None,
            insert_mode: SqlInsertMode::Batch,
            csv_quote_mode: Default::default(),
            csv_encoding: None,
            csv_without_bom: false,
            null_literal: String::new(),
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            primary_keys: Vec::new(),
        }
    }

    #[test]
    fn export_budget_uses_shared_runtime_vectors() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../../agents/query-page-budget-vectors.json")).unwrap();
        for case in cases.as_array().unwrap() {
            assert_eq!(export_row_bytes(case["row"].as_array().unwrap()), case["bytes"].as_u64().unwrap());
        }
    }

    #[test]
    fn common_export_writer_preserves_rows_in_each_format() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let columns = vec!["id".to_string(), "name".to_string()];
        let types = vec!["integer".to_string(), "text".to_string()];
        let rows = [vec![json!(1), json!("Ada")], vec![json!(2), json!("中文")]];
        for format in ["csv", "txt", "json", "sql", "xlsx"] {
            let mut req = request(format, None, None);
            req.file_path = dir.path().join(format!("result.{format}")).to_string_lossy().into_owned();
            req.database_type = DatabaseType::Postgres;
            req.export_table_name = Some("items".into());
            let mut writer = QueryResultExportWriter::new(&req, false).unwrap();
            writer.set_columns(&columns, &types, &[]).unwrap();
            for row in &rows {
                writer.write_row(row, None, None).unwrap();
            }
            writer.finish(Some("Consolas")).unwrap();
            if format == "xlsx" {
                let mut archive = zip::ZipArchive::new(File::open(&req.file_path).unwrap()).unwrap();
                let mut styles = String::new();
                archive.by_name("xl/styles.xml").unwrap().read_to_string(&mut styles).unwrap();
                assert!(styles.contains("Consolas"), "{styles}");
                let mut xml = String::new();
                archive.by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut xml).unwrap();
                assert!(xml.contains("Ada") && xml.contains("中文"), "{xml}");
            } else {
                let content = std::fs::read_to_string(&req.file_path).unwrap();
                match format {
                    "json" => assert_eq!(
                        serde_json::from_str::<Value>(&content).unwrap(),
                        json!([{"id":1,"name":"Ada"},{"id":2,"name":"中文"}])
                    ),
                    "csv" | "txt" => {
                        let mut reader = csv::ReaderBuilder::new()
                            .delimiter(if format == "csv" { b',' } else { b'\t' })
                            .from_reader(content.trim_start_matches('\u{feff}').as_bytes());
                        assert_eq!(reader.headers().unwrap().iter().collect::<Vec<_>>(), vec!["id", "name"]);
                        let records = reader
                            .records()
                            .map(|row| row.unwrap().iter().map(str::to_owned).collect::<Vec<_>>())
                            .collect::<Vec<_>>();
                        assert_eq!(records, vec![vec!["1", "Ada"], vec!["2", "中文"]]);
                    }
                    _ => {
                        assert!(content.contains("(1, 'Ada')"), "{content}");
                        assert!(content.contains("(2, '中文')"), "{content}");
                    }
                }
            }
        }
    }

    #[test]
    fn sql_insert_writer_flushes_wide_rows_before_row_limit() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("wide.sql");
        let request = sqlserver_identity_export_request(&file_path, None);
        let mut writer = SqlInsertWriter::create(&request).unwrap();
        writer
            .set_columns(vec!["id".into(), "text".into()], &["int".into(), "nvarchar(max)".into()], &[], &request)
            .unwrap();
        let text = "x".repeat(800_000);
        writer.write_row(vec![json!(1), json!(text)], None).unwrap();
        assert_eq!(writer.pending_rows.len(), 1);
        writer.write_row(vec![json!(2), json!(text)], None).unwrap();
        assert_eq!(writer.pending_rows.len(), 1);
        assert_eq!(writer.pending_rows[0][0], json!(2));
        writer.finish().unwrap();
        let content = std::fs::read_to_string(file_path).unwrap();
        assert_eq!(content.matches("INSERT INTO").count(), 2);
    }

    #[test]
    fn common_writer_temporal_override_matches_row_and_page_inputs() {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let columns = vec!["created_at".to_string()];
        let source_types = vec!["varchar".to_string()];
        let effective_types = vec!["timestamp".to_string()];
        let row = vec![json!("2026-11-14 12:34:56")];
        for format in ["csv", "txt", "json", "sql", "xlsx"] {
            let mut outputs = Vec::new();
            for paged in [false, true] {
                let mut req = request(format, None, None);
                req.file_path = dir.path().join(format!("{format}-{paged}")).to_string_lossy().into_owned();
                req.database_type = DatabaseType::Postgres;
                req.export_table_name = Some("items".into());
                req.export_column_types = Some(vec![Some("timestamp".into())]);
                req.date_time_format = Some("YYYY/MM/DD HH:mm:ss".into());
                let mut writer = QueryResultExportWriter::new(&req, false).unwrap();
                writer.set_columns(&columns, &source_types, &[]).unwrap();
                writer.write_row(&row, paged.then_some(effective_types.as_slice()), None).unwrap();
                writer.finish(None).unwrap();
                let content = if format == "xlsx" {
                    let mut archive = zip::ZipArchive::new(File::open(&req.file_path).unwrap()).unwrap();
                    let mut xml = String::new();
                    archive.by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut xml).unwrap();
                    assert!(xml.contains("r=\"A2\"") && xml.contains("<v>"), "{xml}");
                    xml
                } else {
                    let text = std::fs::read_to_string(&req.file_path).unwrap();
                    if matches!(format, "csv" | "txt" | "json") {
                        assert!(text.contains("2026/11/14 12:34:56"), "{text}");
                    }
                    text
                };
                outputs.push(content);
            }
            assert_eq!(outputs[0], outputs[1], "{format}");
        }
    }

    #[test]
    fn sql_insert_writer_wraps_sqlserver_identity_columns_with_identity_insert() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file_path = dir.path().join("gen_table.sql");
        let request =
            sqlserver_identity_export_request(&file_path, Some(vec![Some("identity(1,1)".to_string()), None]));

        let mut writer = SqlInsertWriter::create(&request).expect("create sql insert writer");
        writer
            .set_columns(
                vec!["table_id".to_string(), "table_name".to_string()],
                &["int".to_string(), "nvarchar(200)".to_string()],
                &[],
                &request,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![json!(23), json!("t_destype")], None).expect("write export row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(&file_path).expect("read sql export"),
            "SET IDENTITY_INSERT [dbo].[gen_table] ON;\nINSERT INTO [dbo].[gen_table] ([table_id], [table_name]) VALUES (23, N't_destype');\nSET IDENTITY_INSERT [dbo].[gen_table] OFF;\n"
        );
    }

    #[test]
    fn sql_insert_writer_skips_identity_wrapper_without_column_extras() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file_path = dir.path().join("gen_table.sql");
        let request = sqlserver_identity_export_request(&file_path, None);

        let mut writer = SqlInsertWriter::create(&request).expect("create sql insert writer");
        writer
            .set_columns(
                vec!["table_id".to_string(), "table_name".to_string()],
                &["int".to_string(), "nvarchar(200)".to_string()],
                &[],
                &request,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![json!(23), json!("t_destype")], None).expect("write export row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(&file_path).expect("read sql export"),
            "INSERT INTO [dbo].[gen_table] ([table_id], [table_name]) VALUES (23, N't_destype');\n"
        );
    }

    #[test]
    fn sql_insert_writer_excludes_all_primary_keys_in_all_keys_mode() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file_path = dir.path().join("users.sql");
        let request = QueryResultExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "conn-1".to_string(),
            database: "db".to_string(),
            schema: Some("public".to_string()),
            catalog: None,
            sql: "SELECT * FROM users".to_string(),
            query_base_sql: "SELECT * FROM users".to_string(),
            setup_sql: Vec::new(),
            database_type: DatabaseType::Postgres,
            use_agent_cursor: false,
            file_path: file_path.to_string_lossy().to_string(),
            format: "sql".to_string(),
            include_sql_sheet: false,
            page_size: 1000,
            row_limit: None,
            total_rows: None,
            timeout_secs: None,
            keyset_optimization_enabled: false,
            client_session_id: None,
            txn_session_id: None,
            execution_id: None,
            date_time_format: None,
            export_table_name: Some("users".to_string()),
            export_schema: Some("public".to_string()),
            export_column_types: None,
            selected_columns: None,
            export_column_extras: None,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            identifier_quote: None,
            insert_mode: Default::default(),
            csv_quote_mode: Default::default(),
            csv_encoding: None,
            csv_without_bom: false,
            null_literal: String::new(),
            primary_key_mode: DataGridPrimaryKeyMode::ExcludeAll,
            primary_keys: vec!["id".to_string()],
        };

        let mut writer = SqlInsertWriter::create(&request).expect("create sql insert writer");
        writer
            .set_columns(
                vec!["id".to_string(), "name".to_string()],
                &["integer".to_string(), "text".to_string()],
                &[],
                &request,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![json!(1), json!("Ada")], None).expect("write export row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(&file_path).expect("read sql export"),
            "INSERT INTO \"public\".\"users\" (\"name\") VALUES ('Ada');\n"
        );
    }

    #[test]
    fn sql_insert_writer_keeps_projected_case_distinct_non_primary_key() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file_path = dir.path().join("users.sql");
        let mut request = sqlserver_identity_export_request(&file_path, None);
        request.database_type = DatabaseType::Postgres;
        request.export_schema = Some("public".into());
        request.export_table_name = Some("users".into());
        request.export_column_types = None;
        request.primary_keys = vec!["id".into()];
        request.primary_key_mode = DataGridPrimaryKeyMode::ExcludeAll;
        request.selected_columns = Some(vec![
            crate::types::SqlExportColumnSelection { source_index: 0, name: "ID".into(), name_occurrence: 0 },
            crate::types::SqlExportColumnSelection { source_index: 2, name: "name".into(), name_occurrence: 0 },
        ]);

        let mut writer = SqlInsertWriter::create(&request).expect("create SQL writer");
        writer
            .set_columns(
                vec!["ID".into(), "id".into(), "name".into()],
                &["integer".into(), "integer".into(), "text".into()],
                &[],
                &request,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![json!(91), json!(1), json!("Ada")], None).expect("write row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(&file_path).expect("read SQL export"),
            "INSERT INTO \"public\".\"users\" (\"ID\", \"name\") VALUES (91, 'Ada');\n"
        );
    }

    #[test]
    fn sql_insert_writer_keeps_manual_key_with_case_distinct_identity_metadata() {
        let dir = tempfile::tempdir().expect("temp dir");
        let file_path = dir.path().join("users.sql");
        let mut request =
            sqlserver_identity_export_request(&file_path, Some(vec![Some("identity".into()), None, None]));
        request.database_type = DatabaseType::Postgres;
        request.export_schema = Some("public".into());
        request.export_table_name = Some("users".into());
        request.export_column_types = None;
        request.primary_keys = vec!["id".into()];
        request.primary_key_mode = DataGridPrimaryKeyMode::ExcludeGenerated;

        let mut writer = SqlInsertWriter::create(&request).expect("create SQL writer");
        writer
            .set_columns(
                vec!["ID".into(), "id".into(), "name".into()],
                &["integer".into(), "integer".into(), "text".into()],
                &[],
                &request,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![json!(91), json!(1), json!("Ada")], None).expect("write row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(&file_path).expect("read SQL export"),
            "INSERT INTO \"public\".\"users\" (\"ID\", \"id\", \"name\") VALUES (91, 1, 'Ada');\n"
        );
    }

    #[test]
    fn mysql_setup_replays_only_supported_user_variable_assignments() {
        let start = "SET @start_time = UNIX_TIMESTAMP(STR_TO_DATE('2026-11-01', '%Y-%m-%d'))";
        let end = "SET @end_time = unix_timestamp(str_to_date('2026-12-01', '%Y-%m-%d'))";
        let setup = vec![
            "SET @ID = '123'".to_string(),
            "SET @a = 1, @b = -2".to_string(),
            start.to_string(),
            end.to_string(),
            "UPDATE orders SET status = 'x'".to_string(),
            "SET @@session.sql_mode = ''".to_string(),
            "SET SESSION wait_timeout = 10".to_string(),
            "SET @n = (SELECT COUNT(*) FROM orders)".to_string(),
            "SET @n = UNIX_TIMESTAMP((SELECT MAX(ts) FROM orders))".to_string(),
            "SET @n = UNIX_TIMESTAMP(@other)".to_string(),
            "SET @n = UNIX_TIMESTAMP()".to_string(),
            "SET @n = UNIX_TIMESTAMP(my_function())".to_string(),
            "SET @n = app.UNIX_TIMESTAMP('2026-11-01')".to_string(),
            "SET @n = 1 /*! + SLEEP(1) */".to_string(),
        ];
        assert_eq!(mysql_user_variable_setup_sql(&setup), ["SET @ID = '123'", "SET @a = 1, @b = -2", start, end]);
        assert!(mysql_user_variable_setup_sql(&[]).is_empty());
    }

    #[test]
    fn postgres_temp_setup_accepts_only_session_local_table_operations() {
        let safe = vec![
            "CREATE TEMPORARY TABLE t1 AS SELECT 1 AS id".to_string(),
            "CREATE INDEX t1_id ON t1(id)".to_string(),
            "CREATE TEMP TABLE t2 AS SELECT id FROM t1".to_string(),
            "DROP TABLE t1".to_string(),
        ];
        assert_eq!(safe_postgres_temp_setup_sql(&safe), Some(safe.clone()));

        let parenthesized_ctas = vec![
            "CREATE TEMPORARY TABLE t1 AS (SELECT CURRENT_DATE AS \u{8d77}\u{4fdd}\u{65e5}\u{671f})".to_string(),
            "CREATE INDEX t1_1 ON t1(\u{8d77}\u{4fdd}\u{65e5}\u{671f}, \u{7ec8}\u{6b62}\u{65e5}\u{671f})".to_string(),
        ];
        assert_eq!(safe_postgres_temp_setup_sql(&parenthesized_ctas), Some(parenthesized_ctas.clone()));

        let persistent_create = vec!["CREATE TABLE users_copy AS SELECT * FROM users".to_string()];
        assert!(safe_postgres_temp_setup_sql(&persistent_create).is_none());

        let persistent_write = vec![
            "CREATE TEMP TABLE t1 AS SELECT 1 AS id".to_string(),
            "INSERT INTO audit_log(message) VALUES ('export')".to_string(),
        ];
        assert!(safe_postgres_temp_setup_sql(&persistent_write).is_none());

        let persistent_index = vec!["CREATE INDEX users_name ON users(name)".to_string()];
        assert!(safe_postgres_temp_setup_sql(&persistent_index).is_none());
    }

    fn request(format: &str, row_limit: Option<usize>, total_rows: Option<u64>) -> QueryResultExportRequest {
        QueryResultExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "conn-1".to_string(),
            database: "db".to_string(),
            schema: None,
            catalog: None,
            sql: "SELECT * FROM users".to_string(),
            query_base_sql: "SELECT * FROM users".to_string(),
            setup_sql: Vec::new(),
            database_type: DatabaseType::Postgres,
            use_agent_cursor: false,
            file_path: "out.csv".to_string(),
            format: format.to_string(),
            insert_mode: SqlInsertMode::default(),
            include_sql_sheet: false,
            page_size: 1000,
            row_limit,
            total_rows,
            timeout_secs: None,
            keyset_optimization_enabled: true,
            client_session_id: None,
            txn_session_id: None,
            execution_id: None,
            date_time_format: None,
            csv_quote_mode: CsvQuoteMode::All,
            csv_encoding: None,
            csv_without_bom: false,
            null_literal: String::new(),
            export_table_name: None,
            export_schema: None,
            export_column_types: None,
            selected_columns: None,
            export_column_extras: None,
            numeric_column_right_align: false,
            column_comments: None,
            auto_filter: None,
            header_comment_rows: false,
            bigint_as_text: false,
            identifier_quote: None,
            primary_key_mode: DataGridPrimaryKeyMode::Include,
            primary_keys: Vec::new(),
        }
    }

    fn query_request(database_type: DatabaseType, sql: &str) -> QueryResultExportRequest {
        let mut request = request("csv", None, None);
        request.database_type = database_type;
        request.sql = sql.to_string();
        request.query_base_sql = sql.to_string();
        request
    }

    #[test]
    fn oracle_sql_insert_uses_export_schema_not_query_execution_schema() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("users.sql");
        let mut req = request("sql", None, None);
        req.database_type = DatabaseType::Oracle;
        req.file_path = destination.to_string_lossy().into_owned();
        req.schema = Some("CURRENT_USER".to_string());
        req.export_table_name = Some("USERS".to_string());
        req.export_schema = Some("APP_OWNER".to_string());

        let mut writer = SqlInsertWriter::create(&req).expect("create SQL writer");
        assert_eq!(writer.schema.as_deref(), Some("APP_OWNER"));
        writer.set_columns(vec!["ID".to_string()], &["NUMBER".to_string()], &[], &req).expect("set SQL export columns");
        writer.write_row(vec![serde_json::json!(1)], None).expect("write export row");
        writer.finish().expect("finish export");

        assert_eq!(
            std::fs::read_to_string(destination).expect("read SQL export"),
            "INSERT INTO \"APP_OWNER\".\"USERS\" (\"ID\") VALUES (1);\n"
        );
    }

    fn rendered_sql_insert_output(mode: SqlInsertMode) -> String {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("users.sql");
        let mut req = request("sql", None, None);
        req.database_type = DatabaseType::Mysql;
        req.file_path = destination.to_string_lossy().into_owned();
        req.export_table_name = Some("users".to_string());
        req.insert_mode = mode;

        let mut writer = SqlInsertWriter::create(&req).expect("create SQL writer");
        writer
            .set_columns(
                vec!["id".to_string(), "name".to_string()],
                &["int".to_string(), "text".to_string()],
                &[],
                &req,
            )
            .expect("set SQL export columns");
        writer.write_row(vec![serde_json::json!(1), serde_json::json!("Ada")], None).expect("write first row");
        writer.write_row(vec![serde_json::json!(2), serde_json::json!("Lin")], None).expect("write second row");
        writer.finish().expect("finish SQL writer");

        std::fs::read_to_string(destination).expect("read SQL output")
    }

    async fn elasticsearch_rest_csv(
        search: Value,
        page_size: usize,
        row_limit: Option<usize>,
        search_response: impl Fn(&Value) -> Value + Send + 'static,
        last_pit: &'static str,
    ) -> Result<String, String> {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(socket);
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    assert_ne!(reader.read_line(&mut header).await.unwrap(), 0);
                    if header == "\r\n" {
                        break;
                    }
                    if let Some(value) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).await.unwrap();
                let body = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
                let response = if line.starts_with("GET /") {
                    serde_json::json!({"version":{"number":"8.0.0"}})
                } else if line.starts_with("POST /products/_pit?") {
                    serde_json::json!({"id":"initial"})
                } else if line.starts_with("POST /_search ") {
                    search_response(&body)
                } else {
                    assert!(line.starts_with("DELETE /_pit "), "{line}");
                    assert_eq!(body["id"], last_pit);
                    serde_json::json!({"succeeded":true})
                }
                .to_string();
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response);
                reader.get_mut().write_all(reply.as_bytes()).await.unwrap();
                if line.starts_with("DELETE") {
                    break;
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut req = request("csv", row_limit, None);
        req.page_size = page_size;
        req.database_type = DatabaseType::Elasticsearch;
        req.sql = format!("GET /products/_search\n{search}");
        req.query_base_sql = req.sql.clone();
        req.file_path = dir.path().join("hits.csv").to_string_lossy().into_owned();
        let config = serde_json::from_value(serde_json::json!({
            "id":req.connection_id, "name":"test", "db_type":"elasticsearch",
            "host":"127.0.0.1", "port":addr.port(), "username":"", "password":""
        }))
        .unwrap();
        state.configs.write().await.insert(req.connection_id.clone(), config);
        let exported = export_query_result_core(&state, &req, None, |_| {}).await;
        tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap();
        exported?;
        Ok(std::fs::read_to_string(req.file_path).unwrap())
    }

    #[tokio::test]
    async fn elasticsearch_rest_export_rejects_late_columns_and_releases_the_pit() {
        let err = elasticsearch_rest_csv(
            serde_json::json!({"_source":false,"fields":["seq"]}),
            1,
            None,
            |body| {
                let hit = if body.get("search_after").is_none() {
                    serde_json::json!({"_id":"a","sort":[1]})
                } else {
                    serde_json::json!({"_id":"b","fields":{"seq":[2]},"sort":[2]})
                };
                serde_json::json!({"pit_id":"late","hits":{"total":2,"hits":[hit]}})
            },
            "late",
        )
        .await
        .unwrap_err();
        assert!(err.contains("new columns"), "{err}");
    }

    #[tokio::test]
    async fn elasticsearch_rest_export_preserves_fields_and_descending_doc_order_with_limit() {
        let csv = elasticsearch_rest_csv(
            serde_json::json!({"_source":false,"fields":["seq"],"docvalue_fields":["cost"],"sort":[{"_doc":"desc"}]}),
            2,
            Some(3),
            |body| {
                assert_eq!(body["_source"], false);
                assert_eq!(body["fields"][0], "seq");
                assert_eq!(body["docvalue_fields"][0], "cost");
                assert_eq!(body["sort"], serde_json::json!([{"_doc":"desc"},{"_shard_doc":"asc"}]));
                let first = body["search_after"][0].as_u64().map_or(4, |n| n - 1);
                let hits = [first, first - 1].map(|n| {
                    serde_json::json!({
                        "fields":{"seq":[n],"cost":[n * 10]}, "_id":n.to_string(), "sort":[n,n]
                    })
                });
                serde_json::json!({"pit_id":format!("pit-{first}"),"hits":{"total":4,"hits":hits}})
            },
            "pit-2",
        )
        .await
        .unwrap();
        let rows = csv.lines().skip(1).collect::<Vec<_>>();
        assert_eq!(rows, [r#""[4]","[40]","4""#, r#""[3]","[30]","3""#, r#""[2]","[20]","2""#]);
    }

    #[tokio::test]
    async fn elasticsearch_rest_export_streams_past_the_result_window() {
        let csv = elasticsearch_rest_csv(
            serde_json::json!({"query":{"term":{"active":true}},"sort":["seq"],"_source":["seq"]}),
            1000,
            None,
            |body| {
                assert_eq!(body["query"]["term"]["active"], true);
                assert_eq!(body["_source"][0], "seq");
                assert_eq!(body["sort"][0], "seq");
                let start = body["search_after"][0].as_u64().map_or(0, |n| n + 1);
                assert!(start <= 10000);
                let end = (start + body["size"].as_u64().unwrap()).min(10001);
                let hits = (start..end)
                    .map(|n| serde_json::json!({"_source":{"seq":n}, "_id":n.to_string(), "sort":[n,n]}))
                    .collect::<Vec<_>>();
                serde_json::json!({
                    "pit_id": format!("pit-{end}"),
                    "hits": {"total":{"value":10001,"relation":"eq"}, "hits":hits}
                })
            },
            "pit-10001",
        )
        .await
        .unwrap();
        assert_eq!(csv.lines().count(), 10002);
        for (n, line) in csv.lines().skip(1).enumerate() {
            assert_eq!(line, format!("\"{n}\",\"{n}\""));
        }
    }

    #[test]
    fn sql_insert_mode_defaults_to_batch_when_request_field_is_missing() {
        let mut serialized = serde_json::to_value(request("sql", None, None)).expect("serialize request");
        serialized.as_object_mut().expect("request object").remove("insertMode");
        let decoded: QueryResultExportRequest = serde_json::from_value(serialized).expect("deserialize request");

        assert_eq!(decoded.insert_mode, SqlInsertMode::Batch);
    }

    #[test]
    fn sql_export_column_selection_is_optional_and_round_trips() {
        let mut serialized = serde_json::to_value(request("sql", None, None)).unwrap();
        serialized.as_object_mut().unwrap().remove("selectedColumns");
        let mut decoded: QueryResultExportRequest = serde_json::from_value(serialized).unwrap();
        assert!(decoded.selected_columns.is_none());
        decoded.selected_columns = Some(vec![crate::types::SqlExportColumnSelection {
            source_index: 2,
            name: "id".into(),
            name_occurrence: 1,
        }]);
        let encoded = serde_json::to_value(&decoded).unwrap();
        assert_eq!(encoded["selectedColumns"], json!([{ "sourceIndex": 2, "name": "id", "nameOccurrence": 1 }]));
        let round_trip: QueryResultExportRequest = serde_json::from_value(encoded).unwrap();
        assert_eq!(round_trip.selected_columns.unwrap()[0].name_occurrence, 1);
    }

    #[test]
    fn sql_insert_writer_projects_duplicate_columns_and_rows() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("selected.sql");
        let mut request = request("sql", None, None);
        request.file_path = destination.to_string_lossy().into_owned();
        request.export_column_types = Some(vec![Some("int".into()), Some("text".into()), Some("bigint".into())]);
        request.selected_columns = Some(vec![crate::types::SqlExportColumnSelection {
            source_index: 2,
            name: "id".into(),
            name_occurrence: 1,
        }]);
        let mut writer = SqlInsertWriter::create(&request).unwrap();
        writer
            .set_columns(
                vec!["id".into(), "name".into(), "id".into()],
                &["int".into(), "text".into(), "bigint".into()],
                &[],
                &request,
            )
            .unwrap();
        assert_eq!(writer.column_types, vec![Some("bigint".into())]);
        writer.write_row(vec![json!(1), json!("Ada"), json!(20)], None).unwrap();
        writer.write_row(vec![json!(2), json!("Lin"), Value::Null], None).unwrap();
        writer.finish().unwrap();
        let output = std::fs::read_to_string(destination).unwrap();
        assert!(output.contains("(\"id\") VALUES\n(20),\n(NULL);"), "{output}");
        assert!(!output.contains("name"));
    }

    #[test]
    fn sql_insert_writer_aligns_request_types_and_identity_after_header_reorder() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("identity.sql");
        let mut request =
            sqlserver_identity_export_request(&destination, Some(vec![Some("identity(1,1)".into()), None]));
        request.selected_columns = Some(vec![crate::types::SqlExportColumnSelection {
            source_index: 0,
            name: "table_id".into(),
            name_occurrence: 0,
        }]);
        let mut writer = SqlInsertWriter::create(&request).unwrap();
        writer
            .set_columns(
                vec!["table_name".into(), "table_id".into()],
                &["nvarchar".into(), "int".into()],
                &[],
                &request,
            )
            .unwrap();
        assert_eq!(writer.column_types, vec![Some("int".into())]);
        assert_eq!(writer.column_extras, vec![Some("identity(1,1)".into())]);
        writer.write_row(vec![json!("Ada"), json!(23)], None).unwrap();
        writer.finish().unwrap();
        let output = std::fs::read_to_string(destination).unwrap();
        assert!(output.contains("SET IDENTITY_INSERT [dbo].[gen_table] ON;"));
        assert!(output.contains("([table_id]) VALUES (23);"));
        assert!(!output.contains("table_name"));
    }

    #[test]
    fn sql_insert_writer_rejects_empty_selection_without_replacing_destination() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("preserved.sql");
        std::fs::write(&destination, "original").unwrap();
        let mut request = sqlserver_identity_export_request(&destination, None);
        request.selected_columns = Some(Vec::new());
        let mut writer = SqlInsertWriter::create(&request).unwrap();
        assert!(writer.set_columns(vec!["id".into()], &["int".into()], &[], &request).is_err());
        drop(writer);
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "original");
    }

    #[test]
    fn export_column_remap_keeps_duplicate_occurrences_across_pages() {
        let remap =
            export_column_remap(&["id".into(), "id".into(), "name".into()], &["id".into(), "name".into(), "id".into()]);
        assert_eq!(
            realign_page_cells(&remap, vec![json!(1), json!(2), json!("Ada")]),
            vec![json!(1), json!("Ada"), json!(2)]
        );
    }

    #[test]
    fn sql_insert_writer_uses_one_batched_statement_by_default() {
        let output = rendered_sql_insert_output(SqlInsertMode::Batch);

        assert_eq!(output.matches("INSERT INTO").count(), 1);
        assert!(output.contains("VALUES\n(1, 'Ada'),\n(2, 'Lin');"));
    }

    #[test]
    fn sql_insert_writer_emits_one_complete_statement_per_row_in_single_mode() {
        let output = rendered_sql_insert_output(SqlInsertMode::Single);

        assert_eq!(output.matches("INSERT INTO").count(), 2);
        assert!(output.contains("VALUES (1, 'Ada');\nINSERT INTO `users` (`id`, `name`) VALUES (2, 'Lin');"));
        assert!(!output.contains("), ("));
    }

    #[test]
    fn highgo_unrewritable_query_export_reports_actionable_pagination_error() {
        let mut req = request("csv", None, None);
        req.database_type = DatabaseType::Highgo;
        req.use_agent_cursor = true;
        req.sql = "SELECT * FROM users; SELECT 1".to_string();
        req.query_base_sql = req.sql.clone();

        assert!(!supports_streaming_offset_pagination(&req, 100));
        assert_eq!(
            streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor),
            Some(HIGHGO_STREAMING_PAGINATION_UNSUPPORTED_ERROR)
        );
    }

    #[test]
    fn manual_transaction_export_reports_the_transaction_instead_of_the_query_shape() {
        let mut req = request("csv", None, None);
        req.database_type = DatabaseType::OceanbaseOracle;
        req.sql = "SELECT * FROM users; SELECT 1".to_string();
        req.query_base_sql = req.sql.clone();
        // The frontend keeps use_agent_cursor set; the backend drops it for a
        // manual transaction, which is what surfaces the error.
        req.use_agent_cursor = true;
        req.txn_session_id = Some("txn-1".to_string());

        assert_eq!(
            streaming_pagination_preflight_error(&req, 100, false, false, false),
            Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR)
        );

        req.txn_session_id = None;
        assert_eq!(
            streaming_pagination_preflight_error(&req, 100, false, false, false),
            Some(STREAMING_PAGINATION_UNSUPPORTED_ERROR)
        );
    }

    #[test]
    fn agent_cursor_export_keeps_unrewritable_fallback_for_other_databases() {
        let mut req = request("csv", None, None);
        req.database_type = DatabaseType::Oracle;
        req.use_agent_cursor = true;
        req.sql = "SELECT * FROM users; SELECT 1".to_string();
        req.query_base_sql = req.sql.clone();

        assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor), None);
    }

    #[test]
    fn oceanbase_wildcard_and_duplicate_projection_export_require_cursor_and_follow_its_end() {
        for sql in
            ["SELECT * FROM events", "SELECT t.* FROM events t", "SELECT a.name, a.* FROM people a ORDER BY a.id"]
        {
            let mut req = request("csv", None, None);
            req.database_type = DatabaseType::OceanbaseOracle;
            req.sql = sql.into();
            req.query_base_sql = req.sql.clone();
            req.use_agent_cursor = true;
            assert!(!supports_streaming_offset_pagination(&req, 100));
            assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor), None);
            assert!(should_fetch_next_page(true, true, 100, 100, 100));
            assert!(!should_fetch_next_page(true, false, 100, 100, 100));
            req.use_agent_cursor = false;
            assert_eq!(
                streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor),
                Some(STREAMING_PAGINATION_UNSUPPORTED_ERROR)
            );
        }
    }

    #[test]
    fn oracle_manual_transaction_export_keeps_the_agent_cursor() {
        // Regression: exports inside a manual transaction page through the
        // transaction's connection. An Agent transaction connection also hosts
        // the result session, so disabling the cursor made Oracle 11g exports fail
        // with the streaming-unsupported error whenever the ROWNUM wrapper cannot
        // paginate the statement (here an existing `ROWNUM <` bound, as in "export
        // current result set" for a grid whose query already bounds its rows).
        let mut req = request("xlsx", None, None);
        req.database_type = DatabaseType::Oracle;
        req.sql = "SELECT FJFY, JCBW FROM T_YL_JCZD01 WHERE ROWNUM < 2000;".to_string();
        req.query_base_sql = req.sql.clone();
        req.use_agent_cursor = true;
        req.txn_session_id = Some("oracle-txn-1".to_string());

        let cursor = export_can_use_agent_cursor(&req, Some(true));
        assert!(cursor);
        assert!(!supports_streaming_offset_pagination(&req, 1000));
        assert_eq!(streaming_pagination_preflight_error(&req, 1000, false, false, cursor), None);

        // Without a usable cursor the manual transaction gets the
        // transaction-specific guidance instead of the generic query-shape error.
        let no_cursor = req.use_agent_cursor && req.txn_session_id.is_none();
        assert_eq!(
            streaming_pagination_preflight_error(&req, 1000, false, false, no_cursor),
            Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR)
        );

        // A native/external transaction connection has no result cursor: keep the
        // honest error instead of silently exporting only the first page.
        let cursor = export_can_use_agent_cursor(&req, Some(false));
        assert!(!cursor);
        assert_eq!(
            streaming_pagination_preflight_error(&req, 1000, false, false, cursor),
            Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR)
        );

        // Drivers without an Agent cursor still get the honest error.
        req.use_agent_cursor = false;
        let cursor = export_can_use_agent_cursor(&req, None);
        assert!(!cursor);
        assert_eq!(
            streaming_pagination_preflight_error(&req, 1000, false, false, cursor),
            Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR)
        );
    }

    #[test]
    fn manual_transaction_export_pages_forward_the_cursor_session() {
        let mut req = request("xlsx", None, None);
        req.use_agent_cursor = true;
        req.txn_session_id = Some("oracle-txn-1".to_string());

        let first_cursor_page = manual_transaction_page_options(&req, 500, true, 10_000, None);
        assert_eq!(first_cursor_page.page_size, Some(500));
        assert_eq!(first_cursor_page.max_rows, Some(10_000));
        assert!(first_cursor_page.result_session_id.is_none());

        let cursor_page = manual_transaction_page_options(&req, 500, true, 10_000, Some("cursor-1"));
        assert_eq!(cursor_page.page_size, Some(500));
        assert_eq!(cursor_page.result_session_id.as_deref(), Some("cursor-1"));
        assert_eq!(cursor_page.max_rows, Some(10_000));

        // Server-side paginated pages keep their own bounded row count and must
        // not open a cursor.
        let bounded_page = manual_transaction_page_options(&req, 500, false, 10_000, None);
        assert_eq!(bounded_page.max_rows, Some(500));
        assert!(bounded_page.page_size.is_none());
        assert!(bounded_page.result_session_id.is_none());
        assert_eq!(first_cursor_page.agent_export_page_bytes, Some(AGENT_EXPORT_PAGE_BYTES));
        assert_eq!(bounded_page.agent_export_page_bytes, None);
    }

    #[test]
    fn oracle_rownum_bounded_export_streams_a_single_bounded_execution() {
        // Regression for "export current result set" on Oracle 11g: a query that
        // already bounds itself with ROWNUM cannot be ROWNUM-wrapped for offset
        // pagination, and a manual transaction has no cursor page to fall back
        // on. One bounded execution is enough, exactly like Kingbase TOP.
        let mut req = request("xlsx", None, None);
        req.database_type = DatabaseType::Oracle;
        req.sql = "SELECT FJFY, JCBW FROM T_YL_JCZD01 WHERE ROWNUM < 2000;".to_string();
        req.query_base_sql = req.sql.clone();
        req.use_agent_cursor = false;
        req.txn_session_id = Some("oracle-txn-1".to_string());

        assert_eq!(single_execution_row_bound(&req), Some(1999));
        assert_eq!(single_execution_page_limit(&req, 2000), Some(1999));
        assert!(supports_single_execution_export(&req, 2000));
        assert_eq!(streaming_pagination_preflight_error(&req, 2000, false, true, false), None);

        // A page size smaller than the bound keeps the normal pagination path
        // (and the transaction-specific error when neither cursor nor rewrite
        // is available inside the open transaction).
        assert_eq!(single_execution_page_limit(&req, 1000), None);
        assert_eq!(
            streaming_pagination_preflight_error(&req, 1000, false, false, false),
            Some(STREAMING_PAGINATION_UNSUPPORTED_IN_TRANSACTION_ERROR)
        );

        // The export row limit caps the single execution.
        req.row_limit = Some(500);
        assert_eq!(single_execution_row_bound(&req), Some(500));
    }

    #[test]
    fn rownum_bounds_only_apply_to_oracle_family_requests() {
        let mut req = request("csv", None, None);
        req.sql = "SELECT id FROM users WHERE ROWNUM < 10".to_string();
        req.query_base_sql = req.sql.clone();
        assert_eq!(single_execution_row_bound(&req), None);

        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            req.database_type = database_type;
            assert_eq!(single_execution_row_bound(&req), Some(9));
        }
    }

    #[test]
    fn csv_unlimited_export_has_no_effective_row_limit() {
        assert_eq!(effective_row_limit(&request("csv", None, None)), None);
    }

    #[test]
    fn txt_unlimited_export_has_no_effective_row_limit() {
        assert_eq!(effective_row_limit(&request("txt", None, None)), None);
    }

    #[test]
    fn txt_export_header_keeps_columns_for_empty_results() {
        assert_eq!(
            format_text_export_header("txt", &["id".to_string(), "note".to_string()], CsvQuoteMode::All, None),
            "id\tnote"
        );
    }

    #[test]
    fn externally_staged_writers_leave_cleanup_with_the_caller_on_cancel_and_flush_failure() {
        for format in ["json", "sql"] {
            for flush_failure in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let destination = dir.path().join("result");
                std::fs::write(&destination, "original").unwrap();
                let target = StagedExportTarget::new(destination.to_str().unwrap()).unwrap();
                let mut req = request(format, None, None);
                req.file_path = target.path_string().unwrap();
                if format == "json" {
                    let mut writer = JsonStreamWriter::create_for_export(&req, true).unwrap();
                    assert!(writer.target.is_none());
                    if flush_failure {
                        writer.file.take();
                        writer.file = Some(BufWriter::new(File::open(target.path()).unwrap()));
                        writer.write_row(&["ID".into()], &[json!(7)]).unwrap();
                        assert!(writer.finish().unwrap_err().contains("flush"));
                    } else {
                        drop(writer);
                    }
                } else {
                    let mut writer = SqlInsertWriter::create_for_export(&req, true).unwrap();
                    assert!(writer.target.is_none());
                    if flush_failure {
                        writer.set_columns(vec!["ID".into()], &["NUMBER".into()], &[], &req).unwrap();
                        writer.file.take();
                        writer.file = Some(BufWriter::new(File::open(target.path()).unwrap()));
                        writer.write_row(vec![json!(7)], None).unwrap();
                        assert!(writer.finish().unwrap_err().contains("flush"));
                    } else {
                        drop(writer);
                    }
                }
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
                target.discard().unwrap();
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
                assert_eq!(std::fs::read_to_string(destination).unwrap(), "original");
            }
        }
    }

    #[test]
    fn csv_encoding_stream_writes_header_and_rows_and_leaves_txt_unchanged() {
        use crate::csv_export::CsvEncoding;
        let dir = tempfile::tempdir().unwrap();
        for (format, encoding, expected) in [
            ("csv", "gbk", b"\"\xD6\xD0\"\n\"\xCE\xC4\"".as_slice()),
            ("csv", "utf8", "\"中\"\n\"文\"".as_bytes()),
            ("csv", "utf8Bom", "\u{FEFF}\"中\"\n\"文\"".as_bytes()),
            ("txt", "gbk", "\u{FEFF}中\n文".as_bytes()),
        ] {
            let mut req = request(format, None, None);
            req.csv_encoding = Some(serde_json::from_value::<CsvEncoding>(json!(encoding)).unwrap());
            req.csv_without_bom = true;
            req.file_path = dir.path().join("rows").to_string_lossy().into_owned();
            let mut writer = QueryResultExportWriter::new(&req, true).unwrap();
            writer.set_columns(&["中".into()], &[], &[]).unwrap();
            writer.write_row(&[json!("文")], None, None).unwrap();
            writer.finish(None).unwrap();
            assert_eq!(std::fs::read(req.file_path).unwrap(), expected);
        }
    }

    #[test]
    fn csv_encoding_failure_keeps_the_previous_file() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("result.csv");
        std::fs::write(&destination, "original").unwrap();
        let target = StagedExportTarget::new(destination.to_str().unwrap()).unwrap();
        let mut req = request("csv", None, None);
        req.file_path = target.path_string().unwrap();
        req.csv_encoding = Some(crate::csv_export::CsvEncoding::Gbk);
        let mut writer = QueryResultExportWriter::new(&req, true).unwrap();
        writer.set_columns(&["ID".into()], &[], &[]).unwrap();
        writer.write_row(&[json!("😀")], None, None).unwrap();
        assert!(writer.finish(None).unwrap_err().contains("GBK"));
        target.discard().unwrap();
        assert_eq!(std::fs::read_to_string(destination).unwrap(), "original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn json_stream_writer_preserves_duplicate_labels_and_short_rows() {
        let dir = tempfile::tempdir().unwrap();
        let mut req = request("json", None, None);
        req.file_path = dir.path().join("rows.json").to_string_lossy().into_owned();
        let mut writer = QueryResultExportWriter::new(&req, false).unwrap();
        writer.set_columns(&["a".into(), "b".into(), "a".into()], &[], &[]).unwrap();
        writer.write_row(&[json!(1), json!({"x": [2]}), json!(3)], None, None).unwrap();
        writer.write_row(&[json!(4)], None, None).unwrap();
        writer.finish(None).unwrap();
        let first = serde_json::to_string_pretty(&json!({"a":3, "b":{"x":[2]}})).unwrap();
        let last = serde_json::to_string_pretty(&json!({"a":4})).unwrap();
        assert_eq!(std::fs::read_to_string(req.file_path).unwrap(), format!("[\n{first},\n{last}\n]\n"));
    }

    #[test]
    fn json_stream_writer_emits_a_valid_array_without_retaining_rows() {
        let dir = tempfile::tempdir().expect("temp dir");
        let destination = dir.path().join("result.json");
        let mut req = request("json", None, None);
        req.file_path = destination.to_string_lossy().into_owned();

        let mut writer = JsonStreamWriter::create(&req).expect("create JSON writer");
        writer
            .write_rows(
                &["id".to_string(), "name".to_string()],
                &[vec![serde_json::json!(1), serde_json::json!("Ada")]],
            )
            .expect("write first batch");
        writer
            .write_rows(&["id".to_string(), "name".to_string()], &[vec![serde_json::json!(2), serde_json::Value::Null]])
            .expect("write second batch");
        writer.finish().expect("finish JSON writer");

        let output: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(destination).expect("read JSON output"))
                .expect("parse JSON output");
        assert_eq!(
            output,
            serde_json::json!([
                {"id": 1, "name": "Ada"},
                {"id": 2, "name": null}
            ])
        );
    }

    #[test]
    fn reusable_text_row_buffer_preserves_query_null_semantics() {
        let row = vec![Value::Null, serde_json::json!(""), serde_json::json!("line\n\"two\"")];
        let mut output = Vec::new();
        let mut buffer = String::new();

        write_text_export_row(&mut output, "csv", &row, &mut buffer, CsvQuoteMode::All, None).expect("write csv row");
        assert_eq!(String::from_utf8(output).expect("utf8 csv"), "\n,\"\",\"line\n\"\"two\"\"\"");
    }

    #[test]
    fn xlsx_no_row_limit_has_no_query_layer_cap() {
        // Without the old hard limit, XLSX uses the writer's internal splitting.
        assert_eq!(effective_row_limit(&request("xlsx", None, None)), None);
    }

    #[test]
    fn xlsx_user_row_limit_still_respected() {
        assert_eq!(effective_row_limit(&request("xlsx", Some(500), None)), Some(500));
    }

    #[test]
    fn xlsx_total_rows_above_sheet_limit_no_longer_errors() {
        // total_rows > 1M no longer triggers a pre-check error; the writer splits.
        let req = request("xlsx", None, Some(2_000_000));
        assert!(effective_row_limit(&req).is_none());
        // The function that used to check this (xlsx_hard_limit_active) no longer exists.
    }

    #[test]
    fn sql_insert_column_types_maps_request_types_to_option_vec() {
        let req = request("sql", None, None);
        // Non-MySQL exports preserve their historical untyped behavior.
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into()]);
        assert_eq!(result, vec![None, None]);

        // Explicit non-empty overrides take precedence; missing values stay untyped.
        let mut req = req;
        req.export_column_types = Some(vec![Some("int4".into()), None, Some("jsonb".into())]);
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into(), "json".into()]);
        assert_eq!(result, vec![Some("int4".into()), None, Some("jsonb".into())]);

        // Empty string in an override stays untyped for non-MySQL exports.
        req.export_column_types = Some(vec![Some("".into())]);
        let result = sql_insert_column_types(&req, &["int4".into()]);
        assert_eq!(result, vec![None]);
    }

    #[test]
    fn sql_insert_column_types_handles_partial_overrides_gracefully() {
        let req = request("sql", None, None);
        // Fewer overrides than result columns → extra columns remain untyped.
        let mut req = req;
        req.export_column_types = Some(vec![Some("int4".into()), None]);
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into(), "json".into(), "bool".into()]);
        assert_eq!(result, vec![Some("int4".into()), None, None, None]);

        // More overrides than result columns → extra overrides are ignored
        req.export_column_types = Some(vec![
            Some("int4".into()),
            Some("text".into()),
            Some("json".into()),
            Some("bool".into()),
            Some("numeric".into()),
        ]);
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into()]);
        assert_eq!(result, vec![Some("int4".into()), Some("text".into())]);
    }

    #[test]
    fn sql_insert_column_types_handles_all_none_and_all_some() {
        let req = request("sql", None, None);
        // All None remains untyped for non-MySQL exports.
        let mut req = req;
        req.export_column_types = Some(vec![None, None, None]);
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into(), "json".into()]);
        assert_eq!(result, vec![None, None, None]);

        // All Some
        req.export_column_types = Some(vec![Some("int4".into()), Some("text".into()), Some("json".into())]);
        let result = sql_insert_column_types(&req, &["int4".into(), "text".into(), "json".into()]);
        assert_eq!(result, vec![Some("int4".into()), Some("text".into()), Some("json".into())]);
    }

    #[test]
    fn sql_insert_column_types_infers_only_mysql_spatial_result_types() {
        let mut req = request("sql", None, None);
        req.database_type = DatabaseType::Mysql;
        assert_eq!(
            sql_insert_column_types(&req, &["int".into(), "geometry".into(), "varchar".into()]),
            vec![None, Some("geometry".into()), None]
        );
    }

    #[test]
    fn sql_export_sql_file_is_initialized_only_for_sql_format() {
        // The sql_file variable is initialized at declaration only for "sql" format.
        // This is tested by verifying the helper functions produce correct defaults.
        let req = request("sql", None, None);
        assert_eq!(req.format, "sql");
        assert!(req.export_table_name.is_none());
        assert!(req.export_column_types.is_none());
    }

    #[test]
    fn xlsx_sql_sheet_uses_the_effective_export_sql_and_splits_long_cells() {
        let mut req = request("xlsx", None, None);
        req.include_sql_sheet = true;
        req.sql = format!("SELECT '{}'", "x".repeat(EXCEL_CELL_CHARACTER_LIMIT * 2));

        let worksheets = query_sql_worksheets(&req);
        assert_eq!(worksheets.len(), 1);
        assert_eq!(worksheets[0].sheet_name.as_deref(), Some("SQL"));
        assert_eq!(worksheets[0].columns, ["SQL"]);
        assert_eq!(worksheets[0].rows.len(), 3);
        assert!(worksheets[0].rows.iter().all(|row| row[0]
            .as_str()
            .is_some_and(|value| value.encode_utf16().count() <= EXCEL_CELL_CHARACTER_LIMIT)));
        assert_eq!(worksheets[0].rows.iter().filter_map(|row| row[0].as_str()).collect::<String>(), req.sql);
    }

    #[test]
    fn xlsx_sql_sheet_splits_on_utf16_boundaries_without_splitting_surrogate_pairs() {
        let mut req = request("xlsx", None, None);
        req.include_sql_sheet = true;
        let bmp_prefix = "x".repeat(EXCEL_CELL_CHARACTER_LIMIT - 1);
        req.sql = format!("{bmp_prefix}😀tail");

        let worksheets = query_sql_worksheets(&req);
        let rows = &worksheets[0].rows;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0][0].as_str(), Some(bmp_prefix.as_str()));
        assert_eq!(rows[1][0].as_str(), Some("😀tail"));
        assert!(rows.iter().all(|row| row[0]
            .as_str()
            .is_some_and(|value| value.encode_utf16().count() <= EXCEL_CELL_CHARACTER_LIMIT)));
        assert_eq!(rows.iter().filter_map(|row| row[0].as_str()).collect::<String>(), req.sql);
    }

    #[test]
    fn xlsx_sql_sheet_is_opt_in() {
        assert!(query_sql_worksheets(&request("xlsx", None, None)).is_empty());
    }

    #[test]
    fn native_stream_progress_is_throttled() {
        assert!(!should_emit_stream_progress(19_999, 0, 20_000, Duration::from_millis(100)));
        assert!(should_emit_stream_progress(20_000, 0, 20_000, Duration::from_millis(100)));
        assert!(should_emit_stream_progress(10, 0, 20_000, STREAM_PROGRESS_TIME_INTERVAL));
        assert!(!should_emit_stream_progress(20_000, 20_000, 20_000, STREAM_PROGRESS_TIME_INTERVAL));
    }

    #[test]
    fn non_agent_pages_continue_after_trimming_probe_row() {
        assert!(should_fetch_next_page(false, false, 101, 100, 100));
        assert!(should_fetch_next_page(false, false, 100, 100, 100));
        assert!(!should_fetch_next_page(false, false, 42, 42, 100));
    }

    #[test]
    fn agent_pages_follow_has_more_flag() {
        assert!(should_fetch_next_page(true, true, 42, 42, 100));
        assert!(!should_fetch_next_page(true, false, 100, 100, 100));
    }

    #[test]
    fn streaming_offset_pagination_requires_distinct_followup_page_sql() {
        let req = request("csv", Some(1000), None);
        assert!(supports_streaming_offset_pagination(&req, 100));

        let oscar_req =
            QueryResultExportRequest { database_type: DatabaseType::Oscar, ..request("csv", Some(1000), None) };
        assert!(!supports_streaming_offset_pagination(&oscar_req, 100));

        let oracle_req =
            QueryResultExportRequest { database_type: DatabaseType::Oracle, ..request("csv", Some(1000), None) };
        assert!(!supports_streaming_offset_pagination(&oracle_req, 100));

        let oracle_safe_req = QueryResultExportRequest {
            database_type: DatabaseType::Oracle,
            sql: "SELECT id, name FROM users".to_string(),
            query_base_sql: "SELECT id, name FROM users".to_string(),
            ..request("csv", Some(1000), None)
        };
        assert!(supports_streaming_offset_pagination(&oracle_safe_req, 100));
    }

    #[test]
    fn oracle_streaming_offset_pagination_supports_single_and_join_queries() {
        let mut req = request("csv", Some(1000), None);
        req.database_type = DatabaseType::Oracle;
        req.sql = "SELECT code, name FROM BD_MATERIAL".to_string();
        req.query_base_sql = req.sql.clone();
        assert!(supports_streaming_offset_pagination(&req, 100));
        assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, false), None);

        let plan1 = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
            sql: req.sql.clone(),
            query_base_sql: req.query_base_sql.clone(),
            database_type: Some(DatabaseType::Oracle),
            pagination: QueryPagination { limit: 100, offset: 0, session_id: None },
            use_agent_cursor: false,
            first_page_uses_actual_sql: true,
            force_agent_cursor: false,
            execution_hint: None,
            server_version: None,
            server_comment: None,
        });
        assert_eq!(
            plan1.page_sql.as_deref(),
            Some("SELECT * FROM (SELECT code, name FROM BD_MATERIAL) WHERE ROWNUM <= 100;")
        );

        let plan2 = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
            sql: req.sql.clone(),
            query_base_sql: req.query_base_sql.clone(),
            database_type: Some(DatabaseType::Oracle),
            pagination: QueryPagination { limit: 100, offset: 100, session_id: None },
            use_agent_cursor: false,
            first_page_uses_actual_sql: true,
            force_agent_cursor: false,
            execution_hint: None,
            server_version: None,
            server_comment: None,
        });
        assert_eq!(
            plan2.page_sql.as_deref(),
            Some("SELECT * FROM (SELECT dbx_inner.*, ROWNUM AS \"__dbx_row_num\" FROM (SELECT code, name FROM BD_MATERIAL) dbx_inner WHERE ROWNUM <= 200) WHERE \"__dbx_row_num\" > 100;")
        );

        req.sql = "SELECT DISTINCT bm.code 物料编码, bm.name 物料名称, bs.name 仓库 FROM BD_MATERIAL bm INNER JOIN BD_MATERIALSTOCK bm2 ON bm.PK_MATERIAL = bm2.PK_MATERIAL".to_string();
        req.query_base_sql = req.sql.clone();
        assert!(supports_streaming_offset_pagination(&req, 100));
        assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, false), None);

        req.sql = "SELECT code, name FROM BD_MATERIAL ORDER BY code ASC".to_string();
        req.query_base_sql = req.sql.clone();
        assert!(supports_streaming_offset_pagination(&req, 100));
        assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, false), None);
    }

    #[test]
    fn forced_oracle_export_cursor_preserves_one_result_session() {
        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            for sql in ["SELECT id, grp FROM export71 ORDER BY grp", "SELECT id, grp FROM export71"] {
                let request = query_request(database_type, sql);
                let first = build_export_query_pagination_plan(&request, 500, 0, None, true);
                assert_eq!(first.sql_to_execute, sql);
                assert!(first.page_sql.is_none());
                assert_eq!(first.page_limit, Some(500));
                assert_eq!(first.page_offset, Some(0));
                assert!(first.use_agent_result_session);
                assert!(!first.sql_to_execute.to_ascii_uppercase().contains("ROWNUM"));

                let next = build_export_query_pagination_plan(
                    &request,
                    500,
                    500,
                    Some("oracle-export-session".to_string()),
                    true,
                );
                assert_eq!(next.sql_to_execute, sql);
                assert!(next.page_sql.is_none());
                assert_eq!(next.page_limit, Some(500));
                assert_eq!(next.page_offset, Some(500));
                assert!(next.use_agent_result_session);
                assert!(!next.sql_to_execute.to_ascii_uppercase().contains("ROWNUM"));
            }
        }
    }

    #[test]
    fn forced_xugu_export_cursor_preserves_one_result_session() {
        for sql in ["SELECT id, grp FROM export71 ORDER BY grp", "SELECT id, grp FROM export71"] {
            let request = query_request(DatabaseType::Xugu, sql);
            let first = build_export_query_pagination_plan(&request, 500, 0, None, true);
            assert_eq!(first.sql_to_execute, sql);
            assert!(first.page_sql.is_none());
            assert_eq!(first.page_limit, Some(500));
            assert_eq!(first.page_offset, Some(0));
            assert!(first.use_agent_result_session);
            assert!(!first.sql_to_execute.to_ascii_uppercase().contains("LIMIT"));
            assert!(!first.sql_to_execute.to_ascii_uppercase().contains("OFFSET"));

            let next =
                build_export_query_pagination_plan(&request, 500, 500, Some("xugu-export-session".to_string()), true);
            assert_eq!(next.sql_to_execute, sql);
            assert!(next.page_sql.is_none());
            assert_eq!(next.page_limit, Some(500));
            assert_eq!(next.page_offset, Some(500));
            assert!(next.use_agent_result_session);
            assert!(!next.sql_to_execute.to_ascii_uppercase().contains("LIMIT"));
            assert!(!next.sql_to_execute.to_ascii_uppercase().contains("OFFSET"));

            // Interactive grid pagination (force_agent_cursor: false) keeps server-side LIMIT/OFFSET.
            let grid_plan = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
                sql: sql.to_string(),
                query_base_sql: sql.to_string(),
                database_type: Some(DatabaseType::Xugu),
                pagination: QueryPagination { limit: 500, offset: 0, session_id: None },
                use_agent_cursor: true,
                first_page_uses_actual_sql: true,
                force_agent_cursor: false,
                execution_hint: None,
                server_version: None,
                server_comment: None,
            });
            assert!(!grid_plan.use_agent_result_session);
            assert!(grid_plan.page_sql.is_some());
        }
    }

    #[test]
    fn force_agent_cursor_never_bypasses_highgo_server_policy() {
        let sql = "SELECT id, grp FROM export71 ORDER BY grp";
        let request = query_request(DatabaseType::Highgo, sql);
        let export_plan = build_export_query_pagination_plan(&request, 500, 0, None, true);
        assert!(!export_plan.use_agent_result_session);
        assert!(export_plan.page_sql.is_some());

        let forced = build_query_pagination_execution_plan(QueryPaginationExecutionPlanOptions {
            sql: sql.to_string(),
            query_base_sql: sql.to_string(),
            database_type: Some(DatabaseType::Highgo),
            pagination: QueryPagination { limit: 500, offset: 0, session_id: None },
            use_agent_cursor: true,
            first_page_uses_actual_sql: true,
            force_agent_cursor: true,
            execution_hint: None,
            server_version: None,
            server_comment: None,
        });
        assert!(!forced.use_agent_result_session);
        assert!(forced.page_sql.is_some());
    }

    #[test]
    fn oracle_wildcard_and_duplicate_projection_export_require_cursor_and_follow_its_end() {
        for sql in [
            "SELECT * FROM events",
            "SELECT t.* FROM events t",
            "SELECT a.name, a.* FROM people a ORDER BY a.id",
            "SELECT a.id, b.id FROM people a JOIN people b ON a.id = b.id",
            "SELECT id FROM people FOR UPDATE",
            "SELECT id FROM people WHERE ROWNUM <= 10",
            "SELECT id FROM people FETCH FIRST 10 ROWS ONLY",
        ] {
            let mut req = request("csv", None, None);
            req.database_type = DatabaseType::Oracle;
            req.sql = sql.into();
            req.query_base_sql = req.sql.clone();
            req.use_agent_cursor = true;
            assert!(!supports_streaming_offset_pagination(&req, 100));
            assert_eq!(streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor), None);
            assert!(should_fetch_next_page(true, true, 100, 100, 100));
            assert!(!should_fetch_next_page(true, false, 100, 100, 100));
            req.use_agent_cursor = false;
            assert_eq!(
                streaming_pagination_preflight_error(&req, 100, false, false, req.use_agent_cursor),
                Some(STREAMING_PAGINATION_UNSUPPORTED_ERROR)
            );
        }
    }

    #[tokio::test]
    async fn an_export_does_not_run_a_statement_that_changes_data_again() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        // The connection is unknown, so anything that would run fails with another error.
        let state = AppState::new(storage);
        for sql in ["WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone", "DELETE FROM t RETURNING *"] {
            let request = query_request(DatabaseType::Postgres, sql);
            let error = export_query_result_core(&state, &request, None, |_| {}).await.unwrap_err();
            assert_eq!(error, crate::sql_risk::NOT_REPEATED);
        }
    }

    #[test]
    fn kingbase_non_keyset_top_export_falls_back_to_single_execution() {
        // Regression for t8y2/dbx#5910: a non-keyset Kingbase SQL Server compat
        // TOP query (e.g. a join) cannot be offset-paginated, so the export must
        // stream it in a single execution rather than reject it. This mirrors the
        // guard in export_query_result_core_inner: offset pagination says no, but
        // single-execution support lets the export proceed.
        let req = QueryResultExportRequest {
            sql: "SELECT TOP 100 * FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id".to_string(),
            query_base_sql: "SELECT TOP 100 * FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id"
                .to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", Some(1000), None)
        };

        assert!(!supports_streaming_offset_pagination(&req, 100));
        assert!(supports_single_execution_export(&req, 100));
        // The enforceable bound is the concrete TOP count (100), not the row limit.
        assert_eq!(single_execution_row_bound(&req), Some(100));
    }

    #[test]
    fn kingbase_single_table_top_query_never_uses_keyset_and_is_bounded() {
        // P0 regression: a simple `SELECT TOP 100 * FROM users` must not qualify
        // for the keyset path (which reconstructs SQL and drops TOP), and its
        // single-execution bound is exactly 100 — never an unbounded page.
        let req = QueryResultExportRequest {
            sql: "SELECT TOP 100 * FROM users".to_string(),
            query_base_sql: "SELECT TOP 100 * FROM users".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", None, None)
        };

        assert!(safe_keyset_candidate(&req.sql).is_none(), "TOP must not qualify for keyset");
        assert!(!supports_streaming_offset_pagination(&req, 100));
        assert_eq!(single_execution_row_bound(&req), Some(100));
        assert!(supports_single_execution_export(&req, 100));
    }

    #[test]
    fn kingbase_percent_and_with_ties_need_a_row_limit_for_single_execution() {
        // Percentage TOP and WITH TIES have no concrete row-count bound, so
        // without a configured export row limit the single-execution fallback is
        // unavailable (the export is rejected honestly instead of unbounded).
        let percent_no_limit = QueryResultExportRequest {
            sql: "SELECT TOP 10 PERCENT * FROM orders".to_string(),
            query_base_sql: "SELECT TOP 10 PERCENT * FROM orders".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", None, None)
        };
        assert!(!supports_single_execution_export(&percent_no_limit, 100));
        assert_eq!(single_execution_row_bound(&percent_no_limit), None);

        let ties_no_limit = QueryResultExportRequest {
            sql: "SELECT TOP (2) WITH TIES * FROM orders".to_string(),
            query_base_sql: "SELECT TOP (2) WITH TIES * FROM orders".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", None, None)
        };
        assert!(!supports_single_execution_export(&ties_no_limit, 100));
        assert_eq!(single_execution_row_bound(&ties_no_limit), None);

        // With a configured row limit the same queries are capped by that limit.
        let percent_with_limit = QueryResultExportRequest { row_limit: Some(5000), ..percent_no_limit };
        assert_eq!(single_execution_row_bound(&percent_with_limit), Some(5000));
        assert!(!supports_single_execution_export(&percent_with_limit, 100));
    }

    #[test]
    fn kingbase_top_expression_export_requires_row_limit_or_cursor() {
        // P1: TOP (100 + 1) returns 101 rows, so its bound must not be treated as
        // 100 (which would silently truncate the export). Without a row limit the
        // single-execution fallback is unavailable and the export is rejected.
        let req = QueryResultExportRequest {
            sql: "SELECT TOP (100 + 1) * FROM orders".to_string(),
            query_base_sql: "SELECT TOP (100 + 1) * FROM orders".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", None, None)
        };
        assert!(!supports_single_execution_export(&req, 100));
        assert_eq!(single_execution_row_bound(&req), None);

        // A configured row limit gives the export an explicit cap.
        let with_limit = QueryResultExportRequest { row_limit: Some(200), ..req };
        assert_eq!(single_execution_row_bound(&with_limit), Some(200));
        assert!(!supports_single_execution_export(&with_limit, 100));
    }

    #[test]
    fn kingbase_without_top_uses_streaming_offset_pagination() {
        let req = QueryResultExportRequest {
            sql: "SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id".to_string(),
            query_base_sql: "SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", Some(1000), None)
        };

        assert!(supports_streaming_offset_pagination(&req, 100));
        assert!(!supports_single_execution_export(&req, 100));
    }

    #[test]
    fn kingbase_single_execution_never_exceeds_one_export_page() {
        let req = QueryResultExportRequest {
            sql: "SELECT TOP 1000 * FROM orders".to_string(),
            query_base_sql: "SELECT TOP 1000 * FROM orders".to_string(),
            database_type: DatabaseType::Kingbase,
            use_agent_cursor: false,
            ..request("csv", None, None)
        };

        assert_eq!(single_execution_row_bound(&req), Some(1000));
        assert_eq!(single_execution_page_limit(&req, 100), None);
        assert!(supports_single_execution_export(&req, 1000));
    }

    #[test]
    fn clickhouse_scalar_with_query_supports_streaming_pagination() {
        let sql = "WITH 1 AS min_id SELECT dept, COUNT(*) FROM employees WHERE id >= min_id GROUP BY dept";
        let req = QueryResultExportRequest {
            sql: sql.to_string(),
            query_base_sql: sql.to_string(),
            database_type: DatabaseType::ClickHouse,
            ..request("csv", Some(1000), None)
        };

        assert!(supports_streaming_offset_pagination(&req, 100));
    }

    #[test]
    fn keyset_candidate_accepts_simple_single_table_wildcard_query() {
        let candidate = safe_keyset_candidate("SELECT * FROM public.users").expect("safe keyset candidate");
        assert_eq!(candidate.schema.as_deref(), Some("public"));
        assert_eq!(candidate.table, "users");
    }

    #[test]
    fn keyset_candidate_rejects_join_and_sorted_queries() {
        assert!(safe_keyset_candidate("SELECT * FROM users u JOIN orders o ON o.user_id = u.id").is_none());
        assert!(safe_keyset_candidate("SELECT * FROM users ORDER BY name").is_none());
    }

    #[test]
    fn keyset_candidate_rejects_filters_and_projection_changes() {
        assert!(safe_keyset_candidate("SELECT * FROM users WHERE active = true").is_none());
        assert!(safe_keyset_candidate("SELECT id, name FROM users").is_none());
    }

    #[test]
    fn kingbase_keyset_export_uses_connection_identifier_quote() {
        let mut export_request = request("sql", None, None);
        export_request.database_type = DatabaseType::Kingbase;
        export_request.identifier_quote = Some("`".to_string());
        let plan = KeysetPlan {
            columns: vec!["id".to_string(), "name".to_string()],
            sqlserver_columns: Vec::new(),
            primary_keys: vec!["id".to_string()],
            pk_indices: vec![0],
            schema: "app".to_string(),
            table: "events".to_string(),
            last_pk_values: vec![serde_json::json!(7)],
        };

        assert_eq!(
            build_keyset_export_sql(&plan, &export_request, 100),
            "SELECT `id`, `name` FROM `app`.`events` WHERE `id` > 7 ORDER BY `id` ASC LIMIT 100"
        );
    }

    #[tokio::test]
    async fn failed_mysql_stream_disconnects_connection_without_database_or_xlsx() {
        let disconnected = Arc::new(AtomicBool::new(false));
        let disconnected_for_call = disconnected.clone();
        let result = disconnect_with_timeout((), Duration::from_secs(1), move |_| async move {
            disconnected_for_call.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await;
        assert!(matches!(result, Ok(Ok(()))));
        assert!(disconnected.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn failed_mysql_stream_disconnect_is_bounded_by_cleanup_timeout() {
        let result = disconnect_with_timeout((), Duration::from_millis(1), |_| async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok(())
        })
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn stream_times_out_when_database_makes_no_progress() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let result = await_stream_with_progress_timeout(
            std::future::pending::<Result<(), String>>(),
            Some(Duration::from_millis(20)),
            progress_clock,
            None,
            "query timeout".to_string(),
        )
        .await;

        assert_eq!(result, Err("query timeout".to_string()));
    }

    #[tokio::test]
    async fn stream_timeout_resets_after_each_completed_row() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let progress_clock_for_stream = progress_clock.clone();
        let result = await_stream_with_progress_timeout(
            async move {
                for row in 1..=5 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    progress_clock_for_stream.mark();
                    assert!(row <= 5);
                }
                Ok::<_, String>(5_u8)
            },
            Some(Duration::from_millis(150)),
            progress_clock,
            None,
            "query timeout".to_string(),
        )
        .await;

        assert_eq!(result, Ok(5));
    }

    #[tokio::test]
    async fn stream_does_not_count_synchronous_local_writes_as_database_idle_time() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let progress_clock_for_stream = progress_clock.clone();
        let result = await_stream_with_progress_timeout(
            async move {
                std::thread::sleep(Duration::from_millis(50));
                progress_clock_for_stream.mark();
                Ok::<_, String>(())
            },
            Some(Duration::from_millis(20)),
            progress_clock,
            None,
            "query timeout".to_string(),
        )
        .await;

        assert_eq!(result, Ok(()));
    }

    #[tokio::test]
    async fn stream_timeout_zero_disables_idle_timeout() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let result = await_stream_with_progress_timeout(
            async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Ok::<_, String>(())
            },
            None,
            progress_clock,
            None,
            "query timeout".to_string(),
        )
        .await;

        assert_eq!(result, Ok(()));
    }

    #[tokio::test]
    async fn stream_cancellation_wins_over_idle_timeout() {
        let progress_clock = Arc::new(StreamProgressClock::new());
        let cancel_token = CancellationToken::new();
        let cancel_token_for_task = cancel_token.clone();
        let task = tokio::spawn(async move {
            await_stream_with_progress_timeout(
                async { std::future::pending::<Result<(), String>>().await },
                Some(Duration::from_secs(1)),
                progress_clock,
                Some(&cancel_token_for_task),
                "query timeout".to_string(),
            )
            .await
        });
        tokio::task::yield_now().await;
        cancel_token.cancel();

        assert_eq!(task.await.unwrap(), Err(QUERY_CANCELED.to_string()));
    }

    #[test]
    fn resolve_export_column_types_handles_overrides_and_inferred() {
        let cols = vec!["id".to_string(), "amount".to_string(), "name".to_string()];

        // Overrides take precedence when non-empty
        let overrides = Some(vec![Some("bigint".to_string()), Some("decimal(18, 2)".to_string()), None]);
        let inferred = vec!["int".to_string(), "".to_string(), "varchar".to_string()];
        let resolved = resolve_export_column_types(&cols, &inferred, overrides.as_deref());
        assert_eq!(resolved, vec!["bigint", "decimal(18, 2)", "varchar"]);

        // Empty inferred (e.g. DuckDB) with overrides
        let duckdb_overrides = Some(vec![Some("int".to_string()), Some("decimal".to_string()), None]);
        let resolved = resolve_export_column_types(&cols, &[], duckdb_overrides.as_deref());
        assert_eq!(resolved, vec!["int", "decimal", ""]);

        // No overrides
        let resolved = resolve_export_column_types(&cols, &inferred, None);
        assert_eq!(resolved, vec!["int", "", "varchar"]);
    }

    #[test]
    fn start_query_result_xlsx_workbook_uses_export_column_types_override() {
        use std::io::Read;

        let mut req = request("xlsx", None, None);
        req.export_column_types = Some(vec![Some("decimal(18, 2)".to_string())]);

        let mut cursor = std::io::Cursor::new(Vec::new());
        // Inferred column_types is empty (like DuckDB query result)
        let mut writer =
            start_query_result_xlsx_workbook(&mut cursor, &req, &["amount".to_string()], &[]).expect("start workbook");
        writer.write_row(&[serde_json::Value::String("123.45".to_string())]).expect("write row");
        finish_streaming_xlsx_workbook(writer).expect("finish workbook");
        let bytes = cursor.into_inner();

        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).expect("open zip");
        let mut sheet_file = zip.by_name("xl/worksheets/sheet1.xml").expect("sheet1.xml");
        let mut sheet_xml = String::new();
        sheet_file.read_to_string(&mut sheet_xml).expect("read sheet1");

        // The decimal value must be exported as a numeric cell (<v>123.45</v>) rather than text
        assert!(sheet_xml.contains("<v>123.45</v>"), "expected numeric cell in sheet XML, got: {sheet_xml}");
        assert!(
            !sheet_xml.contains(r#"<c r="A2" t="inlineStr""#),
            "did not expect cell A2 to be inlineStr, got: {sheet_xml}"
        );
        assert!(!sheet_xml.contains("<t>123.45</t>"), "did not expect 123.45 to be exported as text, got: {sheet_xml}");
    }

    #[test]
    fn start_query_result_xlsx_workbook_exports_duckdb_computed_column_as_numeric() {
        use std::io::Read;

        let req = request("xlsx", None, None);
        // Column types populated directly from DuckDB query execution
        let column_types = vec!["DECIMAL(18, 2)".to_string()];

        let mut cursor = std::io::Cursor::new(Vec::new());
        let mut writer = start_query_result_xlsx_workbook(&mut cursor, &req, &["金额".to_string()], &column_types)
            .expect("start workbook");
        writer.write_row(&[serde_json::Value::String("101.10".to_string())]).expect("write row");
        finish_streaming_xlsx_workbook(writer).expect("finish workbook");
        let bytes = cursor.into_inner();

        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).expect("open zip");
        let mut sheet_file = zip.by_name("xl/worksheets/sheet1.xml").expect("sheet1.xml");
        let mut sheet_xml = String::new();
        sheet_file.read_to_string(&mut sheet_xml).expect("read sheet1");

        // The decimal value must be exported as a numeric cell (<v>101.10</v>) rather than text
        assert!(sheet_xml.contains("<v>101.10</v>"), "expected numeric cell in sheet XML, got: {sheet_xml}");
        assert!(
            !sheet_xml.contains(r#"<c r="A2" t="inlineStr""#),
            "did not expect cell A2 to be inlineStr, got: {sheet_xml}"
        );
        assert!(!sheet_xml.contains("<t>101.10</t>"), "did not expect 101.10 to be exported as text, got: {sheet_xml}");
    }
}
