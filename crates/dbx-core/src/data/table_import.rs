use super::ROW_BATCH_TARGET_BYTES;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read as IoRead, Seek, SeekFrom, Write as IoWrite};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::{Duration, Instant, UNIX_EPOCH};

use calamine::{
    open_workbook_auto, CellType, Data, DataRef, ExcelDateTime, Range, Reader as CalamineReader,
    ReaderRef as CalamineReaderRef,
};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader as XmlReader;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use sqlparser::ast::{
    DataType, Expr, FunctionArg, FunctionArgExpr, FunctionArguments, Ident, Insert, ObjectName, ObjectNamePart,
    SetExpr, Statement, TableObject, UnaryOperator, Value as SqlValue,
};
use sqlparser::dialect::{GenericDialect, MsSqlDialect, MySqlDialect, OracleDialect, PostgreSqlDialect, SQLiteDialect};
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, Tokenizer};

use crate::connection::{task_client_session_id, AppState, PoolKind};
use crate::csv_export::strip_formula_guard;
#[cfg(feature = "duckdb-sidecar")]
use crate::db;
use crate::db::agent_driver::AgentCapability;
use crate::db::turso_driver::TursoStatementError;
use crate::models::connection::{ConnectionConfig, DatabaseType};
use crate::sql::SqlParsingOptions;
use crate::sql_file_import::{SqlFileStreamDecoder, StreamingSqlFileSplitter};
use crate::transfer::{
    escape_value_typed, execute_on_pool, execute_turso_write_on_pool, generate_insert_typed_from_value_rows,
    get_columns_for_transfer, normalize_integer_literal, normalize_thousands_numeric_literal, qualified_table,
    quote_identifier, supports_primary_key_upsert, SqlBatchLimits,
};

mod delimited_reader;
use delimited_reader::DelimitedReader;

pub const DEFAULT_PREVIEW_LIMIT: usize = 50;
pub const DEFAULT_BATCH_SIZE: usize = 500;
pub const CREATE_TABLE_INFERENCE_ROWS: usize = 100;
/// 分隔文本、`.sql` 脚本与 JSON 都已改为流式解析，不再受体积上限约束；
/// `.xlsx`/`.xlsm` 的预览与导入同样按增量方式读取工作表；
/// 该上限只保留给仍然需要整份物化的旧版 `.xls`，以及被显式标记为 Excel 的其他文件。
pub const MAX_NON_STREAMING_IMPORT_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_LEGACY_XLS_IMPORT_BYTES: u64 = 50 * 1024 * 1024;
const IMPORT_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

// JSON 导入的行形状既决定列清单也决定错误文案，内存版与流式版共用同一批常量，
// 避免两条解析路径对同一种输入给出不同提示。
const JSON_IMPORT_MUST_BE_OBJECT_OR_ARRAY: &str = "JSON import must be an object or an array";
const JSON_IMPORT_NO_ROWS: &str = "Import file has no rows";
const JSON_IMPORT_NO_COLUMNS: &str = "Import file has no columns";
const JSON_IMPORT_OBJECT_ROWS_REQUIRED: &str =
    "JSON import is configured for object rows, but at least one row is not an object";
const JSON_IMPORT_ARRAY_ROWS_REQUIRED: &str =
    "JSON import is configured for array rows, but at least one row is not an array";
const JSON_IMPORT_MIXED_ROW_SHAPES: &str =
    "JSON rows must all be objects or all be arrays; mixed row shapes are not supported";
// Keep preview parsing bounded even when an XLSX dimension declares a huge sparse range.
const MAX_FAST_PREVIEW_CELLS: usize = 100_000;
// Shared strings stay in memory for small workbooks and spill to an indexed temp file for large ones.
const MAX_IN_MEMORY_XLSX_SHARED_STRINGS_BYTES: u64 = 8 * 1024 * 1024;
const MAX_XLSX_SHARED_STRINGS_BYTES: u64 = 1024 * 1024 * 1024;
const XLSX_SHARED_STRING_CACHE_ENTRIES: usize = 4096;
const XLSX_SHARED_STRING_CACHE_BYTES: usize = 8 * 1024 * 1024;
const XLSX_CANCELLABLE_READ_CHUNK_BYTES: usize = 64 * 1024;
const XLSX_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(25);
// INSERT ALL has a practical statement-size limit on Oracle, even when the requested batch is larger.
const MAX_ORACLE_IMPORT_BATCH_ROWS: usize = 500;
const SQLITE_APPEND_COMMIT_ROWS: usize = 10_000;
const SQLITE_APPEND_COMMIT_SQL_BYTES: usize = 8 * 1024 * 1024;
const POSTGRES_COPY_TARGET_BYTES: usize = 8 * 1024 * 1024;
const POSTGRES_COPY_MAX_ROWS: usize = 50_000;
// Bound the additional memory used while converting one source row into owned
// NVARCHAR staging values. The source JSON batch remains owned by the parser;
// the bulk path must never add a second, batch-sized string matrix beside it.
const SQLSERVER_BULK_ROW_MEMORY_BYTES: usize = 16 * 1024 * 1024;
const SQL_IMPORT_EXPRESSION_KEY: &str = "$dbxSqlImportExpression";
const SQL_IMPORT_CURRENT_TIMESTAMP: &str = "currentTimestamp";
const SQL_IMPORT_HEX_LITERAL_KEY: &str = "$dbxSqlImportHexLiteral";
/// 预览只展示二进制值的前 64 字节，避免把整个 BLOB 送进界面。
const SQL_IMPORT_PREVIEW_HEX_DIGITS: usize = 128;
/// 探测 INSERT 目标表名时只看语句开头，不为整条多行 INSERT 做词法分析。
const SQL_IMPORT_TABLE_PROBE_BYTES: usize = 8 * 1024;
/// Upper bound on the failed rows reported back to the UI. A pathological import
/// can fail on every row, and shipping millions of records through one progress
/// payload would stall the backend without helping the user.
const IMPORT_FAILURE_RECORD_LIMIT: usize = 1000;

pub fn table_import_client_session_id(import_id: &str) -> String {
    task_client_session_id("table-import", import_id)
}

/// Execution id registered with `RunningQueries` for the whole duration of an import.
///
/// Background pool maintenance (the keepalive probe, connection health refresh, idle
/// reclamation) consults `is_pool_active` before touching a pool. An import keeps a
/// connection checked out for the entire run — a session-scoped pool has exactly one
/// connection — so without this registration the pool looks idle while it is in use.
fn table_import_execution_id(import_id: &str) -> String {
    format!("table-import-exec:{import_id}")
}

#[derive(Debug, Clone)]
pub struct ParsedImportFile {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub total_rows: usize,
    // Only SQL parsing can assign this meaning to otherwise ordinary JSON objects.
    sql_hex_literals: bool,
    pub effective_encoding: Option<TableImportTextEncoding>,
}

impl ParsedImportFile {
    /// Build input from already materialized data rows without SQL literals.
    pub fn from_rows(columns: Vec<String>, rows: Vec<Vec<serde_json::Value>>) -> Self {
        Self { columns, total_rows: rows.len(), rows, sql_hex_literals: false, effective_encoding: None }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportSqlBatch {
    pub sql: String,
    pub row_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportGenerator {
    Uuid,
    #[serde(rename = "uuid_simple", alias = "uuidNoHyphens", alias = "uuid_no_hyphens", alias = "uuid32")]
    UuidSimple,
    #[serde(rename = "current_timestamp", alias = "currentTimestamp", alias = "now")]
    CurrentTimestamp,
    #[serde(rename = "current_date", alias = "currentDate")]
    CurrentDate,
    #[serde(rename = "sequence", alias = "autoIncrement", alias = "auto_increment")]
    Sequence,
    /// 用户手填的固定常量，线路编码为 `fixed:<value>`（issue #14503）。
    Fixed(String),
}

impl TableImportGenerator {
    pub fn parse(raw: &str) -> Option<Self> {
        // 固定值必须原样保留（大小写、空格、连字符），先于下面的归一化处理
        if let Some(prefix) = raw.get(..6) {
            if prefix.eq_ignore_ascii_case("fixed:") {
                return Some(Self::Fixed(raw[6..].to_string()));
            }
        }
        let trimmed = raw.trim().to_ascii_lowercase().replace('-', "_");
        match trimmed.as_str() {
            "uuid" | "uuid_v4" => Some(Self::Uuid),
            "uuid_simple" | "uuidnohyphens" | "uuid_no_hyphens" | "uuid32" | "uuid_32" => Some(Self::UuidSimple),
            "current_timestamp" | "currenttimestamp" | "now" | "datetime" => Some(Self::CurrentTimestamp),
            "current_date" | "currentdate" | "today" | "date" => Some(Self::CurrentDate),
            "sequence" | "autoincrement" | "auto_increment" => Some(Self::Sequence),
            _ => None,
        }
    }

    pub fn generate_value(&self, sequence: u64) -> serde_json::Value {
        match self {
            Self::Uuid => serde_json::Value::String(uuid::Uuid::new_v4().to_string()),
            Self::UuidSimple => serde_json::Value::String(uuid::Uuid::new_v4().simple().to_string()),
            Self::CurrentTimestamp => {
                serde_json::Value::String(chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string())
            }
            Self::CurrentDate => serde_json::Value::String(chrono::Local::now().format("%Y-%m-%d").to_string()),
            Self::Sequence => serde_json::json!(sequence),
            Self::Fixed(value) => serde_json::Value::String(value.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportColumnSource {
    SourceIndex(usize),
    Generator(TableImportGenerator),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CompiledImportPlan {
    column_sources: Vec<ImportColumnSource>,
    target_columns: Vec<String>,
    column_types: Vec<Option<String>>,
    sql_hex_literals: bool,
}

impl CompiledImportPlan {
    fn with_sql_hex_literals(mut self, enabled: bool) -> Self {
        self.sql_hex_literals = enabled;
        self
    }

    #[cfg(test)]
    pub fn from_source_indexes(
        mapped_source_indexes: Vec<usize>,
        target_columns: Vec<String>,
        column_types: Vec<Option<String>>,
    ) -> Self {
        Self {
            column_sources: mapped_source_indexes.into_iter().map(ImportColumnSource::SourceIndex).collect(),
            target_columns,
            column_types,
            sql_hex_literals: false,
        }
    }

    #[cfg(test)]
    pub fn from_columns_and_sources(
        target_columns: Vec<String>,
        column_sources: Vec<ImportColumnSource>,
        column_types: Vec<Option<String>>,
    ) -> Self {
        Self { column_sources, target_columns, column_types, sql_hex_literals: false }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportCreateTableColumn {
    pub name: String,
    pub data_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportCreateTablePlan {
    pub sql: String,
    pub columns: Vec<ImportCreateTableColumn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportColumnMapping {
    pub source_column: String,
    pub target_column: String,
    #[serde(default)]
    pub target_data_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generator: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportMode {
    Append,
    Truncate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportSourceFormat {
    Csv,
    Tsv,
    Delimited,
    Json,
    Excel,
    Sql,
    Parquet,
}

impl TableImportSourceFormat {
    pub fn label(self) -> &'static str {
        match self {
            TableImportSourceFormat::Csv => "csv",
            TableImportSourceFormat::Tsv => "tsv",
            TableImportSourceFormat::Delimited => "txt",
            TableImportSourceFormat::Json => "json",
            TableImportSourceFormat::Excel => "excel",
            TableImportSourceFormat::Sql => "sql",
            TableImportSourceFormat::Parquet => "parquet",
        }
    }

    pub fn is_delimited(self) -> bool {
        matches!(self, TableImportSourceFormat::Csv | TableImportSourceFormat::Tsv | TableImportSourceFormat::Delimited)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportJsonShape {
    Auto,
    Objects,
    Arrays,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportTextEncoding {
    Auto,
    Utf8,
    Gbk,
    Windows1252,
    Utf16Le,
    Utf16Be,
}

impl TableImportTextEncoding {
    fn encoding(self) -> Option<&'static encoding_rs::Encoding> {
        match self {
            TableImportTextEncoding::Auto => None,
            TableImportTextEncoding::Utf8 => Some(encoding_rs::UTF_8),
            TableImportTextEncoding::Gbk => Some(encoding_rs::GBK),
            TableImportTextEncoding::Windows1252 => Some(encoding_rs::WINDOWS_1252),
            TableImportTextEncoding::Utf16Le => Some(encoding_rs::UTF_16LE),
            TableImportTextEncoding::Utf16Be => Some(encoding_rs::UTF_16BE),
        }
    }

    fn label(self) -> &'static str {
        match self {
            TableImportTextEncoding::Auto => "auto",
            TableImportTextEncoding::Utf8 => "UTF-8",
            TableImportTextEncoding::Gbk => "GBK / GB18030",
            TableImportTextEncoding::Windows1252 => "Windows-1252",
            TableImportTextEncoding::Utf16Le => "UTF-16 LE",
            TableImportTextEncoding::Utf16Be => "UTF-16 BE",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportParseOptions {
    pub delimiter: Option<String>,
    pub decimal_separator: Option<String>,
    pub encoding: Option<TableImportTextEncoding>,
    pub has_header: Option<bool>,
    pub title_row: Option<usize>,
    pub data_start_row: Option<usize>,
    pub last_data_row: Option<usize>,
    pub trim_values: Option<bool>,
    /// Decode the apostrophe guard used by DBX's delimited exports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decode_formula_guard: Option<bool>,
    pub empty_string_as_null: Option<bool>,
    /// 分隔文本里代表 NULL 的字面量。缺省表示使用与导出端一致的默认字面量（`\N`）；
    /// 显式配置空串表示关闭字面量，退回「空字段即 NULL」的旧行为。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub null_literal: Option<String>,
    /// Exact text replacements keyed by normalized source header. Ordered for stable preview fingerprints.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub excel_value_maps: BTreeMap<String, BTreeMap<String, String>>,
    pub sheet_name: Option<String>,
    pub sheet_index: Option<usize>,
    pub json_shape: Option<TableImportJsonShape>,
    /// SQL 脚本的源方言（目标连接类型）。决定字符串转义、标识符大小写与语句拆分规则。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_dialect: Option<DatabaseType>,
}

impl TableImportParseOptions {
    fn validate_excel_value_maps(&self, columns: &[String]) -> Result<(), String> {
        for (column, values) in &self.excel_value_maps {
            if !columns.contains(column) {
                return Err(format!("Excel value mapping references unknown column '{column}'"));
            }
            if values.iter().any(|(from, to)| from.trim().is_empty() || to.trim().is_empty()) {
                return Err(format!("Excel value mapping for '{column}' requires non-empty values"));
            }
        }
        Ok(())
    }
}

fn map_excel_text(values: Option<&BTreeMap<String, String>>, value: serde_json::Value) -> serde_json::Value {
    // Do a single lookup on parsed text, excluding numbers formatted as text for the target.
    if let Some(replacement) = value.as_str().and_then(|text| values?.get(text)) {
        return serde_json::Value::String(replacement.clone());
    }
    value
}

impl Default for TableImportParseOptions {
    fn default() -> Self {
        Self {
            delimiter: None,
            decimal_separator: None,
            encoding: Some(TableImportTextEncoding::Auto),
            has_header: None,
            title_row: None,
            data_start_row: None,
            last_data_row: None,
            trim_values: Some(false),
            decode_formula_guard: None,
            empty_string_as_null: Some(true),
            null_literal: None,
            excel_value_maps: BTreeMap::new(),
            sheet_name: None,
            sheet_index: None,
            json_shape: Some(TableImportJsonShape::Auto),
            sql_dialect: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportPreviewRequest {
    pub file_path: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub source_ref: Option<String>,
    #[serde(default)]
    pub source_format: Option<TableImportSourceFormat>,
    #[serde(default)]
    pub parse_options: TableImportParseOptions,
    #[serde(default)]
    pub preview_limit: Option<usize>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TableImportConflictPolicy {
    #[default]
    Error,
    Skip,
    UpdateExisting,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportCreateTablePreviewRequest {
    pub connection_id: String,
    #[serde(default)]
    pub database: Option<String>,
    pub schema: String,
    pub table: String,
    pub source_columns: Vec<String>,
    pub mappings: Vec<TableImportColumnMapping>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportRequest {
    pub import_id: String,
    pub connection_id: String,
    pub database: String,
    pub schema: String,
    pub table: String,
    pub file_path: String,
    #[serde(default)]
    pub source_ref: Option<String>,
    #[serde(default)]
    pub source_format: Option<TableImportSourceFormat>,
    #[serde(default)]
    pub parse_options: TableImportParseOptions,
    pub mappings: Vec<TableImportColumnMapping>,
    pub mode: TableImportMode,
    #[serde(default)]
    pub create_table: bool,
    #[serde(default)]
    pub batch_size: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_source: Option<TableImportPreparedSource>,
    #[serde(default)]
    pub retain_source: bool,
    /// Explicit conflict behavior for new callers. When omitted, the legacy
    /// `skip_duplicate_rows` flag remains authoritative for compatibility.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_policy: Option<TableImportConflictPolicy>,
    #[serde(default)]
    pub skip_duplicate_rows: bool,
    /// Keep importing after a row fails (issue #13683). Off by default so a
    /// failed statement still aborts the whole import as before. When enabled,
    /// a failed multi-row batch is retried row by row, and the failed rows are
    /// reported in the summary/progress instead of silently disappearing.
    #[serde(default)]
    pub continue_on_error: bool,
}

/// One source row that failed to import while `continue_on_error` is enabled.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableImportFailure {
    /// Target table, so a multi-table (batch) import can label each failure.
    pub table: String,
    /// 1-based data row number in the source (the header row is not counted).
    pub row: usize,
    pub error: String,
}

/// Collects failed rows for one import. The full list is capped so a broken
/// source cannot exhaust memory; `failed` still counts every failed row.
#[derive(Debug)]
struct ImportFailureSink {
    table: String,
    failures: Vec<TableImportFailure>,
    failed: usize,
    omitted: usize,
}

impl ImportFailureSink {
    fn new(table: &str) -> Self {
        Self { table: table.to_string(), failures: Vec::new(), failed: 0, omitted: 0 }
    }

    fn record(&mut self, row: usize, error: impl Into<String>) {
        self.failed = self.failed.saturating_add(1);
        if self.failures.len() < IMPORT_FAILURE_RECORD_LIMIT {
            self.failures.push(TableImportFailure { table: self.table.clone(), row, error: error.into() });
        } else {
            self.omitted = self.omitted.saturating_add(1);
        }
    }

    fn failures_truncated(&self) -> bool {
        self.omitted > 0
    }
}

impl Default for ImportFailureSink {
    fn default() -> Self {
        Self::new("")
    }
}

impl TableImportRequest {
    fn effective_conflict_policy(&self) -> TableImportConflictPolicy {
        self.conflict_policy.unwrap_or(if self.skip_duplicate_rows {
            TableImportConflictPolicy::Skip
        } else {
            TableImportConflictPolicy::Error
        })
    }
}

fn validate_update_existing_target(
    conflict_policy: TableImportConflictPolicy,
    db_type: &DatabaseType,
    create_table: bool,
) -> Result<(), String> {
    if conflict_policy != TableImportConflictPolicy::UpdateExisting {
        return Ok(());
    }
    if create_table {
        return Err("Update-existing import requires an existing target table".to_string());
    }
    if !supports_primary_key_upsert(db_type) {
        return Err(format!("Update-existing import conflict policy is not supported for {}", db_type.as_str()));
    }
    Ok(())
}

fn update_existing_primary_key_columns(
    conflict_policy: TableImportConflictPolicy,
    mappings: &[TableImportColumnMapping],
    target_columns: &[crate::db::ColumnInfo],
    db_type: &DatabaseType,
) -> Result<Vec<String>, String> {
    if conflict_policy != TableImportConflictPolicy::UpdateExisting {
        return Ok(Vec::new());
    }

    let uses_unique_key_model = matches!(db_type, DatabaseType::Doris | DatabaseType::StarRocks);
    let primary_key_columns = target_columns
        .iter()
        .filter(|column| column.is_primary_key || (uses_unique_key_model && column.is_unique))
        .collect::<Vec<_>>();
    if primary_key_columns.is_empty() {
        return Err("Update-existing import requires target primary-key metadata".to_string());
    }

    let mut mapped_primary_keys = Vec::with_capacity(primary_key_columns.len());
    let mut missing_primary_keys = Vec::new();
    for primary_key in primary_key_columns {
        if let Some(mapping) =
            mappings.iter().find(|mapping| mapping.target_column.eq_ignore_ascii_case(&primary_key.name))
        {
            mapped_primary_keys.push(mapping.target_column.clone());
        } else {
            missing_primary_keys.push(primary_key.name.clone());
        }
    }
    if !missing_primary_keys.is_empty() {
        return Err(format!(
            "Update-existing import requires every primary-key column to be mapped; missing: {}",
            missing_primary_keys.join(", ")
        ));
    }

    let has_mapped_non_primary_key = mappings.iter().any(|mapping| {
        !mapped_primary_keys.iter().any(|primary_key| primary_key.eq_ignore_ascii_case(&mapping.target_column))
    });
    if !has_mapped_non_primary_key {
        return Err("Update-existing import requires at least one mapped non-primary-key column".to_string());
    }

    Ok(mapped_primary_keys)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportPreparedSource {
    pub fingerprint: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub total_rows: usize,
    #[serde(default = "default_true")]
    pub total_rows_exact: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_encoding: Option<TableImportTextEncoding>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportPreview {
    pub file_name: String,
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    pub file_type: String,
    pub size_bytes: u64,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub additional_inference_rows: Vec<Vec<serde_json::Value>>,
    pub total_rows: usize,
    pub total_rows_exact: bool,
    pub source_fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_encoding: Option<TableImportTextEncoding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sheets: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportSummary {
    pub import_id: String,
    pub rows_imported: usize,
    pub total_rows: usize,
    pub elapsed_ms: u128,
    /// Rows skipped because they failed while `continue_on_error` was enabled.
    pub rows_failed: usize,
    pub failures: Vec<TableImportFailure>,
    /// True when `failures` is capped and omits further failed rows.
    pub failures_truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportProgress {
    pub import_id: String,
    pub status: TableImportStatus,
    pub phase: TableImportPhase,
    pub rows_imported: usize,
    pub total_rows: usize,
    pub total_rows_exact: bool,
    pub bytes_read: u64,
    pub total_bytes: u64,
    pub elapsed_ms: u128,
    pub error: Option<String>,
    /// Failed-row details are carried on the terminal event; running events
    /// keep the counters but leave the list empty.
    pub rows_failed: usize,
    pub failures: Vec<TableImportFailure>,
    pub failures_truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportStatus {
    Running,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TableImportPhase {
    Preparing,
    DetectingEncoding,
    Reading,
    Writing,
    Finalizing,
    Done,
}

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportFileKind {
    Csv,
    Tsv,
    Txt,
    Json,
    Xlsx,
    Sql,
    Parquet,
}

impl ImportFileKind {
    pub fn label(self) -> &'static str {
        match self {
            ImportFileKind::Csv => "csv",
            ImportFileKind::Tsv => "tsv",
            ImportFileKind::Txt => "txt",
            ImportFileKind::Json => "json",
            ImportFileKind::Xlsx => "xlsx",
            ImportFileKind::Sql => "sql",
            ImportFileKind::Parquet => "parquet",
        }
    }
}

pub fn import_file_kind(path: &str) -> Result<ImportFileKind, String> {
    let lower = path.to_lowercase();
    if lower.ends_with(".csv") {
        Ok(ImportFileKind::Csv)
    } else if lower.ends_with(".tsv") {
        Ok(ImportFileKind::Tsv)
    } else if lower.ends_with(".txt") {
        Ok(ImportFileKind::Txt)
    } else if lower.ends_with(".json") {
        Ok(ImportFileKind::Json)
    } else if lower.ends_with(".xlsx") || lower.ends_with(".xlsm") || lower.ends_with(".xls") {
        Ok(ImportFileKind::Xlsx)
    } else if lower.ends_with(".sql") {
        Ok(ImportFileKind::Sql)
    } else if lower.ends_with(".parquet") {
        Ok(ImportFileKind::Parquet)
    } else {
        Err("Unsupported import file type".to_string())
    }
}

pub fn source_format_for_path(path: &str) -> Result<TableImportSourceFormat, String> {
    Ok(match import_file_kind(path)? {
        ImportFileKind::Csv => TableImportSourceFormat::Csv,
        ImportFileKind::Tsv => TableImportSourceFormat::Tsv,
        ImportFileKind::Txt => TableImportSourceFormat::Delimited,
        ImportFileKind::Json => TableImportSourceFormat::Json,
        ImportFileKind::Xlsx => TableImportSourceFormat::Excel,
        ImportFileKind::Sql => TableImportSourceFormat::Sql,
        ImportFileKind::Parquet => TableImportSourceFormat::Parquet,
    })
}

pub fn effective_source_format(
    path: &str,
    source_format: Option<TableImportSourceFormat>,
) -> Result<TableImportSourceFormat, String> {
    source_format
        .or_else(|| source_format_for_path(path).ok())
        .ok_or_else(|| "Unsupported import file type".to_string())
}

#[cfg(feature = "duckdb-sidecar")]
#[derive(Clone)]
struct DuckDbImportContext {
    client: Arc<db::duckdb_worker_process::DuckDbWorkerClient>,
    database: Option<String>,
    query_timeout: Option<Duration>,
}

#[cfg(not(feature = "duckdb-sidecar"))]
#[derive(Clone)]
struct DuckDbImportContext;

#[cfg(feature = "duckdb-sidecar")]
impl DuckDbImportContext {
    async fn execute(&self, sql: String, max_rows: Option<usize>) -> Result<db::QueryResult, String> {
        self.client.execute(self.database.clone(), sql, max_rows, None, self.query_timeout).await
    }

    async fn execute_preserving_insertion_order(
        &self,
        sql: String,
        max_rows: Option<usize>,
    ) -> Result<db::QueryResult, String> {
        // Each Parquet page is an independent query. Ask the worker to scope
        // DuckDB's order-preservation setting to that request so OFFSET refers
        // to the same source order even when the connection configured it off.
        self.client
            .execute_preserving_insertion_order(self.database.clone(), sql, max_rows, None, self.query_timeout)
            .await
    }
}

#[cfg(feature = "duckdb-sidecar")]
async fn duckdb_import_context_for_pool(
    state: &AppState,
    pool_key: &str,
    database: &str,
) -> Result<DuckDbImportContext, String> {
    let pool = state.pool_handle(pool_key).await.ok_or_else(|| "Connection pool not found".to_string())?;
    let client = match pool {
        PoolKind::DuckDbWorker(client) => client,
        _ => return Err("Parquet import requires a DuckDB connection".to_string()),
    };
    let query_timeout = crate::query::operation_budget_for_pool_key(state, pool_key, None).await.query_timeout;
    Ok(DuckDbImportContext {
        client,
        database: (!database.trim().is_empty()).then_some(database.to_string()),
        query_timeout,
    })
}

async fn duckdb_import_context_for_source(
    state: &AppState,
    pool_key: &str,
    db_type: &DatabaseType,
    database: &str,
    source_format: TableImportSourceFormat,
) -> Result<Option<DuckDbImportContext>, String> {
    if source_format != TableImportSourceFormat::Parquet {
        return Ok(None);
    }
    if *db_type != DatabaseType::DuckDb {
        return Err("Parquet import is only supported for DuckDB connections".to_string());
    }
    #[cfg(feature = "duckdb-sidecar")]
    {
        return duckdb_import_context_for_pool(state, pool_key, database).await.map(Some);
    }
    #[cfg(not(feature = "duckdb-sidecar"))]
    {
        let _ = (state, pool_key, database);
        Err("DuckDB worker support is not compiled in this build".to_string())
    }
}

#[cfg(feature = "duckdb-sidecar")]
fn duckdb_sql_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(feature = "duckdb-sidecar")]
fn duckdb_parquet_scan_sql(path: &str, limit: usize, offset: Option<usize>) -> String {
    let mut sql = format!("SELECT * FROM read_parquet({}) LIMIT {}", duckdb_sql_string_literal(path), limit);
    if let Some(offset) = offset {
        sql.push_str(&format!(" OFFSET {offset}"));
    }
    sql
}

#[cfg(feature = "duckdb-sidecar")]
fn duckdb_parquet_count_sql(path: &str) -> String {
    format!("SELECT COUNT(*) AS dbx_total_rows FROM read_parquet({})", duckdb_sql_string_literal(path))
}

#[cfg(feature = "duckdb-sidecar")]
fn duckdb_count_result(result: &db::QueryResult) -> Result<usize, String> {
    let value = result
        .rows
        .first()
        .and_then(|row| row.first())
        .ok_or_else(|| "DuckDB Parquet row-count query returned no result".to_string())?;
    match value {
        serde_json::Value::Number(number) => number
            .as_u64()
            .and_then(|count| usize::try_from(count).ok())
            .ok_or_else(|| "DuckDB Parquet row count is outside the supported range".to_string()),
        serde_json::Value::String(value) => value
            .parse::<u64>()
            .ok()
            .and_then(|count| usize::try_from(count).ok())
            .ok_or_else(|| "DuckDB Parquet row count is outside the supported range".to_string()),
        _ => Err("DuckDB Parquet row-count query returned an invalid value".to_string()),
    }
}

pub fn normalize_header(value: &str, index: usize) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        format!("column_{}", index + 1)
    } else {
        trimmed.to_string()
    }
}

fn unique_import_headers(headers: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut next_suffix = HashMap::<String, usize>::new();
    headers
        .into_iter()
        .map(|header| {
            let suffix = next_suffix.entry(header.to_lowercase()).or_default();
            loop {
                let candidate = if *suffix == 0 { header.clone() } else { format!("{header}_{suffix}") };
                *suffix += 1;
                if seen.insert(candidate.to_lowercase()) {
                    break candidate;
                }
            }
        })
        .collect()
}

#[derive(Debug, Clone)]
pub struct DelimitedParseConfig {
    pub delimiter: Vec<u8>,
    pub decimal_separator: char,
    pub trim_values: bool,
    pub decode_formula_guard: bool,
    pub empty_string_as_null: bool,
    /// 命中的字段按 NULL 处理；`None` 表示不按字面量识别 NULL。
    pub null_literal: Option<String>,
    pub row_range: ImportRowRange,
}

/// 分隔文本里 NULL 字面量的默认值：与导出端共用 [`dbx_formats::csv_export::DEFAULT_CSV_NULL_LITERAL`]，
/// 因此 DBX 自己导出的 CSV 默认即可无损导入。
fn effective_delimited_null_literal(raw: Option<&str>) -> Option<String> {
    match raw {
        None => Some(dbx_formats::csv_export::DEFAULT_CSV_NULL_LITERAL.to_string()),
        // 显式空串 = 关闭字面量
        Some(raw) => dbx_formats::csv_export::csv_null_literal(raw).map(str::to_string),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportRowRange {
    pub title_row: Option<usize>,
    pub data_start_row: usize,
    pub last_data_row: Option<usize>,
}

pub fn effective_import_row_range(options: &TableImportParseOptions) -> Result<ImportRowRange, String> {
    let title_row = match options.title_row {
        Some(0) => None,
        Some(row) => Some(row),
        None if options.has_header.unwrap_or(true) => Some(1),
        None => None,
    };
    let data_start_row = options.data_start_row.unwrap_or_else(|| title_row.map_or(1, |row| row + 1));
    let last_data_row = options.last_data_row.filter(|row| *row > 0);
    if data_start_row == 0 {
        return Err("Data start row must be at least 1".to_string());
    }
    if title_row.is_some_and(|row| row >= data_start_row) {
        return Err("Title row must be before the data start row".to_string());
    }
    if last_data_row.is_some_and(|last| last < data_start_row) {
        return Err("Last data row must be 0 or not less than the data start row".to_string());
    }
    Ok(ImportRowRange { title_row, data_start_row, last_data_row })
}

pub fn effective_delimited_config(
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
) -> Result<DelimitedParseConfig, String> {
    let default_delimiter = match source_format {
        TableImportSourceFormat::Tsv => b"\t",
        _ => b",",
    };
    let delimiter: &[u8] = match options.delimiter.as_deref() {
        None | Some("") => default_delimiter,
        Some("\\t") | Some("tab") | Some("TAB") => b"\t",
        Some(value) => value.as_bytes(),
    };
    if delimiter.len() > 1 && delimiter.iter().any(|byte| matches!(byte, b'"' | b'\r' | b'\n')) {
        return Err("A multi-character delimiter cannot contain a double quote or a line break".to_string());
    }

    let null_literal = effective_delimited_null_literal(options.null_literal.as_deref());
    let decimal_separator = match options.decimal_separator.as_deref() {
        None | Some(".") => '.',
        Some(",") => ',',
        _ => return Err("Decimal separator must be '.' or ','".to_string()),
    };

    Ok(DelimitedParseConfig {
        delimiter: delimiter.to_vec(),
        decimal_separator,
        trim_values: options.trim_values.unwrap_or(false),
        decode_formula_guard: options.decode_formula_guard.unwrap_or(false),
        // 配了 NULL 字面量时空字段一律是空串：否则字面量刚把 NULL 和空串分开，
        // 这里又会把空串重新当成 NULL。
        empty_string_as_null: null_literal.is_none() && options.empty_string_as_null.unwrap_or(true),
        null_literal,
        row_range: effective_import_row_range(options)?,
    })
}

/// Undo the `="..."` force-text wrapper that older DBX versions wrote around
/// temporal CSV cells. Without this, importing an older DBX export stores the
/// literal `="2026-06-24 02:00:07"` instead of the timestamp, which every
/// temporal column type then rejects.
///
/// Only the exact wrapper shape is unwrapped: a leading `="`, a trailing `"`,
/// and no `"` in between. A genuine value that merely starts with `=` (or
/// contains quotes of its own) is left untouched, so this cannot corrupt CSV
/// files that dbx did not produce.
fn unwrap_csv_force_text(value: &str) -> &str {
    let Some(inner) = value.strip_prefix("=\"").and_then(|rest| rest.strip_suffix('"')) else {
        return value;
    };
    if inner.contains('"') {
        return value;
    }
    inner
}

fn decode_delimited_formula_guard<'a>(value: &'a str, config: &DelimitedParseConfig) -> &'a str {
    if config.decode_formula_guard {
        strip_formula_guard(value)
    } else {
        value
    }
}

fn delimited_import_headers(record: &csv::StringRecord, config: &DelimitedParseConfig) -> Vec<String> {
    unique_import_headers(record.iter().enumerate().map(|(index, header)| {
        normalize_header(decode_delimited_formula_guard(header.trim_start_matches('\u{feff}'), config), index)
    }))
}

pub fn csv_value_with_config(value: &str, config: &DelimitedParseConfig) -> serde_json::Value {
    let value = if config.trim_values { value.trim() } else { value };
    let value = unwrap_csv_force_text(value);
    // 字面量优先：命中即为 NULL，空字段则原样保留为空字符串。
    if config.null_literal.as_deref() == Some(value) {
        return serde_json::Value::Null;
    }
    let value = decode_delimited_formula_guard(value, config);
    if config.empty_string_as_null && value.is_empty() {
        serde_json::Value::Null
    } else {
        static COMMA_DECIMAL: OnceLock<regex::Regex> = OnceLock::new();
        let is_comma_decimal = config.decimal_separator == ','
            && value.contains(',')
            && COMMA_DECIMAL
                .get_or_init(|| {
                    regex::Regex::new(r"^[+-]?(?:[0-9]+(?:,[0-9]*)?|,[0-9]+)(?:[eE][+-]?[0-9]+)?$").unwrap()
                })
                .is_match(value);
        let normalized = if is_comma_decimal { value.replace(',', ".") } else { value.to_string() };
        serde_json::Value::String(normalized)
    }
}

pub fn csv_value(value: &str) -> serde_json::Value {
    csv_value_with_config(
        value,
        &DelimitedParseConfig {
            delimiter: b",".to_vec(),
            decimal_separator: '.',
            trim_values: false,
            decode_formula_guard: false,
            empty_string_as_null: true,
            null_literal: None,
            row_range: ImportRowRange { title_row: Some(1), data_start_row: 2, last_data_row: None },
        },
    )
}

const IMPORT_ENCODING_READ_CHUNK_BYTES: usize = 16 * 1024;

// Decodes incrementally and rejects malformed input instead of silently inserting replacement characters.
pub(crate) struct StrictTranscodingReader<R> {
    reader: R,
    decoder: encoding_rs::Decoder,
    encoding: TableImportTextEncoding,
    pending_input: Vec<u8>,
    pending_output: Vec<u8>,
    output_offset: usize,
    reached_eof: bool,
    finished: bool,
    source_bytes_read: u64,
}

impl<R: IoRead> StrictTranscodingReader<R> {
    fn new(reader: R, encoding: TableImportTextEncoding) -> Result<Self, String> {
        let decoder = encoding
            .encoding()
            .ok_or_else(|| "Automatic text encoding must be resolved before decoding".to_string())?
            .new_decoder_without_bom_handling();
        Ok(Self {
            reader,
            decoder,
            encoding,
            pending_input: Vec::with_capacity(IMPORT_ENCODING_READ_CHUNK_BYTES),
            pending_output: Vec::new(),
            output_offset: 0,
            reached_eof: false,
            finished: false,
            source_bytes_read: 0,
        })
    }

    fn source_bytes_read(&self) -> u64 {
        self.source_bytes_read
    }

    fn invalid_data_error(&self) -> std::io::Error {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("Invalid byte sequence for {} encoding", self.encoding.label()),
        )
    }
}

impl<R: IoRead> IoRead for StrictTranscodingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }

        loop {
            if self.output_offset < self.pending_output.len() {
                let available = &self.pending_output[self.output_offset..];
                let copied = available.len().min(buffer.len());
                buffer[..copied].copy_from_slice(&available[..copied]);
                self.output_offset += copied;
                if self.output_offset == self.pending_output.len() {
                    self.pending_output.clear();
                    self.output_offset = 0;
                }
                return Ok(copied);
            }
            if self.finished {
                return Ok(0);
            }

            if self.pending_input.is_empty() && !self.reached_eof {
                let mut input = [0u8; IMPORT_ENCODING_READ_CHUNK_BYTES];
                let read = self.reader.read(&mut input)?;
                self.source_bytes_read = self.source_bytes_read.saturating_add(read as u64);
                if read == 0 {
                    self.reached_eof = true;
                } else {
                    self.pending_input.extend_from_slice(&input[..read]);
                }
            }

            let output_capacity = self
                .decoder
                .max_utf8_buffer_length_without_replacement(self.pending_input.len())
                .unwrap_or(self.pending_input.len().saturating_mul(3).saturating_add(4))
                .max(4);
            self.pending_output.resize(output_capacity, 0);
            let (result, read, written) = self.decoder.decode_to_utf8_without_replacement(
                &self.pending_input,
                &mut self.pending_output,
                self.reached_eof,
            );
            self.pending_input.drain(..read);
            self.pending_output.truncate(written);

            match result {
                encoding_rs::DecoderResult::Malformed(_, _) => return Err(self.invalid_data_error()),
                encoding_rs::DecoderResult::InputEmpty if self.reached_eof => self.finished = true,
                encoding_rs::DecoderResult::InputEmpty | encoding_rs::DecoderResult::OutputFull => {}
            }
        }
    }
}

fn bom_text_encoding(bytes: &[u8]) -> Option<(TableImportTextEncoding, usize)> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        Some((TableImportTextEncoding::Utf8, 3))
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        Some((TableImportTextEncoding::Utf16Le, 2))
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        Some((TableImportTextEncoding::Utf16Be, 2))
    } else {
        None
    }
}

fn matching_bom_len(bytes: &[u8], encoding: TableImportTextEncoding) -> usize {
    bom_text_encoding(bytes).filter(|(bom_encoding, _)| *bom_encoding == encoding).map(|(_, len)| len).unwrap_or(0)
}

fn reader_is_valid_for_encoding<R: IoRead>(reader: R, encoding: TableImportTextEncoding) -> Result<bool, String> {
    let mut reader = StrictTranscodingReader::new(reader, encoding)?;
    match std::io::copy(&mut reader, &mut std::io::sink()) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn validate_text_encoding_from_file_with_progress(
    path: &str,
    encoding: TableImportTextEncoding,
    bom_len: usize,
    mut on_progress: impl FnMut(u64),
) -> Result<(), String> {
    let total_bytes = std::fs::metadata(path).map(|metadata| metadata.len()).unwrap_or_default();
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(bom_len as u64)).map_err(|error| error.to_string())?;
    let mut reader = StrictTranscodingReader::new(file, encoding)?;
    let mut buffer = [0u8; IMPORT_ENCODING_READ_CHUNK_BYTES];
    let mut last_reported = None;
    loop {
        let read = reader.read(&mut buffer).map_err(|error| error.to_string())?;
        let bytes_read = (bom_len as u64).saturating_add(reader.source_bytes_read()).min(total_bytes);
        if last_reported != Some(bytes_read) {
            on_progress(bytes_read);
            last_reported = Some(bytes_read);
        }
        if read == 0 {
            break;
        }
    }
    if total_bytes > 0 && last_reported != Some(total_bytes) {
        on_progress(total_bytes);
    }
    Ok(())
}

fn auto_detect_text_encoding_from_bytes(bytes: &[u8]) -> Result<(TableImportTextEncoding, usize), String> {
    if let Some(detected) = bom_text_encoding(bytes) {
        return Ok(detected);
    }
    for encoding in [TableImportTextEncoding::Utf8, TableImportTextEncoding::Gbk] {
        if reader_is_valid_for_encoding(std::io::Cursor::new(bytes), encoding)? {
            return Ok((encoding, 0));
        }
    }
    Err("Could not detect text encoding; select UTF-8, GBK / GB18030, Windows-1252, or UTF-16 manually".to_string())
}

pub(crate) fn resolve_text_encoding_from_bytes(
    bytes: &[u8],
    requested: Option<TableImportTextEncoding>,
) -> Result<(TableImportTextEncoding, usize), String> {
    let requested = requested.unwrap_or(TableImportTextEncoding::Auto);
    if requested == TableImportTextEncoding::Auto {
        auto_detect_text_encoding_from_bytes(bytes)
    } else {
        Ok((requested, matching_bom_len(bytes, requested)))
    }
}

struct EncodingValidationState {
    decoder: encoding_rs::Decoder,
    pending: Vec<u8>,
    output: Vec<u8>,
    valid: bool,
}

impl EncodingValidationState {
    fn new(encoding: &'static encoding_rs::Encoding) -> Self {
        Self {
            decoder: encoding.new_decoder_without_bom_handling(),
            pending: Vec::new(),
            output: Vec::new(),
            valid: true,
        }
    }

    fn push(&mut self, input: &[u8], last: bool) {
        if !self.valid {
            return;
        }
        self.pending.extend_from_slice(input);
        loop {
            let output_capacity = self
                .decoder
                .max_utf8_buffer_length_without_replacement(self.pending.len())
                .unwrap_or(self.pending.len().saturating_mul(3).saturating_add(4))
                .max(4);
            self.output.resize(output_capacity, 0);
            let (result, read, _) =
                self.decoder.decode_to_utf8_without_replacement(&self.pending, &mut self.output, last);
            self.pending.drain(..read);
            match result {
                encoding_rs::DecoderResult::Malformed(_, _) => {
                    self.valid = false;
                    self.pending.clear();
                    return;
                }
                encoding_rs::DecoderResult::InputEmpty => return,
                encoding_rs::DecoderResult::OutputFull if read == 0 => {
                    self.valid = false;
                    self.pending.clear();
                    return;
                }
                encoding_rs::DecoderResult::OutputFull => {}
            }
        }
    }
}

fn auto_detect_text_encoding_from_file_with_progress(
    path: &str,
    mut on_progress: impl FnMut(u64),
) -> Result<(TableImportTextEncoding, usize), String> {
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let mut prefix = [0u8; 3];
    let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
    if let Some((detected, bom_len)) = bom_text_encoding(&prefix[..prefix_len]) {
        validate_text_encoding_from_file_with_progress(path, detected, bom_len, &mut on_progress)?;
        return Ok((detected, bom_len));
    }

    file.seek(SeekFrom::Start(0)).map_err(|error| error.to_string())?;
    // Validate both candidates incrementally so auto-detection does not load the file into memory.
    let mut utf8 = EncodingValidationState::new(encoding_rs::UTF_8);
    let mut gbk = EncodingValidationState::new(encoding_rs::GBK);
    let mut bytes_read = 0u64;
    let mut input = [0u8; IMPORT_ENCODING_READ_CHUNK_BYTES];
    loop {
        let read = file.read(&mut input).map_err(|error| error.to_string())?;
        if read == 0 {
            utf8.push(&[], true);
            gbk.push(&[], true);
            break;
        }
        utf8.push(&input[..read], false);
        gbk.push(&input[..read], false);
        bytes_read = bytes_read.saturating_add(read as u64);
        on_progress(bytes_read);
    }
    if utf8.valid {
        return Ok((TableImportTextEncoding::Utf8, 0));
    }
    if gbk.valid {
        return Ok((TableImportTextEncoding::Gbk, 0));
    }
    Err("Could not detect text encoding; select UTF-8, GBK / GB18030, Windows-1252, or UTF-16 manually".to_string())
}

pub(crate) fn resolve_text_encoding_from_file_with_progress(
    path: &str,
    requested: Option<TableImportTextEncoding>,
    on_progress: impl FnMut(u64),
) -> Result<(TableImportTextEncoding, usize), String> {
    let requested = requested.unwrap_or(TableImportTextEncoding::Auto);
    if requested == TableImportTextEncoding::Auto {
        return auto_detect_text_encoding_from_file_with_progress(path, on_progress);
    }

    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let mut prefix = [0u8; 3];
    let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
    Ok((requested, matching_bom_len(&prefix[..prefix_len], requested)))
}

fn resolve_and_validate_text_encoding_from_file(
    path: &str,
    requested: Option<TableImportTextEncoding>,
    mut on_progress: impl FnMut(u64),
) -> Result<(TableImportTextEncoding, usize), String> {
    let requested = requested.unwrap_or(TableImportTextEncoding::Auto);
    let (encoding, bom_len) = if requested == TableImportTextEncoding::Auto {
        auto_detect_text_encoding_from_file_with_progress(path, &mut on_progress)?
    } else {
        let mut file = File::open(path).map_err(|error| error.to_string())?;
        let mut prefix = [0u8; 3];
        let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
        let bom_len = matching_bom_len(&prefix[..prefix_len], requested);
        validate_text_encoding_from_file_with_progress(path, requested, bom_len, on_progress)?;
        (requested, bom_len)
    };
    Ok((encoding, bom_len))
}

pub(crate) fn open_transcoded_text_file(
    path: &str,
    encoding: Option<TableImportTextEncoding>,
) -> Result<(StrictTranscodingReader<File>, TableImportTextEncoding), String> {
    let (encoding, bom_len) = resolve_text_encoding_from_file_with_progress(path, encoding, |_| {})?;
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(bom_len as u64)).map_err(|error| error.to_string())?;
    Ok((StrictTranscodingReader::new(file, encoding)?, encoding))
}

fn open_delimited_csv_reader_with_progress(
    path: &str,
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    on_encoding_progress: impl FnMut(u64),
) -> Result<(DelimitedReader<StrictTranscodingReader<File>>, DelimitedParseConfig, TableImportTextEncoding), String> {
    let config = effective_delimited_config(source_format, options)?;
    let (encoding, bom_len) =
        resolve_text_encoding_from_file_with_progress(path, options.encoding, on_encoding_progress)?;
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(bom_len as u64)).map_err(|error| error.to_string())?;
    let transcoded = StrictTranscodingReader::new(file, encoding)?;
    let reader = DelimitedReader::new(transcoded, &config.delimiter);
    Ok((reader, config, encoding))
}

pub fn parse_delimited_reader<R: std::io::Read>(
    reader: R,
    config: &DelimitedParseConfig,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    parse_decoded_delimited_reader(reader, config, preview_limit, TableImportTextEncoding::Utf8)
}

fn parse_decoded_delimited_reader<R: IoRead>(
    reader: R,
    config: &DelimitedParseConfig,
    preview_limit: usize,
    effective_encoding: TableImportTextEncoding,
) -> Result<ParsedImportFile, String> {
    let reader = DelimitedReader::new(reader, &config.delimiter);
    parse_csv_reader(reader, config, preview_limit, effective_encoding)
}

pub fn parse_delimited_bytes_with_options(
    bytes: &[u8],
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let (encoding, bom_len) = resolve_text_encoding_from_bytes(bytes, options.encoding)?;
    let reader = StrictTranscodingReader::new(std::io::Cursor::new(&bytes[bom_len..]), encoding)?;
    parse_decoded_delimited_reader(
        reader,
        &effective_delimited_config(source_format, options)?,
        preview_limit,
        encoding,
    )
}

pub fn parse_delimited_file_with_options(
    path: &str,
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    if options.encoding.unwrap_or(TableImportTextEncoding::Auto) == TableImportTextEncoding::Auto {
        let mut file = File::open(path).map_err(|error| error.to_string())?;
        let mut prefix = [0u8; 3];
        let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
        if let Some((encoding, _)) = bom_text_encoding(&prefix[..prefix_len]) {
            let mut explicit_options = options.clone();
            explicit_options.encoding = Some(encoding);
            let (reader, config, encoding) =
                open_delimited_csv_reader_with_progress(path, source_format, &explicit_options, |_| {})?;
            return parse_csv_reader(reader, &config, preview_limit, encoding);
        }

        for encoding in [TableImportTextEncoding::Utf8, TableImportTextEncoding::Gbk] {
            let mut explicit_options = options.clone();
            explicit_options.encoding = Some(encoding);
            let (reader, config, encoding) =
                open_delimited_csv_reader_with_progress(path, source_format, &explicit_options, |_| {})?;
            match parse_csv_reader(reader, &config, preview_limit, encoding) {
                Ok(parsed) => return Ok(parsed),
                Err(error) if error.starts_with("Invalid byte sequence for ") => continue,
                Err(error) => return Err(error),
            }
        }
        return Err(
            "Could not detect text encoding; select UTF-8, GBK / GB18030, Windows-1252, or UTF-16 manually".to_string()
        );
    }

    let (reader, config, encoding) = open_delimited_csv_reader_with_progress(path, source_format, options, |_| {})?;
    parse_csv_reader(reader, &config, preview_limit, encoding)
}

fn parse_csv_reader<R: IoRead>(
    mut reader: DelimitedReader<R>,
    config: &DelimitedParseConfig,
    preview_limit: usize,
    effective_encoding: TableImportTextEncoding,
) -> Result<ParsedImportFile, String> {
    parse_csv_reader_inner(&mut reader, config, preview_limit, effective_encoding, true)
}

fn parse_csv_reader_bounded<R: IoRead>(
    reader: impl Into<DelimitedReader<R>>,
    config: &DelimitedParseConfig,
    preview_limit: usize,
    effective_encoding: TableImportTextEncoding,
) -> Result<ParsedImportFile, String> {
    parse_csv_reader_inner(&mut reader.into(), config, preview_limit.max(1), effective_encoding, false)
}

fn parse_csv_reader_inner<R: IoRead>(
    reader: &mut DelimitedReader<R>,
    config: &DelimitedParseConfig,
    preview_limit: usize,
    effective_encoding: TableImportTextEncoding,
    count_all_rows: bool,
) -> Result<ParsedImportFile, String> {
    let mut rows = Vec::new();
    let mut total_rows = 0;
    let mut columns = Vec::new();
    let mut record = csv::StringRecord::new();
    let mut index = 0usize;
    while reader.read_record(&mut record)? {
        index += 1;
        let row_number = index;
        if config.row_range.title_row == Some(row_number) {
            columns = delimited_import_headers(&record, config);
            continue;
        }
        if row_number < config.row_range.data_start_row {
            continue;
        }
        if config.row_range.last_data_row.is_some_and(|last| row_number > last) {
            break;
        }
        if columns.is_empty() {
            columns = (0..record.len()).map(|index| format!("column_{}", index + 1)).collect();
        }
        total_rows += 1;
        if rows.len() < preview_limit {
            rows.push(delimited_record_to_row(&record, columns.len(), config));
        }
        if !count_all_rows && rows.len() >= preview_limit {
            break;
        }
    }
    if columns.is_empty() {
        return Err("Import file has no columns in the selected row range".to_string());
    }
    if total_rows == 0 {
        return Err("Import file has no data rows in the selected row range".to_string());
    }
    Ok(ParsedImportFile {
        columns,
        rows,
        total_rows,
        sql_hex_literals: false,
        effective_encoding: Some(effective_encoding),
    })
}

fn parse_delimited_preview_file_with_options(
    path: &str,
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    if options.encoding.unwrap_or(TableImportTextEncoding::Auto) == TableImportTextEncoding::Auto {
        let mut file = File::open(path).map_err(|error| error.to_string())?;
        let mut prefix = [0u8; 3];
        let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
        if let Some((encoding, _)) = bom_text_encoding(&prefix[..prefix_len]) {
            let mut explicit_options = options.clone();
            explicit_options.encoding = Some(encoding);
            let (reader, config, encoding) =
                open_delimited_csv_reader_with_progress(path, source_format, &explicit_options, |_| {})?;
            return parse_csv_reader_bounded(reader, &config, preview_limit, encoding);
        }

        for encoding in [TableImportTextEncoding::Utf8, TableImportTextEncoding::Gbk] {
            let mut explicit_options = options.clone();
            explicit_options.encoding = Some(encoding);
            let (reader, config, encoding) =
                open_delimited_csv_reader_with_progress(path, source_format, &explicit_options, |_| {})?;
            match parse_csv_reader_bounded(reader, &config, preview_limit, encoding) {
                Ok(parsed) => return Ok(parsed),
                Err(error) if error.starts_with("Invalid byte sequence for ") => continue,
                Err(error) => return Err(error),
            }
        }
        return Err(
            "Could not detect text encoding; select UTF-8, GBK / GB18030, Windows-1252, or UTF-16 manually".to_string()
        );
    }

    let (reader, config, encoding) = open_delimited_csv_reader_with_progress(path, source_format, options, |_| {})?;
    parse_csv_reader_bounded(reader, &config, preview_limit, encoding)
}

pub fn parse_csv_bytes(bytes: &[u8], preview_limit: usize) -> Result<ParsedImportFile, String> {
    parse_delimited_bytes_with_options(
        bytes,
        TableImportSourceFormat::Csv,
        &TableImportParseOptions::default(),
        preview_limit,
    )
}

pub fn parse_delimited_bytes(bytes: &[u8], delimiter: u8, preview_limit: usize) -> Result<ParsedImportFile, String> {
    let options = TableImportParseOptions {
        delimiter: Some(if delimiter == b'\t' { "\\t".to_string() } else { (delimiter as char).to_string() }),
        ..TableImportParseOptions::default()
    };
    parse_delimited_bytes_with_options(bytes, TableImportSourceFormat::Delimited, &options, preview_limit)
}

pub fn parse_json_bytes_with_options(
    bytes: &[u8],
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let items = match value {
        serde_json::Value::Array(items) => items,
        serde_json::Value::Object(_) => vec![value],
        _ => return Err(JSON_IMPORT_MUST_BE_OBJECT_OR_ARRAY.to_string()),
    };
    if items.is_empty() {
        return Err(JSON_IMPORT_NO_ROWS.to_string());
    }

    let shape = options.json_shape.unwrap_or(TableImportJsonShape::Auto);
    let all_objects = items.iter().all(|item| item.is_object());
    let all_arrays = items.iter().all(|item| item.is_array());

    if shape == TableImportJsonShape::Objects && !all_objects {
        return Err(JSON_IMPORT_OBJECT_ROWS_REQUIRED.to_string());
    }
    if shape == TableImportJsonShape::Arrays && !all_arrays {
        return Err(JSON_IMPORT_ARRAY_ROWS_REQUIRED.to_string());
    }

    let (layout, columns) = if all_objects {
        let mut scan = JsonStreamScan::default();
        for item in &items {
            scan.push_object_row(item.as_object().expect("checked object JSON row"));
        }
        (JsonRowLayout::Objects, scan.columns)
    } else if all_arrays {
        let width = items.iter().filter_map(|item| item.as_array().map(Vec::len)).max().unwrap_or(0);
        (JsonRowLayout::Arrays, (1..=width).map(|index| format!("column_{index}")).collect())
    } else {
        return Err(JSON_IMPORT_MIXED_ROW_SHAPES.to_string());
    };
    if columns.is_empty() {
        return Err(JSON_IMPORT_NO_COLUMNS.to_string());
    }
    let total_rows = items.len();
    let rows = items.into_iter().take(preview_limit).map(|item| project_json_row(item, &columns, layout)).collect();
    Ok(ParsedImportFile { columns, rows, total_rows, sql_hex_literals: false, effective_encoding: None })
}

pub fn parse_json_bytes(bytes: &[u8], preview_limit: usize) -> Result<ParsedImportFile, String> {
    parse_json_bytes_with_options(bytes, &TableImportParseOptions::default(), preview_limit)
}

// ---------------------------------------------------------------------------
// JSON 文件导入：流式解析
//
// 顶层数组逐元素反序列化，内存只保留列名与预览行，因此不再有 100 MB 体积上限。
// 列清单来自全体行（对象行取字段并集、数组行取最大列数），所以预览要完整扫一遍
// 文件；这与分隔文本预览的做法一致。
// ---------------------------------------------------------------------------

/// 对象行按字段名出列，数组行按位置出列（与 [`parse_json_bytes_with_options`] 一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JsonRowLayout {
    Objects,
    Arrays,
}

/// 流式扫描 JSON 文件过程中得到的列清单与行统计。
#[derive(Debug, Default)]
struct JsonStreamScan {
    columns: Vec<String>,
    seen_columns: HashSet<String>,
    max_columns: usize,
    total_rows: usize,
    object_rows: usize,
    array_rows: usize,
    other_rows: usize,
}

impl JsonStreamScan {
    fn push_object_row(&mut self, object: &serde_json::Map<String, serde_json::Value>) {
        for key in object.keys() {
            if !self.seen_columns.contains(key) {
                self.seen_columns.insert(key.clone());
                self.columns.push(key.clone());
            }
        }
    }
}

/// 逐元素流式读取 JSON 文件的顶层数组（或顶层对象）并把每个元素交给 `visit`。
///
/// 顶层既不是数组也不是对象（标量文件）时返回与内存版一致的错误。
fn visit_json_file_rows<F>(path: &str, bytes_read: Option<Arc<AtomicU64>>, visit: &mut F) -> Result<(), String>
where
    F: FnMut(serde_json::Value) -> Result<(), String>,
{
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let mut prefix = [0u8; 3];
    let prefix_len = file.read(&mut prefix).map_err(|error| error.to_string())?;
    if prefix_len != 3 || prefix != [0xEF, 0xBB, 0xBF] {
        file.seek(SeekFrom::Start(0)).map_err(|error| error.to_string())?;
    }
    let reader = CountingJsonReader { inner: BufReader::with_capacity(256 * 1024, file), bytes_read };
    let mut deserializer = serde_json::Deserializer::from_reader(reader);
    // serde_json 会给自定义错误补上「at line 1 column N」，直接透出会让流式与
    // 内存两条路径对同一种输入给出不同提示；这里单独记下原始文案。
    let mut failure: Option<String> = None;
    let parsed = {
        let visitor = JsonTopLevelVisitor { visit, failure: &mut failure };
        deserializer.deserialize_any(visitor)
    };
    if let Err(error) = parsed {
        return Err(failure.unwrap_or_else(|| error.to_string()));
    }
    // 与 `serde_json::from_slice` 保持一致：结尾出现多余内容时报错而不是忽略。
    deserializer.end().map_err(|error| error.to_string())
}

/// 计数读取器：JSON 流式导入的字节进度按读取量上报。
struct CountingJsonReader<R> {
    inner: R,
    bytes_read: Option<Arc<AtomicU64>>,
}

impl<R: IoRead> IoRead for CountingJsonReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buffer)?;
        if let Some(bytes_read) = self.bytes_read.as_ref() {
            bytes_read.fetch_add(read as u64, Ordering::Relaxed);
        }
        Ok(read)
    }
}

/// 顶层值的 visitor：数组逐元素回调；对象整体作为一行回调；标量直接报错。
struct JsonTopLevelVisitor<'a, F> {
    visit: &'a mut F,
    failure: &'a mut Option<String>,
}

impl<F> JsonTopLevelVisitor<'_, F> {
    fn reject_scalar<E: serde::de::Error>(self) -> Result<(), E> {
        *self.failure = Some(JSON_IMPORT_MUST_BE_OBJECT_OR_ARRAY.to_string());
        Err(E::custom(JSON_IMPORT_MUST_BE_OBJECT_OR_ARRAY))
    }

    /// 回调自身返回的错误：记下原始文案再中断解析，避免 serde_json 追加位置后缀。
    fn reject_row<E: serde::de::Error>(failure: &mut Option<String>, message: String) -> Result<(), E> {
        *failure = Some(message.clone());
        Err(E::custom(message))
    }
}

impl<'de, 'a, F> serde::de::Visitor<'de> for JsonTopLevelVisitor<'a, F>
where
    F: FnMut(serde_json::Value) -> Result<(), String>,
{
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON object or an array")
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        let Self { visit, failure } = self;
        while let Some(value) = seq.next_element::<serde_json::Value>()? {
            if let Err(message) = visit(value) {
                return Self::reject_row::<A::Error>(failure, message);
            }
        }
        Ok(())
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let Self { visit, failure } = self;
        let mut object = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            let value = map.next_value::<serde_json::Value>()?;
            object.insert(key, value);
        }
        if let Err(message) = visit(serde_json::Value::Object(object)) {
            return Self::reject_row::<A::Error>(failure, message);
        }
        Ok(())
    }

    fn visit_unit<E: serde::de::Error>(self) -> Result<(), E> {
        self.reject_scalar()
    }

    fn visit_bool<E: serde::de::Error>(self, _value: bool) -> Result<(), E> {
        self.reject_scalar()
    }

    fn visit_i64<E: serde::de::Error>(self, _value: i64) -> Result<(), E> {
        self.reject_scalar()
    }

    fn visit_u64<E: serde::de::Error>(self, _value: u64) -> Result<(), E> {
        self.reject_scalar()
    }

    fn visit_f64<E: serde::de::Error>(self, _value: f64) -> Result<(), E> {
        self.reject_scalar()
    }

    fn visit_str<E: serde::de::Error>(self, _value: &str) -> Result<(), E> {
        self.reject_scalar()
    }
}

/// 单遍扫描 JSON 文件：校验行形状、汇总列清单，并保留前 `preview_limit` 行原始元素。
fn scan_json_file_rows(
    path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
    bytes_read: Option<Arc<AtomicU64>>,
) -> Result<(JsonStreamScan, Vec<serde_json::Value>), String> {
    let shape = options.json_shape.unwrap_or(TableImportJsonShape::Auto);
    let mut scan = JsonStreamScan::default();
    let mut preview_rows: Vec<serde_json::Value> = Vec::new();
    visit_json_file_rows(path, bytes_read, &mut |value| {
        scan.total_rows += 1;
        if let Some(object) = value.as_object() {
            scan.object_rows += 1;
            if shape == TableImportJsonShape::Arrays {
                return Err(JSON_IMPORT_ARRAY_ROWS_REQUIRED.to_string());
            }
            scan.push_object_row(object);
        } else if let Some(array) = value.as_array() {
            scan.array_rows += 1;
            if shape == TableImportJsonShape::Objects {
                return Err(JSON_IMPORT_OBJECT_ROWS_REQUIRED.to_string());
            }
            scan.max_columns = scan.max_columns.max(array.len());
        } else {
            scan.other_rows += 1;
            match shape {
                TableImportJsonShape::Objects => return Err(JSON_IMPORT_OBJECT_ROWS_REQUIRED.to_string()),
                TableImportJsonShape::Arrays => return Err(JSON_IMPORT_ARRAY_ROWS_REQUIRED.to_string()),
                TableImportJsonShape::Auto => {}
            }
        }
        if preview_rows.len() < preview_limit {
            preview_rows.push(value);
        }
        Ok(())
    })?;
    Ok((scan, preview_rows))
}

/// 由扫描结果推导行布局与列清单，错误文案与内存版逐条对齐。
fn json_scan_layout_and_columns(scan: &JsonStreamScan) -> Result<(JsonRowLayout, Vec<String>), String> {
    if scan.total_rows == 0 {
        return Err(JSON_IMPORT_NO_ROWS.to_string());
    }
    let only_objects = scan.object_rows > 0 && scan.array_rows == 0 && scan.other_rows == 0;
    let only_arrays = scan.array_rows > 0 && scan.object_rows == 0 && scan.other_rows == 0;
    if only_objects {
        if scan.columns.is_empty() {
            return Err(JSON_IMPORT_NO_COLUMNS.to_string());
        }
        return Ok((JsonRowLayout::Objects, scan.columns.clone()));
    }
    if only_arrays {
        if scan.max_columns == 0 {
            return Err(JSON_IMPORT_NO_COLUMNS.to_string());
        }
        let columns = (0..scan.max_columns).map(|index| format!("column_{}", index + 1)).collect();
        return Ok((JsonRowLayout::Arrays, columns));
    }
    Err(JSON_IMPORT_MIXED_ROW_SHAPES.to_string())
}

/// 把一行原始 JSON 元素投影到最终列清单（缺失补 `null`，多余截断）。
fn project_json_row(value: serde_json::Value, columns: &[String], layout: JsonRowLayout) -> Vec<serde_json::Value> {
    use serde_json::Value;
    match (layout, value) {
        (JsonRowLayout::Objects, Value::Object(mut object)) => {
            columns.iter().map(|column| object.get_mut(column).map(Value::take).unwrap_or(Value::Null)).collect()
        }
        (JsonRowLayout::Arrays, Value::Array(mut row)) => {
            row.resize(columns.len(), Value::Null);
            row
        }
        _ => vec![Value::Null; columns.len()],
    }
}

/// 流式解析 JSON 文件（预览与建表推断共用）。
fn parse_json_file_streaming(
    path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let (scan, preview_rows) = scan_json_file_rows(path, options, preview_limit, None)?;
    let (layout, columns) = json_scan_layout_and_columns(&scan)?;
    let rows = preview_rows.into_iter().map(|value| project_json_row(value, &columns, layout)).collect::<Vec<_>>();
    Ok(ParsedImportFile {
        columns,
        rows,
        total_rows: scan.total_rows,
        sql_hex_literals: false,
        effective_encoding: None,
    })
}

// ---------------------------------------------------------------------------
// SQL 脚本导入：从 .sql 文件中提取 INSERT / REPLACE 语句的数据行
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SqlInsertTarget {
    table: Vec<String>,
    columns: Vec<String>,
    columns_generated: bool,
}

/// 按选择的文本编码解码 SQL 脚本字节（未指定时自动检测），返回脚本文本与实际编码。
fn decode_sql_script_bytes(
    bytes: &[u8],
    requested: Option<TableImportTextEncoding>,
) -> Result<(String, TableImportTextEncoding), String> {
    let (encoding, bom_len) = resolve_text_encoding_from_bytes(bytes, requested)?;
    let charset = encoding.encoding().ok_or_else(|| "SQL import requires a resolved text encoding".to_string())?;
    let (decoded, _, _) = charset.decode(&bytes[bom_len.min(bytes.len())..]);
    Ok((decoded.into_owned(), encoding))
}

/// 源 SQL 方言家族：决定未加引号标识符的大小写折叠规则。
/// 字符串/表达式/标识符的词法解析已交给 sqlparser（按方言正确解释反斜杠、E'...'、
/// X'...' 等），这里只按方言决定标识符的显示与比较规则，避免把 PostgreSQL 的
/// "Foo" 与 foo 错误合并。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqlImportDialectFamily {
    Postgres,
    MySql,
    Sqlite,
    SqlServer,
    Oracle,
    Generic,
}

fn sql_import_dialect_family(db_type: DatabaseType) -> SqlImportDialectFamily {
    if matches!(
        db_type,
        DatabaseType::Postgres
            | DatabaseType::Redshift
            | DatabaseType::Kingbase
            | DatabaseType::Highgo
            | DatabaseType::Uxdb
            | DatabaseType::Vastbase
            | DatabaseType::OpenGauss
            | DatabaseType::Gaussdb
            | DatabaseType::Kwdb
            | DatabaseType::Iris
    ) {
        SqlImportDialectFamily::Postgres
    } else if matches!(
        db_type,
        DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::ManticoreSearch
            | DatabaseType::Goldendb
    ) {
        SqlImportDialectFamily::MySql
    } else if matches!(
        db_type,
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1
    ) {
        SqlImportDialectFamily::Sqlite
    } else if matches!(db_type, DatabaseType::SqlServer) {
        SqlImportDialectFamily::SqlServer
    } else if matches!(
        db_type,
        DatabaseType::Oracle
            | DatabaseType::Dameng
            | DatabaseType::OceanbaseOracle
            | DatabaseType::Yashandb
            | DatabaseType::Oscar
            | DatabaseType::Xugu
    ) {
        SqlImportDialectFamily::Oracle
    } else {
        SqlImportDialectFamily::Generic
    }
}

/// 目标表能否存储二进制，从而接受十六进制字面量。
///
/// 同属 MySQL 系的 Doris 不支持用 VARBINARY 建表和存储，ManticoreSearch 没有二进制类型：放行只会让导入
/// 在建表或写入时才失败，因此预览阶段就拒绝。新增目标前需确认它有可以建表的二进制列类型，
/// 并同步 [`binary_data_type`] 与前端的 `importDataTypeForDatabase`。
fn sql_import_supports_hex_literals(db_type: DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Mysql | DatabaseType::Goldendb | DatabaseType::StarRocks)
}

fn sql_import_parser_dialect(family: SqlImportDialectFamily) -> Box<dyn sqlparser::dialect::Dialect> {
    match family {
        SqlImportDialectFamily::Postgres => Box::new(PostgreSqlDialect {}),
        SqlImportDialectFamily::MySql => Box::new(MySqlDialect {}),
        SqlImportDialectFamily::Sqlite => Box::new(SQLiteDialect {}),
        SqlImportDialectFamily::SqlServer => Box::new(MsSqlDialect {}),
        SqlImportDialectFamily::Oracle => Box::new(OracleDialect {}),
        SqlImportDialectFamily::Generic => Box::new(GenericDialect {}),
    }
}

/// 标识符的展示名：PostgreSQL 未加引号标识符折叠为小写，加引号保留原样；
/// 其它方言保留原文大小写。
fn sql_import_ident_display(ident: &Ident, family: SqlImportDialectFamily) -> String {
    if family == SqlImportDialectFamily::Postgres && ident.quote_style.is_none() {
        ident.value.to_lowercase()
    } else {
        ident.value.clone()
    }
}

/// 按方言比较表名和列名的各个标识符。
/// - PostgreSQL：未加引号已折叠为小写、加引号保留原样，精确比较即可区分 "Foo" 与 foo。
/// - 其它方言（MySQL/SQLite/…）：列名大小写不敏感。
fn sql_import_names_match(a: &[String], b: &[String], family: SqlImportDialectFamily) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(left, right)| {
            if family == SqlImportDialectFamily::Postgres {
                left == right
            } else {
                left.eq_ignore_ascii_case(right)
            }
        })
}

fn sql_import_object_name_parts(name: &ObjectName, family: SqlImportDialectFamily) -> Option<Vec<String>> {
    name.0.iter().map(|part| part.as_ident().map(|ident| sql_import_ident_display(ident, family))).collect()
}

/// Database context belongs to the source script, not to the selected destination table.
#[derive(Clone)]
struct SqlImportNamespace {
    family: SqlImportDialectFamily,
    database: Option<Vec<String>>,
}

impl SqlImportNamespace {
    fn new(family: SqlImportDialectFamily) -> Self {
        Self { family, database: None }
    }

    fn apply_use(&mut self, statement: &sqlparser::ast::Use) {
        use sqlparser::ast::Use;
        if !matches!(
            self.family,
            SqlImportDialectFamily::MySql | SqlImportDialectFamily::SqlServer | SqlImportDialectFamily::Generic
        ) {
            return;
        }
        if let Use::Object(name) | Use::Database(name) = statement {
            self.database = sql_import_object_name_parts(name, self.family).filter(|parts| !parts.is_empty());
        }
    }

    fn table_identity(&self, parts: Vec<String>) -> Vec<String> {
        let Some(database) = self.database.as_ref() else {
            return parts;
        };
        match (self.family, parts.len()) {
            (SqlImportDialectFamily::SqlServer, 1) => {
                // An empty schema denotes the session user's default schema.
                database.iter().cloned().chain([String::new()]).chain(parts).collect()
            }
            (SqlImportDialectFamily::SqlServer, 2) | (_, 1) => database.iter().cloned().chain(parts).collect(),
            _ => parts,
        }
    }
}

/// 从 `ObjectName`（可能是 `schema.column`）取出最后一个标识符部分。
fn sql_import_object_name_ident<'a>(name: &'a ObjectName, what: &str) -> Result<&'a Ident, String> {
    let Some(last) = name.0.last() else {
        return Err(format!("SQL import: empty {what} name"));
    };
    match last {
        ObjectNamePart::Identifier(ident) => Ok(ident),
        ObjectNamePart::Function(_) => Err(format!("SQL import: function-based {what} names are not supported")),
    }
}

fn sql_import_number_value(raw: &str, context: &str) -> Result<serde_json::Value, String> {
    // 优先保留整数精度；小数与科学计数法回退到浮点。
    if let Ok(integer) = raw.parse::<i64>() {
        return Ok(serde_json::Value::Number(integer.into()));
    }
    if let Ok(float) = raw.parse::<f64>() {
        if float.is_finite() {
            if float.fract() == 0.0 && float >= i64::MIN as f64 && float < -(i64::MIN as f64) {
                let integer = float as i64;
                if integer as f64 == float {
                    return Ok(serde_json::Value::Number(integer.into()));
                }
            }
            if let Some(number) = serde_json::Number::from_f64(float) {
                return Ok(serde_json::Value::Number(number));
            }
        }
    }
    Err(format!("{context}: unsupported numeric literal '{raw}'"))
}

fn sql_import_is_bit_literal(raw: &str) -> bool {
    !raw.is_empty() && raw.bytes().all(|byte| byte == b'0' || byte == b'1')
}

// SQL imports round-trip rows through the preview and prepared-source JSON. Keep
// allowlisted server-evaluated expressions as a fixed marker so the SQL builder
// can emit only its own canonical expression, never arbitrary frontend text.
fn sql_import_current_timestamp_value() -> serde_json::Value {
    serde_json::json!({ SQL_IMPORT_EXPRESSION_KEY: SQL_IMPORT_CURRENT_TIMESTAMP })
}

pub(crate) fn sql_import_is_current_timestamp_value(value: &serde_json::Value) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == 1
            && object.get(SQL_IMPORT_EXPRESSION_KEY).and_then(serde_json::Value::as_str)
                == Some(SQL_IMPORT_CURRENT_TIMESTAMP)
    })
}

/// 十六进制字面量（`X'..'`、`0x..`）的内部标记。用标记而不是 `0x..` 文本承载，写入时才能与
/// 恰好以 `0x` 开头的普通字符串区分开，并原样写回字面量，由服务器按目标列类型解释。
fn sql_import_hex_literal_value(raw: &str) -> Option<serde_json::Value> {
    if !raw.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    // MySQL 把奇数位的 0xABC 视为 0x0ABC；X'..' 只接受偶数位，补零后两种写法等价。
    let hex = if raw.len() % 2 == 1 { format!("0{raw}") } else { raw.to_string() };
    Some(serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: hex }))
}

fn sql_import_hex_literal_marker(value: &serde_json::Value) -> Option<&str> {
    let object = value.as_object().filter(|object| object.len() == 1)?;
    object.get(SQL_IMPORT_HEX_LITERAL_KEY)?.as_str()
}

/// 返回可以安全拼进 SQL 的十六进制内容。标记会经过前端往返，这里必须重新校验。
fn sql_import_hex_literal(value: &serde_json::Value) -> Option<&str> {
    sql_import_hex_literal_marker(value)
        .filter(|hex| hex.len() % 2 == 0 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// 截短预览里的二进制值。SQL 导入总是重新读取源文件，预览行只用于展示和建表类型推断。
fn shorten_sql_import_hex_preview(value: &mut serde_json::Value) {
    let Some(shortened) = sql_import_hex_literal(value)
        .filter(|hex| hex.len() > SQL_IMPORT_PREVIEW_HEX_DIGITS)
        .map(|hex| format!("{}…", &hex[..SQL_IMPORT_PREVIEW_HEX_DIGITS]))
    else {
        return;
    };
    *value = serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: shortened });
}

fn sql_import_is_current_timestamp_function(function: &sqlparser::ast::Function) -> bool {
    let name = function.name.to_string().to_ascii_lowercase();
    if !matches!(name.as_str(), "now" | "sysdate" | "current_timestamp" | "localtime" | "localtimestamp") {
        return false;
    }
    match &function.args {
        FunctionArguments::None => true,
        FunctionArguments::List(list) => {
            list.args.is_empty() && list.clauses.is_empty() && list.duplicate_treatment.is_none()
        }
        _ => false,
    }
}

fn sql_import_current_timestamp_sql(db_type: &DatabaseType) -> &'static str {
    if *db_type == DatabaseType::ClickHouse {
        "now()"
    } else {
        "CURRENT_TIMESTAMP"
    }
}

fn sql_import_expr_value(expr: &Expr, hex_literals: bool, context: &str) -> Result<serde_json::Value, String> {
    match expr {
        Expr::Value(value) => match &value.value {
            SqlValue::Number(raw, _) => sql_import_number_value(raw.as_str(), context),
            SqlValue::Boolean(flag) => Ok(serde_json::Value::Bool(*flag)),
            SqlValue::Null => Ok(serde_json::Value::Null),
            // 位串字面量（如 MySQL/Postgres 的 b'0'、b'1'、B'101'）：由 0 与 1 构成，
            // 能够无损作为文本导入并在写入目标列（如 bit/bit(1)）时还原为位字面量。
            SqlValue::SingleQuotedByteStringLiteral(raw) | SqlValue::DoubleQuotedByteStringLiteral(raw)
                if sql_import_is_bit_literal(raw.as_str()) =>
            {
                Ok(serde_json::Value::String(raw.clone()))
            }
            // MySQL 系的 X'..' / 0x.. 是二进制串，写入时原样还原成字面量。
            SqlValue::HexStringLiteral(raw) if hex_literals => {
                sql_import_hex_literal_value(raw).ok_or_else(|| format!("{context}: invalid hex literal"))
            }
            // 其它目标无法存储二进制，或字面量含义不同（如 PostgreSQL 的 X'..' 是位串），
            // 且无法无损地作为文本导入，明确拒绝而非静默改写。
            SqlValue::HexStringLiteral(_)
            | SqlValue::SingleQuotedByteStringLiteral(_)
            | SqlValue::DoubleQuotedByteStringLiteral(_) => {
                Err(format!("{context}: binary/hex literals (X'..', B'..') are not supported for SQL import"))
            }
            SqlValue::Placeholder(_) => Err(format!("{context}: bind placeholders are not supported for SQL import")),
            // 普通字符串字面量：转义已由 sqlparser 按源方言正确解码。
            other => match other.clone().into_string() {
                Some(text) => Ok(serde_json::Value::String(text)),
                None => Err(format!("{context}: unsupported SQL literal")),
            },
        },
        // 一元正负号作用于数值字面量：`-1.5`、`+3` 等是合法值，不能当表达式拒绝。
        Expr::UnaryOp { op, expr } => match op {
            UnaryOperator::Minus => {
                if let Expr::Value(value) = expr.as_ref() {
                    if let SqlValue::Number(raw, _) = &value.value {
                        return sql_import_number_value(&format!("-{raw}"), context);
                    }
                }
                Err(sql_import_unsupported_expression(context))
            }
            UnaryOperator::Plus => {
                if let Expr::Value(value) = expr.as_ref() {
                    if let SqlValue::Number(raw, _) = &value.value {
                        return sql_import_number_value(raw.as_str(), context);
                    }
                }
                Err(sql_import_unsupported_expression(context))
            }
            _ => Err(sql_import_unsupported_expression(context)),
        },
        // `DATE '...'`、`TIMESTAMP '...'`、`TIME '...'` 等标准字面量：值就是引号里的字符串，无损导入。
        Expr::TypedString(typed) => sql_import_typed_string(typed, context),
        // 白名单字面量日期函数（TO_DATE/TO_TIMESTAMP/...）：参数全为字符串字面量时按第一个参数导入。
        Expr::Function(function) => {
            if sql_import_is_current_timestamp_function(function) {
                Ok(sql_import_current_timestamp_value())
            } else {
                sql_import_literal_temporal_function(function, context)
            }
        }
        _ => Err(sql_import_unsupported_expression(context)),
    }
}

/// `DATE '...'`、`TIMESTAMP '...'`、`TIME '...'` 这类标准字面量：值就是引号里的字符串，
/// 无损地作为字符串导入。其它 TypedString（如 INTERVAL）语义更复杂，不展开。
fn sql_import_typed_string(typed: &sqlparser::ast::TypedString, context: &str) -> Result<serde_json::Value, String> {
    match &typed.data_type {
        DataType::Date | DataType::Time(..) | DataType::Timestamp(..) => match typed.value.clone().into_string() {
            Some(text) => Ok(serde_json::Value::String(text)),
            None => Err(sql_import_unsupported_expression(context)),
        },
        _ => Err(sql_import_unsupported_expression(context)),
    }
}

/// 白名单“字面量日期函数”：`TO_DATE('2021-09-08 09:06:25', 'YYYY-MM-DD HH24:MI:SS')` 这类调用，
/// 当参数全部是字符串字面量时，其“值”就是第一个字符串实参表示的日期时间，按该字符串无损导入。
/// 任何非字面量参数（列引用、表达式、命名参数、ORDER BY 子句等）都不展开，回退到“表达式不支持”，
/// 避免静默改变语句语义。
fn sql_import_literal_temporal_function(
    function: &sqlparser::ast::Function,
    context: &str,
) -> Result<serde_json::Value, String> {
    let name = function.name.to_string().to_ascii_lowercase();
    if !matches!(name.as_str(), "to_date" | "to_timestamp" | "to_timestamp_tz") {
        return Err(sql_import_unsupported_expression(context));
    }
    let FunctionArguments::List(list) = &function.args else {
        return Err(sql_import_unsupported_expression(context));
    };
    if list.args.is_empty() || !list.clauses.is_empty() || list.duplicate_treatment.is_some() {
        return Err(sql_import_unsupported_expression(context));
    }

    let mut first_value: Option<String> = None;
    for arg in &list.args {
        let FunctionArg::Unnamed(FunctionArgExpr::Expr(Expr::Value(value))) = arg else {
            return Err(sql_import_unsupported_expression(context));
        };
        let text = value.clone().into_string().ok_or_else(|| sql_import_unsupported_expression(context))?;
        if first_value.is_none() {
            first_value = Some(text);
        }
    }

    let value = first_value.expect("args non-empty checked above");
    Ok(serde_json::Value::String(value))
}

fn sql_import_unsupported_expression(context: &str) -> String {
    format!(
        "{context}: expressions (functions, operators, casts, ...) are not supported; \
         SQL import only accepts literal values so statement semantics are preserved"
    )
}

/// 前端按这条文案的前缀把整库导出转交给「执行 SQL 文件」，修改时需同步 TableImportDialog.vue。
fn sql_import_multiple_tables_error(first: &[String], second: &[String], family: SqlImportDialectFamily) -> String {
    let first_name = first.last().expect("first table name");
    let second_name = second.last().expect("second table name");
    if sql_import_names_match(std::slice::from_ref(first_name), std::slice::from_ref(second_name), family) {
        format!("SQL import supports one table per file; found '{}' and '{}'", first.join("."), second.join("."))
    } else {
        format!("SQL import supports one table per file; found '{first_name}' and '{second_name}'")
    }
}

/// 解析单条 INSERT 语句，把值行登记到 `target`/`rows`。
/// REPLACE、INSERT IGNORE、INSERT ... SELECT、INSERT ... SET、ON CONFLICT 等无法用
/// 普通 INSERT 无损表达的构造一律拒绝。
fn parse_sql_insert_statement(
    insert: &Insert,
    namespace: &SqlImportNamespace,
    hex_literals: bool,
    target: &mut Option<SqlInsertTarget>,
    rows: &mut Vec<Vec<serde_json::Value>>,
    preview_limit: usize,
    total_rows: &mut usize,
) -> Result<(), String> {
    if insert.replace_into {
        return Err(
            "SQL import does not support REPLACE; its delete-then-insert conflict semantics cannot be preserved"
                .to_string(),
        );
    }
    if insert.ignore {
        return Err("SQL import does not support INSERT IGNORE".to_string());
    }
    if insert.or.is_some() {
        return Err("SQL import does not support INSERT OR ... conflict clauses".to_string());
    }
    if insert.on.is_some() {
        return Err("SQL import does not support ON DUPLICATE KEY / ON CONFLICT clauses".to_string());
    }
    if !insert.assignments.is_empty() {
        return Err("SQL import does not support INSERT ... SET".to_string());
    }
    if insert.returning.is_some() || insert.output.is_some() {
        return Err("SQL import does not support INSERT ... RETURNING / OUTPUT".to_string());
    }

    let table_ref = match &insert.table {
        TableObject::TableName(name) => name,
        TableObject::TableFunction(_) | TableObject::TableQuery(_) => {
            return Err("SQL import only supports INSERT into a named table".to_string());
        }
    };
    let family = namespace.family;
    let table = sql_import_object_name_parts(table_ref, family)
        .filter(|parts| !parts.is_empty())
        .ok_or_else(|| "SQL import only supports INSERT into a named table".to_string())?;
    let table = namespace.table_identity(table);
    let table_name = table.last().expect("table name is nonempty");

    if let Some(existing) = target.as_ref() {
        if !sql_import_names_match(&existing.table, &table, family) {
            return Err(sql_import_multiple_tables_error(&existing.table, &table, family));
        }
    }

    let explicit_columns = insert
        .columns
        .iter()
        .map(|column| {
            sql_import_object_name_ident(column, "column").map(|ident| sql_import_ident_display(ident, family))
        })
        .collect::<Result<Vec<String>, String>>()?;

    let Some(source) = insert.source.as_deref() else {
        return Err("SQL import only supports INSERT ... VALUES".to_string());
    };
    let SetExpr::Values(values) = source.body.as_ref() else {
        return Err("SQL import only supports INSERT ... VALUES; INSERT ... SELECT is not supported".to_string());
    };

    // 登记/校验列清单：显式列优先，无列清单时延后到首行按值数量推断（保留旧行为），
    // 列名比较改为按方言规则（区分引号状态）。
    if !explicit_columns.is_empty() {
        match target.as_mut() {
            None => {
                *target =
                    Some(SqlInsertTarget { table: table.clone(), columns: explicit_columns, columns_generated: false });
            }
            Some(existing) => {
                if !sql_import_names_match(&existing.columns, &explicit_columns, family) {
                    if existing.columns_generated && existing.columns.len() == explicit_columns.len() {
                        existing.columns = explicit_columns;
                        existing.columns_generated = false;
                    } else {
                        return Err(format!("INSERT statements use different column lists for table '{}'", table_name));
                    }
                }
            }
        }
    }

    for row in &values.rows {
        let values = &row.content;
        if target.is_none() {
            if values.is_empty() {
                return Err("INSERT statement has an empty value tuple".to_string());
            }
            let columns = (0..values.len()).map(|index| format!("column_{}", index + 1)).collect::<Vec<_>>();
            *target = Some(SqlInsertTarget { table: table.clone(), columns, columns_generated: true });
        }
        let columns = &target.as_ref().expect("insert target registered above").columns;
        if values.len() != columns.len() {
            return Err(format!(
                "INSERT row has {} values but table '{}' expects {} columns",
                values.len(),
                table_name,
                columns.len()
            ));
        }
        let mut converted = Vec::with_capacity(values.len());
        for (index, value) in values.iter().enumerate() {
            let context = format!("SQL import: table '{table_name}', column {}", columns[index]);
            converted.push(sql_import_expr_value(value, hex_literals, &context)?);
        }
        *total_rows += 1;
        if rows.len() < preview_limit {
            rows.push(converted);
        }
    }
    Ok(())
}

/// 跳过语句开头的空白与 SQL 注释，返回正文的起始字节位置。
fn sql_import_statement_start(statement: &str) -> usize {
    let bytes = statement.as_bytes();
    let mut index = 0usize;
    loop {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index + 1 < bytes.len() && bytes[index] == b'-' && bytes[index + 1] == b'-' {
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if index < bytes.len() && bytes[index] == b'#' {
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if index + 1 < bytes.len() && bytes[index] == b'/' && bytes[index + 1] == b'*' {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 2).min(bytes.len());
            continue;
        }
        break;
    }
    index
}

/// 返回语句的第一个关键字（用于判断语句是否以 INSERT/REPLACE 开头）。
fn sql_import_leading_keyword(statement: &str) -> Option<String> {
    let bytes = statement.as_bytes();
    let start = sql_import_statement_start(statement);
    let mut index = start;
    while index < bytes.len() && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_') {
        index += 1;
    }
    if index == start {
        return None;
    }
    Some(statement[start..index].to_string())
}

/// 只从语句开头取出 INSERT / REPLACE 的目标表名，不要求整条语句可以导入。
fn sql_import_insert_table_name(
    statement: &str,
    dialect: &dyn sqlparser::dialect::Dialect,
    family: SqlImportDialectFamily,
) -> Option<Vec<String>> {
    let keyword = sql_import_leading_keyword(statement)?;
    if !keyword.eq_ignore_ascii_case("INSERT") && !keyword.eq_ignore_ascii_case("REPLACE") {
        return None;
    }
    let body = &statement[sql_import_statement_start(statement) + keyword.len()..];
    let mut end = body.len().min(SQL_IMPORT_TABLE_PROBE_BYTES);
    while !body.is_char_boundary(end) {
        end -= 1;
    }
    let mut tokens = Vec::new();
    // 截断可能落在字符串中间；出错前已经识别的 token 足够取得表名。
    let _ = Tokenizer::new(dialect, &body[..end]).tokenize_with_location_into_buf(&mut tokens);
    let mut tokens =
        tokens.into_iter().map(|token| token.token).filter(|token| !matches!(token, Token::Whitespace(_))).peekable();

    const MODIFIERS: [&str; 13] = [
        "LOW_PRIORITY",
        "HIGH_PRIORITY",
        "DELAYED",
        "IGNORE",
        "OR",
        "REPLACE",
        "ROLLBACK",
        "ABORT",
        "FAIL",
        "ALL",
        "OVERWRITE",
        "INTO",
        "TABLE",
    ];
    while tokens
        .next_if(|token| {
            matches!(token, Token::Word(word) if word.quote_style.is_none()
                && MODIFIERS.iter().any(|modifier| word.value.eq_ignore_ascii_case(modifier)))
        })
        .is_some()
    {}

    let mut parts = Vec::new();
    loop {
        if parts.len() == 1
            && family == SqlImportDialectFamily::SqlServer
            && tokens.next_if_eq(&Token::Period).is_some()
        {
            parts.push(String::new());
            continue;
        }
        let Token::Word(word) = tokens.next()? else {
            return None;
        };
        let ident = match word.quote_style {
            Some(quote) => Ident::with_quote(quote, word.value),
            None => Ident::new(word.value),
        };
        parts.push(sql_import_ident_display(&ident, family));
        if tokens.next_if_eq(&Token::Period).is_none() {
            return Some(parts);
        }
    }
}

/// 被拒绝脚本的目标表探测。
///
/// 整库导出常在第一张表就遇到不支持的内容（`INSERT IGNORE`、函数、二进制值……），此时还没读到
/// 第二张表。只报告那条内容会让用户误以为文件坏了，前端也无从转交「执行 SQL 文件」，
/// 因此预览在放弃之前先确认文件里是否还有其它表。
struct SqlImportTableProbe {
    first: Option<Vec<String>>,
    second: Option<Vec<String>>,
    namespace: SqlImportNamespace,
}

impl SqlImportTableProbe {
    fn new(target: Option<&SqlInsertTarget>, namespace: &SqlImportNamespace) -> Self {
        Self { first: target.map(|target| target.table.clone()), second: None, namespace: namespace.clone() }
    }

    fn observe<'a>(
        &mut self,
        statements: impl IntoIterator<Item = &'a str>,
        dialect: &dyn sqlparser::dialect::Dialect,
    ) {
        for statement in statements {
            if self.second.is_some() {
                return;
            }
            if sql_import_leading_keyword(statement).is_some_and(|keyword| keyword.eq_ignore_ascii_case("USE")) {
                if let Ok(statements) = Parser::parse_sql(dialect, statement) {
                    for statement in statements {
                        if let Statement::Use(context) = statement {
                            self.namespace.apply_use(&context);
                        }
                    }
                }
                continue;
            }
            let Some(table) = sql_import_insert_table_name(statement, dialect, self.namespace.family) else {
                continue;
            };
            let table = self.namespace.table_identity(table);
            match &self.first {
                None => self.first = Some(table),
                Some(first) if !sql_import_names_match(first, &table, self.namespace.family) => {
                    self.second = Some(table)
                }
                Some(_) => {}
            }
        }
    }

    /// 找到第二张表时返回多表错误，否则保留原始的拒绝原因。
    fn into_error(self, rejection: String) -> String {
        match (self.first, self.second) {
            (Some(first), Some(second)) => sql_import_multiple_tables_error(&first, &second, self.namespace.family),
            _ => rejection,
        }
    }
}

pub fn parse_sql_bytes_with_options(
    bytes: &[u8],
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let (text, encoding) = decode_sql_script_bytes(bytes, options.encoding)?;
    let family = options.sql_dialect.map(sql_import_dialect_family).unwrap_or(SqlImportDialectFamily::Generic);
    let dialect = sql_import_parser_dialect(family);
    let hex_literals = options.sql_dialect.is_some_and(sql_import_supports_hex_literals);

    // 复用 sql.rs 的方言感知拆分器：正确处理 MySQL DELIMITER、PostgreSQL 美元引用、
    // SQL Server GO、Oracle / 等，替代原来按分号裸切的实现。
    let statements = match options.sql_dialect {
        Some(db_type) => crate::sql::split_sql_statements_for_database(&text, db_type),
        None => crate::sql::split_sql_statements(&text),
    };

    let mut target: Option<SqlInsertTarget> = None;
    let mut namespace = SqlImportNamespace::new(family);
    let mut rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut total_rows = 0usize;
    if let Err(rejection) = collect_sql_import_rows(
        statements.iter().map(String::as_str),
        dialect.as_ref(),
        &mut namespace,
        hex_literals,
        &mut target,
        &mut rows,
        preview_limit,
        &mut total_rows,
    ) {
        let mut probe = SqlImportTableProbe::new(target.as_ref(), &namespace);
        probe.observe(statements.iter().skip(rejection.statement_index).map(String::as_str), dialect.as_ref());
        return Err(probe.into_error(rejection.message));
    }

    let target = target.ok_or_else(|| "No INSERT statements found in SQL file".to_string())?;
    Ok(ParsedImportFile {
        columns: target.columns,
        rows,
        total_rows,
        sql_hex_literals: hex_literals,
        effective_encoding: Some(encoding),
    })
}

/// 无法导入的语句，以及它在本批语句中的位置。
struct SqlImportRejection {
    statement_index: usize,
    message: String,
}

/// 逐条语句把 INSERT 数据行登记到 `target` / `rows`。
///
/// 非流式的 [`parse_sql_bytes_with_options`] 与流式的 [`SqlImportRowStream`] 共用这段
/// 解析逻辑，保证两条路径的取值白名单、方言标识符折叠与错误信息完全一致，
/// 只有「行以什么节奏产出」不同。
fn collect_sql_import_rows<'a>(
    statements: impl IntoIterator<Item = &'a str>,
    dialect: &dyn sqlparser::dialect::Dialect,
    namespace: &mut SqlImportNamespace,
    hex_literals: bool,
    target: &mut Option<SqlInsertTarget>,
    rows: &mut Vec<Vec<serde_json::Value>>,
    preview_limit: usize,
    total_rows: &mut usize,
) -> Result<(), SqlImportRejection> {
    for (statement_index, statement_sql) in statements.into_iter().enumerate() {
        let reject = |message: String| SqlImportRejection { statement_index, message };
        let parsed = match Parser::parse_sql(dialect, statement_sql) {
            Ok(statements) => statements,
            Err(error) => {
                // 非 INSERT 语句（DDL、SET、……）不属于数据导入范畴，跳过；
                // 以 INSERT/REPLACE 开头却解析失败的语句必须报错，不能静默丢弃。
                let keyword = sql_import_leading_keyword(statement_sql);
                let is_insert = keyword
                    .as_deref()
                    .is_some_and(|word| word.eq_ignore_ascii_case("INSERT") || word.eq_ignore_ascii_case("REPLACE"));
                if is_insert {
                    return Err(reject(format!("SQL import could not parse INSERT statement: {error}")));
                }
                continue;
            }
        };
        for statement in parsed {
            match statement {
                Statement::Insert(insert) => {
                    parse_sql_insert_statement(
                        &insert,
                        namespace,
                        hex_literals,
                        target,
                        rows,
                        preview_limit,
                        total_rows,
                    )
                    .map_err(reject)?;
                }
                Statement::Use(context) => namespace.apply_use(&context),
                _ => {}
            }
        }
    }
    Ok(())
}

pub fn parse_sql_bytes(bytes: &[u8], preview_limit: usize) -> Result<ParsedImportFile, String> {
    parse_sql_bytes_with_options(bytes, &TableImportParseOptions::default(), preview_limit)
}

/// SQL 脚本导入的增量行流。
///
/// 旧实现会把整个脚本读成 `String`、拆成全部语句后把所有数据行物化成
/// `Vec<Vec<Value>>`，峰值内存随文件线性增长（实测约 10 倍脚本体积），这也是
/// 表导入原先给 `.sql` 设定 100 MB 上限的原因。这里改为分块解码 → 增量拆分语句
/// → 按批产出数据行，峰值内存从「整个文件 + 全部行」降到「一个解码分块 + 一条语句」。
///
/// 行语义与 [`parse_sql_bytes_with_options`] 共用 [`collect_sql_import_rows`]，
/// 因此取值白名单、方言折叠与报错文案保持一致。
struct SqlImportRowStream {
    decoder: SqlFileStreamDecoder,
    /// `None` 表示已经读到 EOF 并取走了 `finish()` 的收尾语句。
    splitter: Option<StreamingSqlFileSplitter>,
    namespace: SqlImportNamespace,
    hex_literals: bool,
    target: Option<SqlInsertTarget>,
    rows: Vec<Vec<serde_json::Value>>,
    total_rows: usize,
    /// 语句被拒绝后的目标表探测状态，供 [`Self::explain_rejection`] 继续扫描。
    rejected_tables: Option<SqlImportTableProbe>,
}

impl SqlImportRowStream {
    async fn open(
        file_path: &str,
        options: &TableImportParseOptions,
        bytes_read: Option<Arc<AtomicU64>>,
    ) -> Result<Self, String> {
        let family = options.sql_dialect.map(sql_import_dialect_family).unwrap_or(SqlImportDialectFamily::Generic);
        let parsing_options = match options.sql_dialect {
            Some(db_type) => SqlParsingOptions::for_database_type(db_type),
            None => SqlParsingOptions::default(),
        };
        // 目标为 MySQL 兼容库时按 mysqldump 的 `_binary '...'` 字面量规范化解码，
        // 与 SQL 文件执行路径保持一致；其它方言保持原始文本，避免误改普通字符串。
        let decoder = SqlFileStreamDecoder::open_for_import(
            Path::new(file_path),
            options.encoding.and_then(TableImportTextEncoding::encoding),
            family == SqlImportDialectFamily::MySql,
            bytes_read,
        )
        .await?;
        Ok(Self {
            decoder,
            splitter: Some(StreamingSqlFileSplitter::new(options.sql_dialect, parsing_options, false)),
            namespace: SqlImportNamespace::new(family),
            hex_literals: options.sql_dialect.is_some_and(sql_import_supports_hex_literals),
            target: None,
            rows: Vec::new(),
            total_rows: 0,
            rejected_tables: None,
        })
    }

    fn effective_encoding(&self) -> TableImportTextEncoding {
        table_import_text_encoding_from_charset(self.decoder.encoding())
    }

    fn columns(&self) -> Option<Vec<String>> {
        self.target.as_ref().map(|target| target.columns.clone())
    }

    /// 已经扫描到的数据行总数；脚本读完之前只是「目前读到多少」。
    fn total_rows(&self) -> usize {
        self.total_rows
    }

    /// 返回下一批最多 `max_rows` 行，`Ok(None)` 表示脚本已经读完。
    ///
    /// 单条 INSERT 语句的行会一次全部登记，因此内部缓冲区可能短暂超过 `max_rows`
    /// （上限是一条语句的数据量）；返回值仍然不超过 `max_rows`。
    async fn next_batch(&mut self, max_rows: usize) -> Result<Option<Vec<Vec<serde_json::Value>>>, String> {
        let max_rows = max_rows.max(1);
        while self.rows.len() < max_rows && self.splitter.is_some() {
            let statements = self.next_statements().await?;
            self.consume_statements(&statements)?;
        }
        if self.rows.is_empty() {
            return Ok(None);
        }
        let take = max_rows.min(self.rows.len());
        Ok(Some(self.rows.drain(..take).collect()))
    }

    /// 语句被拒绝后读完余下脚本，确认它是不是整库导出，并返回最能说明问题的错误。
    ///
    /// 只供预览使用：导入阶段可能已经写入部分数据，遇错应立即停止。
    async fn explain_rejection(&mut self, rejection: String) -> String {
        let Some(mut probe) = self.rejected_tables.take() else {
            return rejection;
        };
        while probe.second.is_none() && self.splitter.is_some() {
            // 余下内容无法解码时，原始的拒绝原因仍然是最有用的信息。
            let Ok(statements) = self.next_statements().await else {
                break;
            };
            let dialect = sql_import_parser_dialect(self.namespace.family);
            probe.observe(statements.iter().map(|statement| statement.sql.as_str()), dialect.as_ref());
        }
        probe.into_error(rejection)
    }

    async fn next_statements(&mut self) -> Result<Vec<crate::sql::SqlStatementWithControl>, String> {
        const SPLITTER_PRESENT: &str = "splitter stays present until the stream reaches EOF";
        Ok(match self.decoder.next_chunk().await? {
            Some(chunk) => self.splitter.as_mut().expect(SPLITTER_PRESENT).push_chunk(&chunk),
            None => self.splitter.take().expect(SPLITTER_PRESENT).finish(),
        })
    }

    fn consume_statements(&mut self, statements: &[crate::sql::SqlStatementWithControl]) -> Result<(), String> {
        let dialect = sql_import_parser_dialect(self.namespace.family);
        let sql = || statements.iter().map(|statement| statement.sql.as_str());
        collect_sql_import_rows(
            sql(),
            dialect.as_ref(),
            &mut self.namespace,
            self.hex_literals,
            &mut self.target,
            &mut self.rows,
            usize::MAX,
            &mut self.total_rows,
        )
        .map_err(|rejection| {
            let mut probe = SqlImportTableProbe::new(self.target.as_ref(), &self.namespace);
            probe.observe(sql().skip(rejection.statement_index), dialect.as_ref());
            self.rejected_tables = Some(probe);
            rejection.message
        })
    }
}

/// 流式 JSON 行来源：先整扫一遍拿到列清单与总行数，再由第二个阻塞线程按批推送行。
///
/// 列清单来自全体行（字段并集 / 最大列数），所以第一次扫描必须读完整个文件；
/// 但两次扫描都只保留当前批次的若干行，内存不再随文件体积增长。
struct JsonImportRowStream {
    receiver: tokio::sync::mpsc::Receiver<Result<Vec<Vec<serde_json::Value>>, String>>,
    columns: Vec<String>,
    total_rows: usize,
    bytes_read: Arc<AtomicU64>,
}

impl JsonImportRowStream {
    async fn open(path: &str, options: &TableImportParseOptions, batch_size: usize) -> Result<Self, String> {
        let bytes_read = Arc::new(AtomicU64::new(0));
        let started = std::time::Instant::now();
        let scan_path = path.to_string();
        let scan_options = options.clone();
        let scan_bytes_read = bytes_read.clone();
        let (scan, _) = tokio::task::spawn_blocking(move || {
            scan_json_file_rows(&scan_path, &scan_options, 0, Some(scan_bytes_read))
        })
        .await
        .map_err(|error| error.to_string())??;
        let (layout, columns) = json_scan_layout_and_columns(&scan)?;
        log::debug!(
            "JSON import scan rows={} columns={} bytes={} elapsed_ms={}",
            scan.total_rows,
            columns.len(),
            bytes_read.load(Ordering::Relaxed),
            started.elapsed().as_millis()
        );

        let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Vec<Vec<serde_json::Value>>, String>>(2);
        let producer_path = path.to_string();
        let producer_columns = columns.clone();
        let producer_bytes_read = bytes_read.clone();
        tokio::task::spawn_blocking(move || {
            stream_json_rows_to_channel(
                &producer_path,
                &producer_columns,
                layout,
                batch_size,
                sender,
                producer_bytes_read,
            );
        });

        Ok(Self { receiver, columns, total_rows: scan.total_rows, bytes_read })
    }
}

/// 第二个扫描遍次：按批把行送进有界通道，消费端跟不上时不会无限堆积内存。
fn stream_json_rows_to_channel(
    path: &str,
    columns: &[String],
    layout: JsonRowLayout,
    batch_size: usize,
    sender: tokio::sync::mpsc::Sender<Result<Vec<Vec<serde_json::Value>>, String>>,
    bytes_read: Arc<AtomicU64>,
) {
    let batch_size = batch_size.max(1);
    let mut pending: Vec<Vec<serde_json::Value>> = Vec::with_capacity(batch_size);
    let mut pending_bytes = 0usize;
    let mut first_batch = Some(std::time::Instant::now());
    let mut send = |rows: Vec<Vec<serde_json::Value>>, estimated_bytes: usize| {
        if let Some(started) = first_batch.take() {
            log::debug!(
                "JSON import projection first_batch_rows={} estimated_bytes={estimated_bytes} elapsed_ms={}",
                rows.len(),
                started.elapsed().as_millis()
            );
        }
        sender.blocking_send(Ok(rows)).map_err(|_| "JSON import consumer closed before the stream finished".to_string())
    };
    let result = visit_json_file_rows(path, Some(bytes_read), &mut |value| {
        let row = project_json_row(value, columns, layout);
        pending_bytes += super::row_payload_bytes(&row);
        pending.push(row);
        if pending.len() >= batch_size || pending_bytes >= ROW_BATCH_TARGET_BYTES {
            send(std::mem::take(&mut pending), pending_bytes)?;
            pending_bytes = 0;
            pending = Vec::with_capacity(batch_size);
        }
        Ok(())
    });
    match result {
        Ok(()) if pending.is_empty() => {}
        Ok(()) => {
            let _ = send(pending, pending_bytes);
        }
        Err(error) => {
            let _ = sender.blocking_send(Err(error));
        }
    }
}

/// 表导入的行来源。
///
/// 分隔文本与 Excel 仍然先把行解析进内存；`.sql` 脚本与 JSON 改用流式行来源
/// 增量产出，内存不再随文件体积增长，因此二者都没有 100 MB 的体积上限。
// Keep Parquet decoding in the DuckDB worker so compression and logical/nested type handling
// stay identical to normal DuckDB queries; the import pipeline only owns mapping and writes.
#[cfg(feature = "duckdb-sidecar")]
struct DuckDbParquetRowStream {
    context: DuckDbImportContext,
    file_path: String,
    columns: Vec<String>,
    total_rows: usize,
    next_offset: usize,
    pending: Option<Vec<Vec<serde_json::Value>>>,
}

#[cfg(feature = "duckdb-sidecar")]
impl DuckDbParquetRowStream {
    async fn open(context: DuckDbImportContext, file_path: &str, batch_size: usize) -> Result<Self, String> {
        let total_rows = duckdb_count_result(&context.execute(duckdb_parquet_count_sql(file_path), Some(1)).await?)?;
        if total_rows == 0 {
            return Err("Parquet file has no rows".to_string());
        }
        let first_batch_size = batch_size.max(1);
        let first = context
            .execute_preserving_insertion_order(
                duckdb_parquet_scan_sql(file_path, first_batch_size, None),
                Some(first_batch_size),
            )
            .await?;
        if total_rows > 0 && first.rows.is_empty() {
            return Err("DuckDB Parquet scan returned no rows for a non-empty file".to_string());
        }
        Ok(Self {
            context,
            file_path: file_path.to_string(),
            columns: first.columns,
            total_rows,
            next_offset: first.rows.len(),
            pending: (!first.rows.is_empty()).then_some(first.rows),
        })
    }

    fn columns(&self) -> Vec<String> {
        self.columns.clone()
    }

    fn total_rows(&self) -> usize {
        self.total_rows
    }

    async fn next_batch(&mut self, max_rows: usize) -> Result<Option<Vec<Vec<serde_json::Value>>>, String> {
        if let Some(rows) = self.pending.take() {
            return Ok(Some(rows));
        }
        if self.next_offset >= self.total_rows {
            return Ok(None);
        }
        let limit = max_rows.max(1);
        // The worker protocol exposes bounded query results but no cursor API. LIMIT/OFFSET keeps
        // each response bounded and lets the existing import writer retain its batch semantics.
        let result = self
            .context
            .execute_preserving_insertion_order(
                duckdb_parquet_scan_sql(&self.file_path, limit, Some(self.next_offset)),
                Some(limit),
            )
            .await?;
        if result.rows.is_empty() {
            return Err(format!(
                "DuckDB Parquet scan ended before the expected row count (read {}, expected {})",
                self.next_offset, self.total_rows
            ));
        }
        self.next_offset = self.next_offset.saturating_add(result.rows.len());
        Ok(Some(result.rows))
    }
}

enum ImportRowSource {
    Materialized {
        columns: Vec<String>,
        rows: std::vec::IntoIter<Vec<serde_json::Value>>,
        total_rows: usize,
    },
    Sql {
        stream: Box<SqlImportRowStream>,
        bytes_read: Arc<AtomicU64>,
        pending: Option<Vec<Vec<serde_json::Value>>>,
    },
    Json {
        stream: Box<JsonImportRowStream>,
    },
    #[cfg(feature = "duckdb-sidecar")]
    DuckDb {
        stream: Box<DuckDbParquetRowStream>,
    },
}

impl ImportRowSource {
    /// 打开行来源并预取第一批行。
    ///
    /// SQL 脚本的列清单来自第一条 INSERT 语句，必须先读出一批行，调用方才能在
    /// 写入前完成映射校验与导入计划编译；其余格式只有一种列清单，预取不影响语义。
    async fn open(
        file_path: &str,
        source_format: TableImportSourceFormat,
        parse_options: &TableImportParseOptions,
        text_source_columns: HashSet<String>,
        first_batch_rows: usize,
        duckdb_context: Option<DuckDbImportContext>,
    ) -> Result<Self, String> {
        // Parquet 导入仅在 duckdb-sidecar 构建下读取该上下文。
        #[cfg(not(feature = "duckdb-sidecar"))]
        let _ = duckdb_context;
        if source_format == TableImportSourceFormat::Sql {
            let bytes_read = Arc::new(AtomicU64::new(0));
            let mut stream = SqlImportRowStream::open(file_path, parse_options, Some(bytes_read.clone())).await?;
            let pending = stream.next_batch(first_batch_rows).await?;
            return Ok(Self::Sql { stream: Box::new(stream), bytes_read, pending });
        }
        if source_format == TableImportSourceFormat::Json {
            let stream = JsonImportRowStream::open(file_path, parse_options, first_batch_rows).await?;
            return Ok(Self::Json { stream: Box::new(stream) });
        }
        #[cfg(feature = "duckdb-sidecar")]
        if source_format == TableImportSourceFormat::Parquet {
            let context = duckdb_context.ok_or_else(|| "Parquet import requires a DuckDB connection".to_string())?;
            let stream = DuckDbParquetRowStream::open(context, file_path, first_batch_rows).await?;
            return Ok(Self::DuckDb { stream: Box::new(stream) });
        }
        let parsed = parse_import_file_with_options_and_text_columns(
            file_path,
            Some(source_format),
            parse_options,
            usize::MAX,
            text_source_columns,
        )
        .await?;
        Ok(Self::Materialized { columns: parsed.columns, rows: parsed.rows.into_iter(), total_rows: parsed.total_rows })
    }

    fn sql_hex_literals(&self) -> bool {
        matches!(self, Self::Sql { stream, .. } if stream.hex_literals)
    }

    fn columns(&self) -> Result<Vec<String>, String> {
        match self {
            Self::Materialized { columns, .. } => Ok(columns.clone()),
            Self::Sql { stream, .. } => {
                stream.columns().ok_or_else(|| "No INSERT statements found in SQL file".to_string())
            }
            Self::Json { stream, .. } => Ok(stream.columns.clone()),
            #[cfg(feature = "duckdb-sidecar")]
            Self::DuckDb { stream } => Ok(stream.columns()),
        }
    }

    fn total_rows(&self) -> usize {
        match self {
            Self::Materialized { total_rows, .. } => *total_rows,
            Self::Sql { stream, .. } => stream.total_rows(),
            Self::Json { stream, .. } => stream.total_rows,
            #[cfg(feature = "duckdb-sidecar")]
            Self::DuckDb { stream } => stream.total_rows(),
        }
    }

    /// 是否在写入前就已知全部行数。
    ///
    /// SQL 脚本只有在扫描到 EOF 后才知道总行数；JSON 的第一次扫描已经读完整个
    /// 文件，因此在写入前就可以给出确定的总行数。
    fn total_rows_known(&self) -> bool {
        matches!(self, Self::Materialized { .. } | Self::Json { .. })
    }

    /// 已读取的源字节数，用于大脚本的按字节进度；物化来源在解析阶段已经读完。
    fn bytes_read(&self, total_bytes: u64) -> u64 {
        match self {
            Self::Materialized { .. } => total_bytes,
            Self::Sql { bytes_read, .. } => bytes_read.load(Ordering::Relaxed).min(total_bytes),
            Self::Json { stream, .. } => stream.bytes_read.load(Ordering::Relaxed).min(total_bytes),
            #[cfg(feature = "duckdb-sidecar")]
            Self::DuckDb { .. } => total_bytes,
        }
    }

    async fn next_batch(&mut self, max_rows: usize) -> Result<Option<Vec<Vec<serde_json::Value>>>, String> {
        match self {
            Self::Materialized { rows, .. } => {
                let batch = rows.by_ref().take(max_rows).collect::<Vec<_>>();
                Ok((!batch.is_empty()).then_some(batch))
            }
            Self::Sql { stream, pending, .. } => {
                if let Some(batch) = pending.take() {
                    return Ok(Some(batch));
                }
                stream.next_batch(max_rows).await
            }
            Self::Json { stream, .. } => stream.receiver.recv().await.transpose(),
            #[cfg(feature = "duckdb-sidecar")]
            Self::DuckDb { stream } => stream.next_batch(max_rows).await,
        }
    }
}

/// 流式扫描 `.sql` 脚本：只保留前 `preview_limit` 行用于预览/建表推断，
/// 同时统计文件里的数据行总数（预览的 `totalRowsExact` 语义保持不变）。
/// 内存不再随脚本体积增长，因此大文件预览不会先把全部行物化再截断。
async fn parse_sql_streaming_preview(
    file_path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let mut stream = SqlImportRowStream::open(file_path, options, None).await?;
    let mut rows: Vec<Vec<serde_json::Value>> = Vec::new();
    loop {
        let batch = match stream.next_batch(preview_limit.max(1)).await {
            Ok(Some(batch)) => batch,
            Ok(None) => break,
            Err(error) => return Err(stream.explain_rejection(error).await),
        };
        if rows.len() >= preview_limit {
            continue;
        }
        let remaining = preview_limit - rows.len();
        rows.extend(batch.into_iter().take(remaining));
    }
    let columns = stream.columns().ok_or_else(|| "No INSERT statements found in SQL file".to_string())?;
    Ok(ParsedImportFile {
        columns,
        rows,
        total_rows: stream.total_rows(),
        sql_hex_literals: stream.hex_literals,
        effective_encoding: Some(stream.effective_encoding()),
    })
}

/// 解码器实际使用的 charset → 表导入对外暴露的编码枚举。
fn table_import_text_encoding_from_charset(charset: &'static encoding_rs::Encoding) -> TableImportTextEncoding {
    if charset == encoding_rs::UTF_8 {
        TableImportTextEncoding::Utf8
    } else if charset == encoding_rs::GBK {
        TableImportTextEncoding::Gbk
    } else if charset == encoding_rs::UTF_16LE {
        TableImportTextEncoding::Utf16Le
    } else if charset == encoding_rs::UTF_16BE {
        TableImportTextEncoding::Utf16Be
    } else {
        TableImportTextEncoding::Utf8
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum XlsxTemporalKind {
    Date,
    Time,
    DateTime,
    Duration,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct XlsxTemporalSection {
    condition: Option<ssfmt::ast::Condition>,
    kind: Option<XlsxTemporalKind>,
}

#[derive(Debug, Clone, Default, PartialEq)]
struct XlsxCellStyle {
    temporal_kind: Option<XlsxTemporalKind>,
    temporal_sections: Option<Arc<[XlsxTemporalSection]>>,
    number_format: Option<Arc<str>>,
}

impl XlsxCellStyle {
    fn temporal_kind_for(&self, value: f64) -> Option<XlsxTemporalKind> {
        let Some(sections) = self.temporal_sections.as_deref() else {
            return self.temporal_kind;
        };

        // Explicit conditions replace the positive/negative/zero section order.
        let section = if sections.iter().any(|section| section.condition.is_some()) {
            sections.iter().find(|section| section.condition.is_none_or(|condition| condition.evaluate(value)))
        } else {
            let index = if value < 0.0 && sections.len() > 1 {
                1
            } else if value == 0.0 && sections.len() == 3 {
                2
            } else {
                0
            };
            sections.get(index)
        };
        section.and_then(|section| section.kind)
    }
}

fn format_chrono_duration_hms(duration: chrono::Duration, wrap_to_day: bool) -> String {
    let mut millis = duration.num_milliseconds();
    let negative = millis < 0;
    if negative {
        millis = -millis;
    }

    const DAY_MILLIS: i64 = 24 * 60 * 60 * 1000;
    if wrap_to_day {
        millis %= DAY_MILLIS;
    }

    let hours = millis / (60 * 60 * 1000);
    let minutes = (millis / (60 * 1000)) % 60;
    let seconds = (millis / 1000) % 60;
    let sub_millis = millis % 1000;
    let sign = if negative { "-" } else { "" };
    if sub_millis == 0 {
        format!("{sign}{hours:02}:{minutes:02}:{seconds:02}")
    } else {
        let fraction = format!("{sub_millis:03}").trim_end_matches('0').to_string();
        format!("{sign}{hours:02}:{minutes:02}:{seconds:02}.{fraction}")
    }
}

fn xlsx_datetime_label(value: &ExcelDateTime, temporal_kind: Option<XlsxTemporalKind>) -> String {
    if matches!(temporal_kind, Some(XlsxTemporalKind::Duration)) || value.is_duration() {
        return value
            .as_duration()
            .map(|duration| format_chrono_duration_hms(duration, false))
            .unwrap_or_else(|| value.to_string());
    }

    if matches!(temporal_kind, Some(XlsxTemporalKind::Time)) {
        return value
            .as_duration()
            .map(|duration| format_chrono_duration_hms(duration, true))
            .unwrap_or_else(|| value.to_string());
    }

    let Some(datetime) = value.as_datetime() else {
        return value.to_string();
    };

    match temporal_kind {
        Some(XlsxTemporalKind::Date) => datetime.format("%Y-%m-%d").to_string(),
        Some(XlsxTemporalKind::DateTime) => datetime.format("%Y-%m-%d %H:%M:%S%.f").to_string(),
        None => {
            if (0.0..1.0).contains(&value.as_f64()) {
                value.to_string()
            } else {
                datetime.format("%Y-%m-%d %H:%M:%S%.f").to_string()
            }
        }
        Some(XlsxTemporalKind::Time) | Some(XlsxTemporalKind::Duration) => unreachable!("handled above"),
    }
}

fn xlsx_escape_code_unit(value: &str) -> Option<u16> {
    let digits = value.strip_prefix("_x")?.get(..5)?.strip_suffix('_')?;
    if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(digits, 16).ok()
}

fn xlsx_escaped_character(value: &str) -> Option<(char, usize)> {
    let first = xlsx_escape_code_unit(value)?;
    if let Some(character) = char::from_u32(first.into()) {
        return Some((character, 7));
    }
    let second = xlsx_escape_code_unit(value.get(7..)?)?;
    let character = char::decode_utf16([first, second]).next()?.ok()?;
    Some((character, 14))
}

/// Decode SpreadsheetML ST_Xstring escapes in one pass over the original text.
/// The underscore in `_x005F_x000D_` protects the literal `_x000D_`.
fn decode_xlsx_text(value: &str) -> Cow<'_, str> {
    let mut decoded = None;
    let mut copied = 0;
    for (start, _) in value.match_indices("_x") {
        if start < copied {
            continue;
        }
        let Some((character, length)) = xlsx_escaped_character(&value[start..]) else {
            continue;
        };
        let output = decoded.get_or_insert_with(|| String::with_capacity(value.len()));
        output.push_str(&value[copied..start]);
        output.push(character);
        copied = start + length;
    }
    match decoded {
        Some(mut output) => {
            output.push_str(&value[copied..]);
            Cow::Owned(output)
        }
        None => Cow::Borrowed(value),
    }
}

/// A rich-text run owns its escapes. Joining runs first could turn literal text into a control character.
fn read_xlsx_rich_text<R: BufRead>(
    reader: &mut XmlReader<R>,
    end: &[u8],
    buffer: &mut Vec<u8>,
    is_cancelled: impl Fn() -> bool,
) -> Result<Option<String>, String> {
    let mut value = String::new();
    let mut has_text = false;
    let mut run_start = None;
    let mut phonetic_depth = 0usize;
    loop {
        if is_cancelled() {
            return Err("Import cancelled".to_string());
        }
        buffer.clear();
        let event = reader.read_event_into(buffer).map_err(|error| {
            if is_cancelled() {
                "Import cancelled".to_string()
            } else {
                error.to_string()
            }
        })?;
        match event {
            Event::Start(element) if xml_local_name_eq(element.name().as_ref(), b"rPh") => {
                phonetic_depth += 1;
            }
            Event::End(element) if xml_local_name_eq(element.name().as_ref(), b"rPh") => {
                phonetic_depth = phonetic_depth.saturating_sub(1);
            }
            Event::Eof => return Err("Unexpected end of Excel rich text".to_string()),
            _ if phonetic_depth > 0 => {}
            Event::Start(element) if xml_local_name_eq(element.name().as_ref(), b"t") => {
                has_text = true;
                run_start = Some(value.len());
            }
            Event::Empty(element) if xml_local_name_eq(element.name().as_ref(), b"t") => {
                has_text = true;
            }
            Event::Text(text) if run_start.is_some() => {
                value.push_str(&text.unescape().map_err(|error| error.to_string())?)
            }
            Event::CData(text) if run_start.is_some() => {
                value.push_str(&text.decode().map_err(|error| error.to_string())?)
            }
            Event::End(element) if xml_local_name_eq(element.name().as_ref(), b"t") => {
                if let Some(start) = run_start.take() {
                    if let Cow::Owned(decoded) = decode_xlsx_text(&value[start..]) {
                        value.replace_range(start.., &decoded);
                    }
                }
            }
            Event::End(element) if xml_local_name_eq(element.name().as_ref(), end) => {
                return Ok(has_text.then_some(value))
            }
            _ => {}
        }
    }
}

/// A cell that only holds whitespace is the Excel user's idea of an empty cell: the spacebar
/// "clears" it, and the grid renders it indistinguishable from blank. With the option on it
/// therefore follows the empty-string rule and imports as NULL (covers spaces, tabs, and the
/// no-break spaces web exports leave behind); with the option off the value is preserved as-is.
fn xlsx_string_value(value: Cow<'_, str>, empty_string_as_null: bool) -> serde_json::Value {
    if empty_string_as_null && value.trim().is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::Value::String(value.into_owned())
    }
}

fn xlsx_number_value(value: f64) -> serde_json::Value {
    if value.is_finite() && value.fract() == 0.0 && value >= i64::MIN as f64 && value < -(i64::MIN as f64) {
        let integer = value as i64;
        if integer as f64 == value {
            return serde_json::Value::Number(integer.into());
        }
    }
    serde_json::Number::from_f64(value).map(serde_json::Value::Number).unwrap_or(serde_json::Value::Null)
}

fn xlsx_cell_value_with_temporal_kind(
    cell: &Data,
    temporal_kind: Option<XlsxTemporalKind>,
    empty_string_as_null: bool,
) -> serde_json::Value {
    match cell {
        Data::Empty => serde_json::Value::Null,
        Data::String(s) => xlsx_string_value(s.as_str().into(), empty_string_as_null),
        Data::Float(n) => xlsx_number_value(*n),
        Data::Int(n) => serde_json::Value::Number((*n).into()),
        Data::Bool(v) => serde_json::Value::Bool(*v),
        Data::DateTime(v) => serde_json::Value::String(xlsx_datetime_label(v, temporal_kind)),
        Data::DateTimeIso(v) => serde_json::Value::String(v.clone()),
        Data::DurationIso(v) => serde_json::Value::String(v.clone()),
        Data::Error(v) => serde_json::Value::String(v.to_string()),
    }
}

fn xlsx_numeric_display_text(value: f64, style: Option<&XlsxCellStyle>) -> String {
    style
        .and_then(|style| style.number_format.as_deref())
        .and_then(|format_code| {
            let format = ssfmt::NumberFormat::parse(format_code).ok()?;
            let mut options = ssfmt::FormatOptions::default();
            let lcid = format.sections().iter().flat_map(|section| &section.parts).find_map(|part| match part {
                ssfmt::ast::FormatPart::Locale(locale) => locale.lcid,
                _ => None,
            });
            // ssfmt 0.1 only provides en-US locale data; preserve the German separators explicitly.
            if lcid == Some(0x0407) {
                options.locale.decimal_separator = ',';
                options.locale.thousands_separator = '.';
            }
            Some(format.format(value, &options))
        })
        .unwrap_or_else(|| value.to_string())
}

fn xlsx_cell_text_value(cell: &Data, style: Option<&XlsxCellStyle>) -> Option<String> {
    if style.and_then(|style| style.temporal_kind).is_some() {
        return None;
    }
    match cell {
        Data::Float(value) if value.is_finite() => Some(xlsx_numeric_display_text(*value, style)),
        Data::Int(value) => Some(xlsx_numeric_display_text(*value as f64, style)),
        _ => None,
    }
}

pub fn xlsx_cell_value(cell: &Data) -> serde_json::Value {
    xlsx_cell_value_with_temporal_kind(cell, None, true)
}

fn xlsx_cell_label_with_temporal_kind(cell: &Data, temporal_kind: Option<XlsxTemporalKind>) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Float(n) => n.to_string(),
        Data::Int(n) => n.to_string(),
        Data::Bool(v) => v.to_string(),
        Data::DateTime(v) => xlsx_datetime_label(v, temporal_kind),
        Data::DateTimeIso(v) => v.clone(),
        Data::DurationIso(v) => v.clone(),
        Data::Error(v) => v.to_string(),
    }
}

pub fn xlsx_cell_label(cell: &Data) -> String {
    xlsx_cell_label_with_temporal_kind(cell, None)
}

fn xlsx_cell_is_empty(cell: &Data) -> bool {
    matches!(cell, Data::Empty)
}

fn xlsx_cell_ref_is_empty(cell: &DataRef<'_>) -> bool {
    matches!(cell, DataRef::Empty)
}

fn xlsx_cell_ref_value_with_temporal_kind(
    cell: &DataRef<'_>,
    temporal_kind: Option<XlsxTemporalKind>,
    empty_string_as_null: bool,
) -> serde_json::Value {
    match cell {
        DataRef::Empty => serde_json::Value::Null,
        DataRef::String(s) => xlsx_string_value(s.as_str().into(), empty_string_as_null),
        DataRef::SharedString(s) => xlsx_string_value((*s).into(), empty_string_as_null),
        DataRef::Float(n) => xlsx_number_value(*n),
        DataRef::Int(n) => serde_json::Value::Number((*n).into()),
        DataRef::Bool(v) => serde_json::Value::Bool(*v),
        DataRef::DateTime(v) => serde_json::Value::String(xlsx_datetime_label(v, temporal_kind)),
        DataRef::DateTimeIso(v) => serde_json::Value::String(v.clone()),
        DataRef::DurationIso(v) => serde_json::Value::String(v.clone()),
        DataRef::Error(v) => serde_json::Value::String(v.to_string()),
    }
}

fn xlsx_cell_ref_label_with_temporal_kind(cell: &DataRef<'_>, temporal_kind: Option<XlsxTemporalKind>) -> String {
    match cell {
        DataRef::Empty => String::new(),
        DataRef::String(s) => s.clone(),
        DataRef::SharedString(s) => (*s).to_string(),
        DataRef::Float(n) => n.to_string(),
        DataRef::Int(n) => n.to_string(),
        DataRef::Bool(v) => v.to_string(),
        DataRef::DateTime(v) => xlsx_datetime_label(v, temporal_kind),
        DataRef::DateTimeIso(v) => v.clone(),
        DataRef::DurationIso(v) => v.clone(),
        DataRef::Error(v) => v.to_string(),
    }
}

pub fn xlsx_sheet_names(path: &str) -> Result<Vec<String>, String> {
    if is_legacy_xls_path(path) {
        let workbook = open_workbook_auto(path).map_err(|error| error.to_string())?;
        return Ok(workbook.sheet_names().to_vec());
    }
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let workbook_xml = read_xlsx_zip_text(&mut zip, "xl/workbook.xml")?;
    Ok(xlsx_workbook_sheet_refs(&workbook_xml).into_iter().map(|(name, _)| name).collect())
}

fn xml_local_name_eq(name: &[u8], expected: &[u8]) -> bool {
    name.rsplit(|byte| *byte == b':').next().is_some_and(|local| local.eq_ignore_ascii_case(expected))
}

fn xml_attr_value<R>(reader: &XmlReader<R>, element: &BytesStart<'_>, key: &[u8]) -> Option<String> {
    element.attributes().flatten().find_map(|attr| {
        if xml_local_name_eq(attr.key.as_ref(), key) {
            attr.decode_and_unescape_value(reader.decoder()).ok().map(|value| value.into_owned())
        } else {
            None
        }
    })
}

fn xlsx_builtin_temporal_kind(num_fmt_id: u16) -> Option<XlsxTemporalKind> {
    match num_fmt_id {
        14..=17 => Some(XlsxTemporalKind::Date),
        18..=21 | 45 | 47 => Some(XlsxTemporalKind::Time),
        22 => Some(XlsxTemporalKind::DateTime),
        46 => Some(XlsxTemporalKind::Duration),
        // Chinese, Japanese and Korean Excel also reserve 27-36 and 50-58 (ECMA-376 Part 1, 18.8.30)
        // and save them without a format code. 34, 35, 52, 53, 55 and 56 are left out because they
        // are a date in some of these languages and a time in others.
        27..=31 | 36 | 50 | 51 | 54 | 57 | 58 => Some(XlsxTemporalKind::Date),
        32 | 33 => Some(XlsxTemporalKind::Time),
        _ => None,
    }
}

fn xlsx_temporal_kind_from_format_code(format_code: &str) -> Option<XlsxTemporalKind> {
    let mut normalized = String::new();
    let mut chars = format_code.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                for quoted in chars.by_ref() {
                    if quoted == '"' {
                        break;
                    }
                }
            }
            '\\' | '_' | '*' => {
                let _ = chars.next();
            }
            ';' => break,
            '[' => {
                let mut bracket = String::new();
                for bracket_ch in chars.by_ref() {
                    if bracket_ch == ']' {
                        break;
                    }
                    bracket.push(bracket_ch);
                }
                let bracket = bracket.trim().to_ascii_lowercase();
                if matches!(bracket.as_str(), "h" | "hh" | "m" | "mm" | "s" | "ss") {
                    return Some(XlsxTemporalKind::Duration);
                }
            }
            _ => normalized.push(ch.to_ascii_lowercase()),
        }
    }

    let has_time = normalized.contains('h')
        || normalized.contains('s')
        || normalized.contains("am/pm")
        || normalized.contains("a/p");
    let has_month = normalized.contains('m');
    let has_date = normalized.contains('y') || normalized.contains('d') || (has_month && !has_time);
    match (has_date, has_time) {
        (true, true) => Some(XlsxTemporalKind::DateTime),
        (true, false) => Some(XlsxTemporalKind::Date),
        (false, true) => Some(XlsxTemporalKind::Time),
        (false, false) => None,
    }
}

fn xlsx_temporal_kind_from_section(section: &ssfmt::Section) -> Option<XlsxTemporalKind> {
    use ssfmt::ast::{DatePart, FormatPart};

    let mut has_date = false;
    let mut has_time = false;
    for part in &section.parts {
        match part {
            FormatPart::Elapsed(_) => return Some(XlsxTemporalKind::Duration),
            FormatPart::DatePart(
                DatePart::Hour
                | DatePart::Hour2
                | DatePart::Minute
                | DatePart::Minute2
                | DatePart::Second
                | DatePart::Second2
                | DatePart::SubSecond(_),
            )
            | FormatPart::AmPm(_) => has_time = true,
            FormatPart::DatePart(_) => has_date = true,
            _ => {}
        }
    }
    match (has_date, has_time) {
        (true, true) => Some(XlsxTemporalKind::DateTime),
        (true, false) => Some(XlsxTemporalKind::Date),
        (false, true) => Some(XlsxTemporalKind::Time),
        (false, false) => None,
    }
}

fn xlsx_temporal_sections(format_code: &str) -> Option<Arc<[XlsxTemporalSection]>> {
    // Single unconditioned formats already have a value-independent classification.
    if !format_code.contains([';', '<', '>', '=']) {
        return None;
    }

    let format = ssfmt::NumberFormat::parse(format_code).ok()?;
    let sections = format.sections();
    let mut numeric_count = sections.len().min(3);
    if sections.len() == numeric_count && numeric_count > 1 && sections[numeric_count - 1].has_text_placeholder() {
        numeric_count -= 1;
    }
    let numeric = &sections[..numeric_count];
    if numeric.len() < 2 && numeric.first().is_none_or(|section| section.condition.is_none()) {
        return None;
    }

    let classified = numeric
        .iter()
        .map(|section| XlsxTemporalSection {
            condition: section.condition,
            kind: xlsx_temporal_kind_from_section(section),
        })
        .collect::<Vec<_>>();
    classified.iter().any(|section| section.kind.is_some()).then(|| Arc::from(classified))
}

fn parse_xlsx_styles(styles_xml: &str) -> Vec<XlsxCellStyle> {
    let mut reader = XmlReader::from_str(styles_xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut custom_formats = HashMap::<u16, String>::new();
    let mut styles = Vec::new();
    let mut in_cell_xfs = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"numFmt") =>
            {
                let id = xml_attr_value(&reader, &element, b"numFmtId").and_then(|value| value.parse::<u16>().ok());
                let format_code = xml_attr_value(&reader, &element, b"formatCode").filter(|code| !code.is_empty());
                if let (Some(id), Some(format_code)) = (id, format_code) {
                    custom_formats.insert(id, format_code);
                }
            }
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"cellXfs") => {
                in_cell_xfs = true;
            }
            Ok(Event::End(element)) if xml_local_name_eq(element.name().as_ref(), b"cellXfs") => {
                in_cell_xfs = false;
            }
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if in_cell_xfs && xml_local_name_eq(element.name().as_ref(), b"xf") =>
            {
                let num_fmt_id =
                    xml_attr_value(&reader, &element, b"numFmtId").and_then(|value| value.parse::<u16>().ok());
                let custom_format_code = num_fmt_id.and_then(|id| custom_formats.get(&id).map(String::as_str));
                let temporal_kind = match custom_format_code {
                    Some(code) => xlsx_temporal_kind_from_format_code(code),
                    None => num_fmt_id.and_then(xlsx_builtin_temporal_kind),
                };
                let temporal_sections = custom_format_code.and_then(xlsx_temporal_sections);
                let number_format = if temporal_kind.is_none() || temporal_sections.is_some() {
                    custom_format_code
                        .or_else(|| num_fmt_id.and_then(|id| ssfmt::format_code_from_id(id as u32)))
                        .map(Arc::<str>::from)
                } else {
                    None
                };
                styles.push(XlsxCellStyle { temporal_kind, temporal_sections, number_format });
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    styles
}

fn xlsx_workbook_sheet_refs(workbook_xml: &str) -> Vec<(String, Option<String>)> {
    let mut reader = XmlReader::from_str(workbook_xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut sheets = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"sheet") =>
            {
                if let Some(name) = xml_attr_value(&reader, &element, b"name") {
                    sheets.push((name, xml_attr_value(&reader, &element, b"id")));
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    sheets
}

fn xlsx_workbook_relationship_targets(rels_xml: &str) -> HashMap<String, String> {
    let mut reader = XmlReader::from_str(rels_xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut targets = HashMap::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"Relationship") =>
            {
                if let (Some(id), Some(target)) =
                    (xml_attr_value(&reader, &element, b"Id"), xml_attr_value(&reader, &element, b"Target"))
                {
                    targets.insert(id, target);
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    targets
}

fn xlsx_relationship_target_path(base_dir: &str, target: &str) -> String {
    if target.starts_with('/') {
        return target.trim_start_matches('/').to_string();
    }

    let mut parts = base_dir.split('/').filter(|part| !part.is_empty()).collect::<Vec<_>>();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

fn xlsx_sheet_path_for_name(workbook_xml: &str, rels_xml: &str, sheet_name: &str) -> Option<String> {
    let sheets = xlsx_workbook_sheet_refs(workbook_xml);
    let (index, (_, rel_id)) = sheets.iter().enumerate().find(|(_, (name, _))| name == sheet_name)?;
    let rel_targets = xlsx_workbook_relationship_targets(rels_xml);
    rel_id
        .as_ref()
        .and_then(|id| rel_targets.get(id))
        .map(|target| xlsx_relationship_target_path("xl", target))
        .or_else(|| Some(format!("xl/worksheets/sheet{}.xml", index + 1)))
}

fn xlsx_workbook_uses_1904_date_system(workbook_xml: &str) -> bool {
    let mut reader = XmlReader::from_str(workbook_xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"workbookPr") =>
            {
                return xml_attr_value(&reader, &element, b"date1904")
                    .is_some_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true"));
            }
            Ok(Event::Eof) | Err(_) => return false,
            _ => {}
        }
        buf.clear();
    }
}

fn xlsx_cell_ref_position(reference: &str) -> Option<(usize, usize)> {
    let mut column = 0usize;
    let mut row = 0usize;
    let mut saw_column = false;
    let mut saw_row = false;
    for ch in reference.chars() {
        if ch == '$' {
            continue;
        }
        if ch.is_ascii_alphabetic() && !saw_row {
            saw_column = true;
            column = column * 26 + (ch.to_ascii_uppercase() as u8 - b'A' + 1) as usize;
        } else if ch.is_ascii_digit() {
            saw_row = true;
            row = row * 10 + ch.to_digit(10)? as usize;
        } else {
            return None;
        }
    }
    (saw_column && saw_row).then_some((row, column))
}

fn xlsx_row_number<R>(reader: &XmlReader<R>, row: &BytesStart<'_>, previous: usize) -> usize {
    xml_attr_value(reader, row, b"r")
        .and_then(|value| value.parse().ok())
        .filter(|row| *row > 0)
        .unwrap_or_else(|| previous.saturating_add(1))
}

fn xlsx_cell_position<R>(
    reader: &XmlReader<R>,
    cell: &BytesStart<'_>,
    row: usize,
    previous_column: usize,
) -> (usize, usize) {
    xml_attr_value(reader, cell, b"r")
        .as_deref()
        .and_then(xlsx_cell_ref_position)
        .unwrap_or_else(|| (row.max(1), previous_column.saturating_add(1)))
}

fn parse_xlsx_sheet_cell_styles<R: BufRead>(
    source: R,
    styles: &[XlsxCellStyle],
    text_columns: &HashSet<usize>,
) -> Result<HashMap<(usize, usize), XlsxCellStyle>, String> {
    let mut reader = XmlReader::from_reader(source);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut cell_styles = HashMap::new();
    let (mut row, mut column) = (0, 0);
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"row") =>
            {
                row = xlsx_row_number(&reader, &element, row);
                column = 0;
            }
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"c") =>
            {
                let position = xlsx_cell_position(&reader, &element, row, column);
                (row, column) = position;
                let Some(style_id) =
                    xml_attr_value(&reader, &element, b"s").and_then(|value| value.parse::<usize>().ok())
                else {
                    buf.clear();
                    continue;
                };
                let Some(style) = styles.get(style_id) else {
                    buf.clear();
                    continue;
                };
                if style.temporal_kind.is_some()
                    || style.temporal_sections.is_some()
                    || text_columns.contains(&position.1)
                {
                    cell_styles.insert(position, style.clone());
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(error.to_string()),
            _ => {}
        }
        buf.clear();
    }
    Ok(cell_styles)
}

fn read_xlsx_zip_text(zip: &mut zip::ZipArchive<File>, path: &str) -> Result<String, String> {
    let mut file = zip.by_name(path).map_err(|err| err.to_string())?;
    let mut content = String::new();
    file.read_to_string(&mut content).map_err(|err| err.to_string())?;
    Ok(content)
}

#[derive(Debug, Default)]
struct XlsxPreviewRawCell {
    cell_type: Option<String>,
    style_id: Option<usize>,
    value: String,
    inline_value: String,
    has_value: bool,
    has_inline_value: bool,
}

impl XlsxPreviewRawCell {
    /// Whether the worksheet recorded a value for this cell.
    ///
    /// Excel and LibreOffice write style-only cells (`<c r="A3" s="4"/>`, no
    /// `<v>`/`<is>` child) for rows a user inserted and left blank. Such a row
    /// carries no data and must not be imported as an all-NULL row (#8604),
    /// while any cell with a value element keeps the row - including explicit
    /// empty strings (`<is><t></t></is>`), matching the `.xls` parser and dbx's
    /// own empty-string options.
    fn has_content(&self) -> bool {
        self.has_inline_value || self.has_value
    }
}

fn xlsx_dimension_bounds(reference: &str) -> Option<((usize, usize), (usize, usize))> {
    let mut parts = reference.split(':');
    let start = xlsx_cell_ref_position(parts.next()?)?;
    let end = parts.next().and_then(xlsx_cell_ref_position).unwrap_or(start);
    Some((start, end))
}

fn read_xlsx_shared_strings(
    zip: &mut zip::ZipArchive<File>,
    needed: &HashSet<usize>,
) -> Result<HashMap<usize, String>, String> {
    if needed.is_empty() {
        return Ok(HashMap::new());
    }
    let file = zip.by_name("xl/sharedStrings.xml").map_err(|error| error.to_string())?;
    let mut reader = XmlReader::from_reader(BufReader::new(file));
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut skip_buffer = Vec::new();
    let mut index = 0usize;
    let mut strings = HashMap::new();
    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"si") => {
                if needed.contains(&index) {
                    strings.insert(
                        index,
                        read_xlsx_rich_text(&mut reader, b"si", &mut buf, || false)?.unwrap_or_default(),
                    );
                } else {
                    skip_buffer.clear();
                    reader.read_to_end_into(element.name(), &mut skip_buffer).map_err(|error| error.to_string())?;
                }
            }
            Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"si") => {
                if needed.contains(&index) {
                    strings.insert(index, String::new());
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(error.to_string()),
            _ => continue,
        }
        if strings.len() == needed.len() {
            break;
        }
        index += 1;
    }
    Ok(strings)
}

struct XlsxDiskSharedStrings {
    file: File,
    index: File,
    count: usize,
    cache: HashMap<usize, String>,
    cache_bytes: usize,
}

enum XlsxSharedStrings {
    Memory(Vec<String>),
    Disk(XlsxDiskSharedStrings),
}

impl XlsxSharedStrings {
    fn push(&mut self, value: &str) -> Result<(), String> {
        match self {
            Self::Memory(strings) => strings.push(value.to_string()),
            Self::Disk(store) => {
                let offset = store.file.stream_position().map_err(|error| error.to_string())?;
                let len = u32::try_from(value.len()).map_err(|_| "Excel shared string is too large".to_string())?;
                store.file.write_all(value.as_bytes()).map_err(|error| error.to_string())?;
                store.index.write_all(&offset.to_le_bytes()).map_err(|error| error.to_string())?;
                store.index.write_all(&len.to_le_bytes()).map_err(|error| error.to_string())?;
                store.count = store.count.saturating_add(1);
            }
        }
        Ok(())
    }

    fn get(&mut self, index: usize) -> Result<Option<String>, String> {
        match self {
            Self::Memory(strings) => Ok(strings.get(index).cloned()),
            Self::Disk(store) => {
                if let Some(value) = store.cache.get(&index) {
                    return Ok(Some(value.clone()));
                }
                if index >= store.count {
                    return Ok(None);
                }
                let index_offset = (index as u64).saturating_mul(12);
                store.index.seek(SeekFrom::Start(index_offset)).map_err(|error| error.to_string())?;
                let mut offset_bytes = [0u8; 8];
                let mut len_bytes = [0u8; 4];
                store.index.read_exact(&mut offset_bytes).map_err(|error| error.to_string())?;
                store.index.read_exact(&mut len_bytes).map_err(|error| error.to_string())?;
                let offset = u64::from_le_bytes(offset_bytes);
                let len = u32::from_le_bytes(len_bytes);
                store.file.seek(SeekFrom::Start(offset)).map_err(|error| error.to_string())?;
                let mut bytes = vec![0; len as usize];
                store.file.read_exact(&mut bytes).map_err(|error| error.to_string())?;
                let value = String::from_utf8(bytes).map_err(|error| error.to_string())?;
                // This cache is opportunistic; clearing it wholesale keeps lookup simple while
                // enforcing both the entry-count and byte-size bounds.
                if store.cache.len() >= XLSX_SHARED_STRING_CACHE_ENTRIES
                    || store.cache_bytes.saturating_add(value.len()) > XLSX_SHARED_STRING_CACHE_BYTES
                {
                    store.cache.clear();
                    store.cache_bytes = 0;
                }
                if value.len() <= XLSX_SHARED_STRING_CACHE_BYTES {
                    store.cache_bytes = store.cache_bytes.saturating_add(value.len());
                    store.cache.insert(index, value.clone());
                }
                Ok(Some(value))
            }
        }
    }

    #[cfg(test)]
    fn disk_files(&self) -> Option<(&File, &File)> {
        match self {
            Self::Memory(_) => None,
            Self::Disk(store) => Some((&store.file, &store.index)),
        }
    }
}

fn create_xlsx_spill_file() -> std::io::Result<File> {
    let file = tempfile::tempfile()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

#[cfg(test)]
fn open_xlsx_shared_strings(zip: &mut zip::ZipArchive<File>, memory_limit: u64) -> Result<XlsxSharedStrings, String> {
    open_xlsx_shared_strings_with_control(zip, memory_limit, &|| false, &mut |_| Ok(()))
}

struct XlsxCancellableReader<'a, R> {
    inner: R,
    is_cancelled: &'a dyn Fn() -> bool,
    on_progress: &'a mut dyn FnMut(u64) -> std::io::Result<()>,
    bytes_read: u64,
}

impl<R: IoRead> IoRead for XlsxCancellableReader<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if (self.is_cancelled)() {
            return Err(std::io::Error::other("Import cancelled"));
        }
        let read_len = buffer.len().min(XLSX_CANCELLABLE_READ_CHUNK_BYTES);
        let bytes_read = self.inner.read(&mut buffer[..read_len])?;
        self.bytes_read = self.bytes_read.saturating_add(bytes_read as u64);
        (self.on_progress)(self.bytes_read)?;
        Ok(bytes_read)
    }
}

fn open_xlsx_shared_strings_with_control(
    zip: &mut zip::ZipArchive<File>,
    memory_limit: u64,
    is_cancelled: &dyn Fn() -> bool,
    on_progress: &mut dyn FnMut(u64) -> std::io::Result<()>,
) -> Result<XlsxSharedStrings, String> {
    let uncompressed_size = match zip.by_name("xl/sharedStrings.xml") {
        Ok(file) => file.size(),
        Err(zip::result::ZipError::FileNotFound) => return Ok(XlsxSharedStrings::Memory(Vec::new())),
        Err(error) => return Err(error.to_string()),
    };
    if uncompressed_size > MAX_XLSX_SHARED_STRINGS_BYTES {
        return Err(format!(
            "Excel shared strings are too large: {uncompressed_size} bytes (max {MAX_XLSX_SHARED_STRINGS_BYTES} bytes)"
        ));
    }
    // A fixed-width offset/length index lets cell parsing seek individual strings without
    // retaining the entire sharedStrings.xml payload in RAM.
    let mut strings = if uncompressed_size <= memory_limit {
        XlsxSharedStrings::Memory(Vec::new())
    } else {
        // Anonymous temporary files are owner-only on Unix and are removed by the OS when
        // their last handles close, including after abnormal process termination.
        let file = create_xlsx_spill_file().map_err(|error| error.to_string())?;
        let index = create_xlsx_spill_file().map_err(|error| error.to_string())?;
        XlsxSharedStrings::Disk(XlsxDiskSharedStrings { file, index, count: 0, cache: HashMap::new(), cache_bytes: 0 })
    };

    let file = zip.by_name("xl/sharedStrings.xml").map_err(|error| error.to_string())?;
    let controlled = XlsxCancellableReader { inner: file, is_cancelled, on_progress, bytes_read: 0 };
    let mut reader = XmlReader::from_reader(BufReader::new(controlled));
    reader.config_mut().trim_text(false);
    let mut buffer = Vec::new();
    loop {
        if is_cancelled() {
            return Err("Import cancelled".to_string());
        }
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"si") => {
                strings
                    .push(&read_xlsx_rich_text(&mut reader, b"si", &mut buffer, is_cancelled)?.unwrap_or_default())?;
            }
            Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"si") => strings.push("")?,
            Ok(Event::Eof) => break,
            Err(error) => {
                return Err(if is_cancelled() { "Import cancelled".to_string() } else { error.to_string() });
            }
            _ => {}
        }
        buffer.clear();
    }
    if let XlsxSharedStrings::Disk(store) = &mut strings {
        store.file.flush().map_err(|error| error.to_string())?;
        store.index.flush().map_err(|error| error.to_string())?;
    }
    Ok(strings)
}

fn xlsx_styled_number_value(
    number: f64,
    style: Option<&XlsxCellStyle>,
    date_1904: bool,
    format_as_text: bool,
) -> serde_json::Value {
    if let Some(kind) = style.and_then(|style| style.temporal_kind_for(number)) {
        let date_type = if kind == XlsxTemporalKind::Duration {
            calamine::ExcelDateTimeType::TimeDelta
        } else {
            calamine::ExcelDateTimeType::DateTime
        };
        let value = ExcelDateTime::new(number, date_type, date_1904);
        return serde_json::Value::String(xlsx_datetime_label(&value, Some(kind)));
    }
    if format_as_text {
        return serde_json::Value::String(xlsx_numeric_display_text(number, style));
    }
    xlsx_number_value(number)
}

fn xlsx_preview_cell_value(
    cell: &XlsxPreviewRawCell,
    shared_strings: &HashMap<usize, String>,
    styles: &[XlsxCellStyle],
    date_1904: bool,
    empty_string_as_null: bool,
) -> serde_json::Value {
    let cell_type = cell.cell_type.as_deref().unwrap_or_default();
    match cell_type {
        "s" => cell
            .value
            .parse::<usize>()
            .ok()
            .and_then(|index| shared_strings.get(&index))
            .map_or(serde_json::Value::Null, |value| xlsx_string_value(value.as_str().into(), empty_string_as_null)),
        "inlineStr" if cell.has_inline_value => {
            xlsx_string_value(cell.inline_value.as_str().into(), empty_string_as_null)
        }
        "inlineStr" => serde_json::Value::Null,
        "str" if cell.has_value => xlsx_string_value(decode_xlsx_text(&cell.value), empty_string_as_null),
        "str" => serde_json::Value::Null,
        "d" | "e" => csv_value(&cell.value),
        "b" => serde_json::Value::Bool(matches!(cell.value.trim(), "1" | "true" | "TRUE")),
        _ => {
            let Some(number) = cell.value.trim().parse::<f64>().ok() else {
                return if cell.value.is_empty() { serde_json::Value::Null } else { csv_value(&cell.value) };
            };
            let style = cell.style_id.and_then(|index| styles.get(index));
            xlsx_styled_number_value(number, style, date_1904, false)
        }
    }
}

fn xlsx_preview_cell_label(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => String::new(),
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        value => value.to_string(),
    }
}

fn parse_xlsx_preview_file_with_options(
    path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<(ParsedImportFile, Vec<String>), String> {
    // Read worksheet XML directly so preview can stop after the requested rows instead of
    // materializing the workbook's complete cell range.
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let workbook_xml = read_xlsx_zip_text(&mut zip, "xl/workbook.xml")?;
    let rels_xml = read_xlsx_zip_text(&mut zip, "xl/_rels/workbook.xml.rels").unwrap_or_default();
    let sheet_refs = xlsx_workbook_sheet_refs(&workbook_xml);
    let sheets = sheet_refs.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>();
    let sheet_name = if let Some(name) = options.sheet_name.as_ref().filter(|name| !name.trim().is_empty()) {
        if !sheets.iter().any(|sheet| sheet == name) {
            return Err(format!("Workbook sheet not found: {name}"));
        }
        name.clone()
    } else if let Some(index) = options.sheet_index {
        sheets.get(index).cloned().ok_or_else(|| format!("Workbook sheet index out of range: {index}"))?
    } else {
        sheets.first().cloned().ok_or_else(|| "Workbook has no sheets".to_string())?
    };
    let sheet_path = xlsx_sheet_path_for_name(&workbook_xml, &rels_xml, &sheet_name)
        .ok_or_else(|| format!("Workbook sheet not found: {sheet_name}"))?;
    let styles_xml = read_xlsx_zip_text(&mut zip, "xl/styles.xml").unwrap_or_default();
    let styles = parse_xlsx_styles(&styles_xml);
    let date_1904 = xlsx_workbook_uses_1904_date_system(&workbook_xml);
    let empty_string_as_null = options.empty_string_as_null.unwrap_or(true);
    let row_range = effective_import_row_range(options)?;
    let min_import_row = row_range.title_row.unwrap_or(row_range.data_start_row);
    let preview_limit = preview_limit.max(1);
    let preview_end_from = |first_row: usize| {
        let preview_last_row = first_row.saturating_add(preview_limit.saturating_sub(1));
        row_range.last_data_row.map_or(preview_last_row, |last| last.min(preview_last_row))
    };
    // The preview window is anchored at the first data row that actually carries content.
    // Until one is found we keep scanning (up to the selected row range) instead of stopping
    // at the provisional window, so a sheet whose only data sits beyond preview_limit is not
    // misjudged as empty (see review on PR #12738).
    let mut first_content_row: Option<usize> = None;
    let mut requested_last_row = preview_end_from(row_range.data_start_row);

    let mut dimension = None;
    let mut raw_cells = HashMap::<(usize, usize), XlsxPreviewRawCell>::new();
    let mut observed_min_row = usize::MAX;
    let mut observed_min_column = usize::MAX;
    let mut observed_max_column = 0usize;
    let mut observed_max_row = 0usize;
    {
        let sheet = zip.by_name(&sheet_path).map_err(|error| error.to_string())?;
        let mut reader = XmlReader::from_reader(BufReader::new(sheet));
        reader.config_mut().trim_text(false);
        let mut buf = Vec::new();
        let mut current_position = None;
        let mut current_cell = XlsxPreviewRawCell::default();
        let mut current_row = 0usize;
        let mut current_column = 0usize;
        let mut in_value = false;
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(element)) | Ok(Event::Empty(element))
                    if xml_local_name_eq(element.name().as_ref(), b"dimension") =>
                {
                    dimension = xml_attr_value(&reader, &element, b"ref").as_deref().and_then(xlsx_dimension_bounds);
                }
                Ok(Event::Start(element)) | Ok(Event::Empty(element))
                    if xml_local_name_eq(element.name().as_ref(), b"row") =>
                {
                    current_row = xlsx_row_number(&reader, &element, current_row);
                    current_column = 0;
                    if row_range.last_data_row.is_some_and(|last| current_row > last)
                        || (first_content_row.is_some()
                            && current_row > requested_last_row.max(row_range.title_row.unwrap_or_default()))
                    {
                        break;
                    }
                    if current_row >= min_import_row {
                        observed_max_row = observed_max_row.max(current_row);
                    }
                }
                Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                    let position = xlsx_cell_position(&reader, &element, current_row, current_column);
                    current_row = position.0;
                    current_column = position.1;
                    if current_row >= min_import_row {
                        observed_min_row = observed_min_row.min(position.0);
                        observed_min_column = observed_min_column.min(position.1);
                        observed_max_row = observed_max_row.max(position.0);
                        observed_max_column = observed_max_column.max(position.1);
                    }
                }
                Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                    let position = xlsx_cell_position(&reader, &element, current_row, current_column);
                    current_row = position.0;
                    current_column = position.1;
                    current_position = Some(position);
                    current_cell = XlsxPreviewRawCell {
                        cell_type: xml_attr_value(&reader, &element, b"t"),
                        style_id: xml_attr_value(&reader, &element, b"s").and_then(|value| value.parse::<usize>().ok()),
                        ..XlsxPreviewRawCell::default()
                    };
                }
                Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => {
                    current_cell.has_value = true;
                    in_value = true;
                }
                Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => {
                    current_cell.has_value = true;
                }
                Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"is") => {
                    if let Some(text) = read_xlsx_rich_text(&mut reader, b"is", &mut buf, || false)? {
                        current_cell.has_inline_value = true;
                        current_cell.inline_value = text;
                    }
                }
                Ok(Event::Text(text)) if in_value => {
                    current_cell.value.push_str(&text.unescape().map_err(|error| error.to_string())?);
                }
                Ok(Event::End(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => {
                    in_value = false;
                }
                Ok(Event::End(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                    if let Some((row, column)) = current_position.take() {
                        if row >= min_import_row {
                            observed_min_row = observed_min_row.min(row);
                            observed_min_column = observed_min_column.min(column);
                            observed_max_column = observed_max_column.max(column);
                            observed_max_row = observed_max_row.max(row);
                            if first_content_row.is_none()
                                && row >= row_range.data_start_row
                                && current_cell.has_content()
                            {
                                first_content_row = Some(row);
                                requested_last_row = preview_end_from(row);
                            }
                            if row == row_range.title_row.unwrap_or_default()
                                || (row >= row_range.data_start_row && row <= requested_last_row)
                            {
                                raw_cells.insert((row, column), std::mem::take(&mut current_cell));
                            }
                        }
                    }
                }
                Ok(Event::Eof) => break,
                Err(error) => return Err(error.to_string()),
                _ => {}
            }
            buf.clear();
        }
    }

    let needed_shared_strings = raw_cells
        .values()
        .filter(|cell| cell.cell_type.as_deref() == Some("s"))
        .filter_map(|cell| cell.value.parse::<usize>().ok())
        .collect::<HashSet<_>>();
    let shared_strings = read_xlsx_shared_strings(&mut zip, &needed_shared_strings)?;
    if observed_min_row == usize::MAX || observed_min_column == usize::MAX {
        return Ok((
            ParsedImportFile {
                columns: Vec::new(),
                rows: Vec::new(),
                total_rows: 0,
                sql_hex_literals: false,
                effective_encoding: None,
            },
            sheets,
        ));
    }
    let start_row = observed_min_row;
    let start_column = observed_min_column;
    let observed_end_column = observed_max_column.max(start_column);
    let observed_column_count = observed_end_column.saturating_sub(start_column).saturating_add(1);
    // Count only the anchored preview window: when the first content row sits far below
    // data_start_row, the row span up to requested_last_row is mostly skipped blank rows
    // that are never stored in raw_cells, so counting it would falsely trip the cell limit.
    let preview_row_count = requested_last_row
        .saturating_sub(first_content_row.unwrap_or(row_range.data_start_row).max(start_row))
        .saturating_add(1)
        .saturating_add(usize::from(row_range.title_row.is_some()));
    if observed_column_count.saturating_mul(preview_row_count) > MAX_FAST_PREVIEW_CELLS {
        return Err(format!(
            "Excel preview grid is too large: {} columns across {} preview rows exceed the {} cell limit",
            observed_column_count, preview_row_count, MAX_FAST_PREVIEW_CELLS
        ));
    }
    let dimension_end_column = dimension
        .filter(|((dimension_start_row, dimension_start_column), (dimension_end_row, _))| {
            *dimension_start_row <= start_row
                && start_row <= *dimension_end_row
                && *dimension_start_column == start_column
        })
        .map(|(_, (_, end_column))| end_column)
        .filter(|end_column| {
            end_column.saturating_sub(start_column).saturating_add(1).saturating_mul(preview_row_count)
                <= MAX_FAST_PREVIEW_CELLS
        });
    let end_column = dimension_end_column.unwrap_or(observed_end_column).max(observed_end_column);
    let column_count = end_column.saturating_sub(start_column).saturating_add(1);
    let mut columns = if let Some(title_row) = row_range.title_row {
        unique_import_headers((0..column_count).map(|index| {
            let column = start_column + index;
            let value = raw_cells
                .get(&(title_row, column))
                .map(|cell| xlsx_preview_cell_value(cell, &shared_strings, &styles, date_1904, empty_string_as_null))
                .unwrap_or(serde_json::Value::Null);
            normalize_header(&xlsx_preview_cell_label(&value), index)
        }))
    } else {
        Vec::new()
    };
    if columns.is_empty() {
        columns = (0..column_count).map(|index| format!("column_{}", index + 1)).collect();
    }
    if columns.is_empty() {
        return Err("Import file has no columns in the selected row range".to_string());
    }

    options.validate_excel_value_maps(&columns)?;
    let first_preview_row = row_range.data_start_row.max(start_row);
    let last_preview_row = requested_last_row.min(observed_max_row);
    if last_preview_row < first_preview_row {
        return Ok((
            ParsedImportFile {
                columns,
                rows: Vec::new(),
                total_rows: 0,
                sql_hex_literals: false,
                effective_encoding: None,
            },
            sheets,
        ));
    }
    // Rows made of style-only cells (blank rows inserted by a spreadsheet app) carry no
    // data and are skipped here as well so the preview matches what the import writes (#8604).
    let rows_with_content =
        raw_cells.iter().filter(|(_, cell)| cell.has_content()).map(|((row, _), _)| *row).collect::<HashSet<_>>();
    let rows = (first_preview_row..=last_preview_row)
        .filter(|absolute_row| rows_with_content.contains(absolute_row))
        .map(|absolute_row| {
            (0..columns.len())
                .map(|index| {
                    raw_cells
                        .get(&(absolute_row, start_column + index))
                        .map(|cell| {
                            map_excel_text(
                                options.excel_value_maps.get(&columns[index]),
                                xlsx_preview_cell_value(
                                    cell,
                                    &shared_strings,
                                    &styles,
                                    date_1904,
                                    empty_string_as_null,
                                ),
                            )
                        })
                        .unwrap_or(serde_json::Value::Null)
                })
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    Ok((
        ParsedImportFile { columns, total_rows: rows.len(), rows, sql_hex_literals: false, effective_encoding: None },
        sheets,
    ))
}

#[derive(Default)]
struct XlsxSheetCellStyles {
    cells: HashMap<(usize, usize), XlsxCellStyle>,
    date_1904: bool,
}

fn xlsx_cell_styles(
    path: &str,
    sheet_name: &str,
    text_columns: &HashSet<usize>,
) -> Result<XlsxSheetCellStyles, String> {
    let file = File::open(path).map_err(|err| err.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|err| err.to_string())?;
    let styles_xml = read_xlsx_zip_text(&mut zip, "xl/styles.xml").unwrap_or_default();
    let styles = parse_xlsx_styles(&styles_xml);
    if styles.is_empty() {
        return Ok(XlsxSheetCellStyles::default());
    }

    let workbook_xml = read_xlsx_zip_text(&mut zip, "xl/workbook.xml")?;
    let rels_xml = read_xlsx_zip_text(&mut zip, "xl/_rels/workbook.xml.rels").unwrap_or_default();
    let Some(sheet_path) = xlsx_sheet_path_for_name(&workbook_xml, &rels_xml, sheet_name) else {
        return Ok(XlsxSheetCellStyles::default());
    };
    let sheet = zip.by_name(&sheet_path).map_err(|error| error.to_string())?;
    let cells = parse_xlsx_sheet_cell_styles(BufReader::new(sheet), &styles, text_columns)?;
    Ok(XlsxSheetCellStyles { cells, date_1904: xlsx_workbook_uses_1904_date_system(&workbook_xml) })
}

fn is_legacy_xls_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("xls"))
}

/// `.xlsx`/`.xlsm` 由增量解析器处理：预览只读取需要的工作表行，导入按有界批次流式产出，
/// 内存占用不随工作簿体积增长。calamine 的旧版 `.xls` 读取器会一次读入整个工作簿，
/// 因此只有这两个扩展名可以跳过非流式体积上限。
fn excel_path_streams_incrementally(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("xlsx") || extension.eq_ignore_ascii_case("xlsm"))
}

fn xlsx_style_selection_columns<T, Label>(range: &Range<T>, row_range: ImportRowRange, cell_label: Label) -> Vec<String>
where
    T: CellType,
    Label: Fn(&T, Option<XlsxTemporalKind>) -> String,
{
    let range_start_row = range.start().map_or(0, |(row, _)| row as usize);
    for (index, source_row) in range.rows().enumerate() {
        let row_number = range_start_row + index + 1;
        if row_range.title_row == Some(row_number) {
            return unique_import_headers(
                source_row.iter().enumerate().map(|(index, cell)| normalize_header(&cell_label(cell, None), index)),
            );
        }
        let row_is_within_range = match row_range.last_data_row {
            Some(last) => row_number <= last,
            None => true,
        };
        if row_number >= row_range.data_start_row && row_is_within_range {
            return (0..source_row.len()).map(|index| format!("column_{}", index + 1)).collect();
        }
    }
    Vec::new()
}

pub fn parse_xlsx_file_with_options(
    path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    parse_xlsx_file_with_options_and_text_columns(path, options, preview_limit, &HashSet::new())
}

/// Calamine flattens rich text. Recover run boundaries from XML only for strings that
/// look like escapes and will actually be returned to the caller.
fn resolve_xlsx_range_escapes(
    path: &str,
    sheet_name: &str,
    range: &mut Range<DataRef<'_>>,
    row_range: ImportRowRange,
    preview_limit: usize,
) -> Result<(), String> {
    let (row_offset, column_offset) = range.start().unwrap_or_default();
    let mut pending = HashSet::new();
    let mut data_rows = 0;
    for (row_index, row) in range.rows().enumerate() {
        let row_number = row_offset as usize + row_index + 1;
        if row_range.last_data_row.is_some_and(|last| row_number > last) {
            break;
        }
        if row_range.title_row != Some(row_number) {
            if row_number < row_range.data_start_row {
                continue;
            }
            if data_rows >= preview_limit {
                break;
            }
            data_rows += usize::from(!row.iter().all(xlsx_cell_ref_is_empty));
        }
        for (column_index, cell) in row.iter().enumerate() {
            let text = match cell {
                DataRef::SharedString(text) => *text,
                DataRef::String(text) => text.as_str(),
                _ => continue,
            };
            if text.match_indices("_x").any(|(index, _)| xlsx_escape_code_unit(&text[index..]).is_some()) {
                pending.insert((row_number, column_offset as usize + column_index + 1));
            }
        }
    }
    if pending.is_empty() {
        return Ok(());
    }
    let mut zip = zip::ZipArchive::new(File::open(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let workbook = read_xlsx_zip_text(&mut zip, "xl/workbook.xml")?;
    let rels = read_xlsx_zip_text(&mut zip, "xl/_rels/workbook.xml.rels").unwrap_or_default();
    let sheet_path = xlsx_sheet_path_for_name(&workbook, &rels, sheet_name)
        .ok_or_else(|| format!("Workbook sheet not found: {sheet_name}"))?;
    let sheet = zip.by_name(&sheet_path).map_err(|e| e.to_string())?;
    let mut reader = XmlReader::from_reader(BufReader::new(sheet));
    let mut buffer = Vec::new();
    let mut position = (0usize, 0usize);
    let mut wanted = false;
    let mut in_value = false;
    let mut shared_positions = HashMap::<usize, Vec<(u32, u32)>>::new();
    while !pending.is_empty() || wanted {
        match reader.read_event_into(&mut buffer).map_err(|e| e.to_string())? {
            Event::Start(element) | Event::Empty(element) if xml_local_name_eq(element.name().as_ref(), b"row") => {
                position = (xlsx_row_number(&reader, &element, position.0), 0);
            }
            Event::Start(element) | Event::Empty(element) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                position = xlsx_cell_position(&reader, &element, position.0, position.1);
                wanted = pending.remove(&position);
            }
            Event::Start(element) if wanted && xml_local_name_eq(element.name().as_ref(), b"is") => {
                if let Some(text) = read_xlsx_rich_text(&mut reader, b"is", &mut buffer, || false)? {
                    range.set_value((position.0 as u32 - 1, position.1 as u32 - 1), DataRef::String(text));
                }
                wanted = false;
            }
            Event::Start(element) if wanted && xml_local_name_eq(element.name().as_ref(), b"v") => {
                let address = (position.0 as u32 - 1, position.1 as u32 - 1);
                if let Some(DataRef::String(text)) = range.get_value(address) {
                    let decoded = decode_xlsx_text(text).into_owned();
                    range.set_value(address, DataRef::String(decoded));
                    wanted = false;
                } else {
                    in_value = true;
                }
            }
            Event::End(element) if xml_local_name_eq(element.name().as_ref(), b"v") => in_value = false,
            Event::Text(text) if wanted && in_value => {
                if let Ok(index) = text.unescape().map_err(|e| e.to_string())?.trim().parse::<usize>() {
                    shared_positions.entry(index).or_default().push((position.0 as u32 - 1, position.1 as u32 - 1));
                    wanted = false;
                }
            }
            Event::End(element) if xml_local_name_eq(element.name().as_ref(), b"c") => wanted = false,
            Event::Eof => break,
            _ => {}
        }
        buffer.clear();
    }
    drop(reader);
    let shared = read_xlsx_shared_strings(&mut zip, &shared_positions.keys().copied().collect())?;
    for (index, positions) in shared_positions {
        let text = shared.get(&index).ok_or_else(|| format!("Invalid Excel shared string index {index}"))?;
        for address in positions {
            range.set_value(address, DataRef::String(text.clone()));
        }
    }
    Ok(())
}

fn parse_xlsx_file_with_options_and_text_columns(
    path: &str,
    options: &TableImportParseOptions,
    preview_limit: usize,
    text_source_columns: &HashSet<String>,
) -> Result<ParsedImportFile, String> {
    let mut workbook = open_workbook_auto(path).map_err(|e| e.to_string())?;
    let sheet_names = workbook.sheet_names().to_vec();
    let sheet_name = if let Some(name) = options.sheet_name.as_ref().filter(|name| !name.trim().is_empty()) {
        if !sheet_names.iter().any(|sheet| sheet == name) {
            return Err(format!("Workbook sheet not found: {name}"));
        }
        name.clone()
    } else if let Some(index) = options.sheet_index {
        sheet_names.get(index).cloned().ok_or_else(|| format!("Workbook sheet index out of range: {index}"))?
    } else {
        sheet_names.first().cloned().ok_or_else(|| "Workbook has no sheets".to_string())?
    };
    let legacy_xls = is_legacy_xls_path(path);
    if excel_path_streams_incrementally(path) {
        let mut range = workbook.worksheet_range_ref(&sheet_name).map_err(|e| e.to_string())?;
        let row_range = effective_import_row_range(options)?;
        resolve_xlsx_range_escapes(path, &sheet_name, &mut range, row_range, preview_limit)?;
        let style_selection_columns =
            xlsx_style_selection_columns(&range, row_range, xlsx_cell_ref_label_with_temporal_kind);
        let text_worksheet_columns = style_selection_columns
            .iter()
            .enumerate()
            .filter_map(|(index, column)| {
                text_source_columns
                    .contains(column)
                    .then_some(range.start().map_or(index + 1, |(_, start)| start as usize + index + 1))
            })
            .collect::<HashSet<_>>();
        let cell_styles = if legacy_xls {
            XlsxSheetCellStyles::default()
        } else {
            xlsx_cell_styles(path, &sheet_name, &text_worksheet_columns)?
        };
        return parse_xlsx_range(
            &range,
            options,
            preview_limit,
            &cell_styles,
            text_source_columns,
            legacy_xls,
            xlsx_cell_ref_label_with_temporal_kind,
            xlsx_cell_ref_value_with_temporal_kind,
            xlsx_cell_ref_text_value,
            xlsx_cell_ref_is_numeric,
            xlsx_cell_ref_is_empty,
        );
    }

    let range = workbook.worksheet_range(&sheet_name).map_err(|e| e.to_string())?;
    let row_range = effective_import_row_range(options)?;
    let style_selection_columns = xlsx_style_selection_columns(&range, row_range, xlsx_cell_label_with_temporal_kind);
    let text_worksheet_columns = style_selection_columns
        .iter()
        .enumerate()
        .filter_map(|(index, column)| {
            text_source_columns
                .contains(column)
                .then_some(range.start().map_or(index + 1, |(_, start)| start as usize + index + 1))
        })
        .collect::<HashSet<_>>();
    let cell_styles = if legacy_xls {
        XlsxSheetCellStyles::default()
    } else {
        xlsx_cell_styles(path, &sheet_name, &text_worksheet_columns)?
    };
    parse_xlsx_range(
        &range,
        options,
        preview_limit,
        &cell_styles,
        text_source_columns,
        legacy_xls,
        xlsx_cell_label_with_temporal_kind,
        xlsx_cell_value_with_temporal_kind,
        xlsx_cell_text_value,
        xlsx_cell_is_numeric,
        xlsx_cell_is_empty,
    )
}

#[derive(Debug)]
enum XlsxStreamMessage {
    Header(Vec<String>),
    Rows(Vec<Vec<serde_json::Value>>),
    Progress(u64),
    Done,
}

fn mapped_xlsx_number(
    number: f64,
    style: Option<&XlsxCellStyle>,
    date_1904: bool,
    format_as_text: bool,
    values: Option<&BTreeMap<String, String>>,
) -> serde_json::Value {
    // Dates are already strings in the preview. A number formatted only for
    // a text target is not a source string and must not match a text rule.
    let value = xlsx_styled_number_value(number, style, date_1904, format_as_text);
    if values.is_some() && (!format_as_text || style.and_then(|s| s.temporal_kind_for(number)).is_some()) {
        map_excel_text(values, value)
    } else {
        value
    }
}

fn xlsx_stream_cell_value(
    cell: &XlsxPreviewRawCell,
    shared_strings: &mut XlsxSharedStrings,
    styles: &[XlsxCellStyle],
    date_1904: bool,
    format_as_text: bool,
    values: Option<&BTreeMap<String, String>>,
    empty_string_as_null: bool,
) -> Result<serde_json::Value, String> {
    if format_as_text && cell.cell_type.as_deref().unwrap_or_default().is_empty() {
        if let Ok(number) = cell.value.trim().parse::<f64>() {
            let style = cell.style_id.and_then(|index| styles.get(index));
            return Ok(mapped_xlsx_number(number, style, date_1904, true, values));
        }
    }
    if cell.cell_type.as_deref() != Some("s") {
        return Ok(map_excel_text(
            values,
            xlsx_preview_cell_value(cell, &HashMap::new(), styles, date_1904, empty_string_as_null),
        ));
    }
    let Some(index) = cell.value.parse::<usize>().ok() else {
        return Ok(serde_json::Value::Null);
    };
    Ok(map_excel_text(
        values,
        shared_strings
            .get(index)?
            .map_or(serde_json::Value::Null, |value| xlsx_string_value(value.into(), empty_string_as_null)),
    ))
}

fn xlsx_cell_ref_text_value(cell: &DataRef<'_>, style: Option<&XlsxCellStyle>) -> Option<String> {
    if style.and_then(|style| style.temporal_kind).is_some() {
        return None;
    }
    match cell {
        DataRef::Float(value) if value.is_finite() => Some(xlsx_numeric_display_text(*value, style)),
        DataRef::Int(value) => Some(xlsx_numeric_display_text(*value as f64, style)),
        _ => None,
    }
}

fn xlsx_cell_ref_is_numeric(cell: &DataRef<'_>) -> bool {
    matches!(cell, DataRef::Float(_) | DataRef::Int(_))
}

fn xlsx_cell_is_numeric(cell: &Data) -> bool {
    matches!(cell, Data::Float(_) | Data::Int(_))
}

struct XlsxStreamRowsState<'a> {
    options: &'a TableImportParseOptions,
    sender: tokio::sync::mpsc::Sender<Result<XlsxStreamMessage, String>>,
    row_range: ImportRowRange,
    dimension: Option<((usize, usize), (usize, usize))>,
    start_row: Option<usize>,
    start_column: usize,
    declared_column_count: Option<usize>,
    has_expected_columns: bool,
    columns: Vec<String>,
    header_sent: bool,
    pending_rows: Vec<Vec<serde_json::Value>>,
    rows_seen: usize,
    current_row: Option<usize>,
    current_values: Vec<serde_json::Value>,
    current_row_has_content: bool,
    batch_size: usize,
}

impl<'a> XlsxStreamRowsState<'a> {
    fn new(
        options: &'a TableImportParseOptions,
        sender: tokio::sync::mpsc::Sender<Result<XlsxStreamMessage, String>>,
        row_range: ImportRowRange,
        dimension: Option<((usize, usize), (usize, usize))>,
        expected_columns: Option<Vec<String>>,
        batch_size: usize,
    ) -> Self {
        let batch_size = batch_size.max(1);
        let has_expected_columns = expected_columns.is_some();
        Self {
            options,
            sender,
            row_range,
            dimension,
            start_row: None,
            start_column: 0,
            declared_column_count: None,
            has_expected_columns,
            columns: expected_columns.unwrap_or_default(),
            header_sent: false,
            pending_rows: Vec::with_capacity(batch_size),
            rows_seen: 0,
            current_row: None,
            current_values: Vec::new(),
            current_row_has_content: false,
            batch_size,
        }
    }

    fn initialize_range(&mut self, first_row: usize, first_column: usize) {
        if self.start_row.is_some() {
            return;
        }
        let expected_column_count = (!self.columns.is_empty()).then_some(self.columns.len());
        let dimension = self.dimension.filter(|((start_row, start_column), (end_row, end_column))| {
            let column_count = end_column.saturating_sub(*start_column).saturating_add(1);
            let row_count = end_row.saturating_sub(*start_row).saturating_add(1);
            *start_row <= first_row
                && first_row <= *end_row
                && *start_column == first_column
                && column_count <= MAX_FAST_PREVIEW_CELLS
                && expected_column_count
                    .map_or(column_count.saturating_mul(row_count) <= MAX_FAST_PREVIEW_CELLS, |expected| {
                        expected == column_count
                    })
        });
        self.start_row = Some(first_row);
        self.start_column = first_column;
        self.declared_column_count = dimension
            .map(|((_, start_column), (_, end_column))| end_column.saturating_sub(start_column).saturating_add(1));
    }

    fn ensure_column_range(&mut self, absolute_row: usize, absolute_column: usize) -> Result<(), String> {
        self.initialize_range(absolute_row, absolute_column);
        if absolute_column < self.start_column {
            if self.header_sent {
                return Err(format!(
                    "Excel row {absolute_row} contains a cell before the confirmed import range start column"
                ));
            }
            let shift = self.start_column.saturating_sub(absolute_column);
            self.start_column = absolute_column;
            if shift > 0 {
                let mut shifted = vec![serde_json::Value::Null; shift];
                shifted.append(&mut self.current_values);
                self.current_values = shifted;
                if !self.has_expected_columns && !self.columns.is_empty() {
                    let mut shifted_columns: Vec<String> = (1..=shift).map(|index| format!("column_{index}")).collect();
                    shifted_columns.append(&mut self.columns);
                    self.columns = unique_import_headers(shifted_columns);
                }
                if let Some(count) = self.declared_column_count.as_mut() {
                    *count = count.saturating_add(shift);
                }
            }
        }
        Ok(())
    }

    fn selected_range_finished(&self, absolute_row: usize) -> bool {
        self.row_range.last_data_row.is_some_and(|last| absolute_row > last)
    }

    fn is_text_source_column(&self, absolute_column: usize, text_source_columns: &HashSet<String>) -> bool {
        let offset = absolute_column - self.start_column;
        if self.columns.is_empty() {
            // Without a title row, the first data row is decoded before its column names are emitted.
            return text_source_columns.contains(&format!("column_{}", offset + 1));
        }
        self.columns.get(offset).is_some_and(|column| text_source_columns.contains(column))
    }

    fn push_cell(
        &mut self,
        absolute_row: usize,
        absolute_column: usize,
        value: serde_json::Value,
        has_content: bool,
        progress: u64,
    ) -> Result<(), String> {
        if self.current_row != Some(absolute_row) {
            self.flush_current_row(progress)?;
            self.current_row = Some(absolute_row);
        }
        self.ensure_column_range(absolute_row, absolute_column)?;
        self.current_row_has_content |= has_content;
        let column_offset = absolute_column.saturating_sub(self.start_column);
        if column_offset >= MAX_FAST_PREVIEW_CELLS {
            return Err(format!("Excel import column {} exceeds the safety limit", column_offset + 1));
        }
        if column_offset >= self.current_values.len() {
            self.current_values.resize(column_offset + 1, serde_json::Value::Null);
        }
        self.current_values[column_offset] = value;
        Ok(())
    }

    fn flush_current_row(&mut self, progress: u64) -> Result<(), String> {
        let Some(absolute_row) = self.current_row.take() else {
            return Ok(());
        };
        let values = std::mem::take(&mut self.current_values);
        let has_content = std::mem::take(&mut self.current_row_has_content);
        self.flush_row(absolute_row, values, has_content, progress)
    }

    fn flush_row(
        &mut self,
        absolute_row: usize,
        mut values: Vec<serde_json::Value>,
        has_content: bool,
        progress: u64,
    ) -> Result<(), String> {
        if self.row_range.title_row == Some(absolute_row) {
            if self.columns.is_empty() {
                let column_count = self.declared_column_count.unwrap_or(values.len()).max(values.len());
                values.resize(column_count, serde_json::Value::Null);
                self.columns = unique_import_headers(
                    values
                        .iter()
                        .enumerate()
                        .map(|(index, value)| normalize_header(&xlsx_preview_cell_label(value), index)),
                );
            }
            return Ok(());
        }
        if absolute_row < self.row_range.data_start_row
            || self.row_range.last_data_row.is_some_and(|last| absolute_row > last)
        {
            return Ok(());
        }
        // A row whose cells are all blank (Excel keeps style-only cells behind
        // when a blank row is inserted) is not a data row: importing it would
        // insert an all-NULL row and fail on NOT NULL columns (#8604).
        if !has_content {
            return Ok(());
        }
        if self.columns.is_empty() {
            let column_count = self.declared_column_count.unwrap_or(values.len()).max(values.len());
            self.columns = (0..column_count).map(|index| format!("column_{}", index + 1)).collect();
        }
        if !self.header_sent {
            self.options.validate_excel_value_maps(&self.columns)?;
            self.sender
                .blocking_send(Ok(XlsxStreamMessage::Header(self.columns.clone())))
                .map_err(|_| "Excel import consumer closed before the stream started".to_string())?;
            self.header_sent = true;
        }
        if values.len() > self.columns.len() && values[self.columns.len()..].iter().any(|value| !value.is_null()) {
            return Err(format!(
                "Excel row {absolute_row} contains data beyond the {} columns confirmed by the preview",
                self.columns.len()
            ));
        }
        values.resize(self.columns.len(), serde_json::Value::Null);
        values.truncate(self.columns.len());
        self.pending_rows.push(values);
        self.rows_seen = self.rows_seen.saturating_add(1);
        if self.pending_rows.len() >= self.batch_size {
            self.emit_rows(progress)?;
        }
        Ok(())
    }

    fn emit_rows(&mut self, progress: u64) -> Result<(), String> {
        if self.pending_rows.is_empty() {
            return Ok(());
        }
        self.sender
            .blocking_send(Ok(XlsxStreamMessage::Rows(std::mem::take(&mut self.pending_rows))))
            .map_err(|_| "Excel import consumer closed before the stream finished".to_string())?;
        self.sender
            .blocking_send(Ok(XlsxStreamMessage::Progress(progress)))
            .map_err(|_| "Excel import consumer closed before the stream finished".to_string())?;
        self.pending_rows = Vec::with_capacity(self.batch_size);
        Ok(())
    }

    fn finish(mut self, progress: u64) -> Result<(), String> {
        self.flush_current_row(progress)?;
        self.emit_rows(progress)?;
        if !self.header_sent || self.rows_seen == 0 {
            return Err("Import file has no data rows in the selected row range".to_string());
        }
        self.sender
            .blocking_send(Ok(XlsxStreamMessage::Done))
            .map_err(|_| "Excel import consumer closed before the stream finished".to_string())
    }
}

#[cfg(test)]
fn stream_xlsx_rows_to_channel(
    path: &str,
    options: &TableImportParseOptions,
    batch_size: usize,
    expected_columns: Option<Vec<String>>,
    text_source_columns: HashSet<String>,
    scan_full_worksheet: bool,
    sender: tokio::sync::mpsc::Sender<Result<XlsxStreamMessage, String>>,
) -> Result<(), String> {
    stream_xlsx_rows_to_channel_with_control(
        path,
        options,
        batch_size,
        expected_columns,
        text_source_columns,
        scan_full_worksheet,
        sender,
        Arc::new(AtomicBool::new(false)),
    )
}

#[allow(clippy::too_many_arguments)]
fn stream_xlsx_rows_to_channel_with_control(
    path: &str,
    options: &TableImportParseOptions,
    batch_size: usize,
    expected_columns: Option<Vec<String>>,
    text_source_columns: HashSet<String>,
    scan_full_worksheet: bool,
    sender: tokio::sync::mpsc::Sender<Result<XlsxStreamMessage, String>>,
    cancelled: Arc<AtomicBool>,
) -> Result<(), String> {
    // This producer runs on a blocking thread and communicates in bounded batches. The small
    // channel capacity applies backpressure when database writes are slower than XML parsing.
    let total_bytes = std::fs::metadata(path).map(|metadata| metadata.len()).unwrap_or_default();
    let empty_string_as_null = options.empty_string_as_null.unwrap_or(true);
    let mut zip = zip::ZipArchive::new(File::open(path).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let workbook_xml = read_xlsx_zip_text(&mut zip, "xl/workbook.xml")?;
    let rels_xml = read_xlsx_zip_text(&mut zip, "xl/_rels/workbook.xml.rels").unwrap_or_default();
    let sheet_refs = xlsx_workbook_sheet_refs(&workbook_xml);
    let sheet_names = sheet_refs.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>();
    let sheet_name = if let Some(name) = options.sheet_name.as_ref().filter(|name| !name.trim().is_empty()) {
        if !sheet_names.iter().any(|sheet| sheet == name) {
            return Err(format!("Workbook sheet not found: {name}"));
        }
        name.clone()
    } else if let Some(index) = options.sheet_index {
        sheet_names.get(index).cloned().ok_or_else(|| format!("Workbook sheet index out of range: {index}"))?
    } else {
        sheet_names.first().cloned().ok_or_else(|| "Workbook has no sheets".to_string())?
    };
    let styles_xml = read_xlsx_zip_text(&mut zip, "xl/styles.xml").unwrap_or_default();
    let styles = parse_xlsx_styles(&styles_xml);
    let date_1904 = xlsx_workbook_uses_1904_date_system(&workbook_xml);
    let sheet_path = xlsx_sheet_path_for_name(&workbook_xml, &rels_xml, &sheet_name)
        .ok_or_else(|| format!("Workbook sheet not found: {sheet_name}"))?;
    let shared_strings_bytes = match zip.by_name("xl/sharedStrings.xml") {
        Ok(file) => file.size(),
        Err(zip::result::ZipError::FileNotFound) => 0,
        Err(error) => return Err(error.to_string()),
    };
    let shared_progress_end = if shared_strings_bytes > 0 { total_bytes / 2 } else { 0 };
    let progress_sender = sender.clone();
    let mut last_shared_progress = Instant::now() - IMPORT_PROGRESS_INTERVAL;
    let mut on_shared_progress = |bytes_read: u64| {
        let progress = bytes_read
            .saturating_mul(shared_progress_end)
            .checked_div(shared_strings_bytes.max(1))
            .unwrap_or_default()
            .min(shared_progress_end);
        if last_shared_progress.elapsed() >= IMPORT_PROGRESS_INTERVAL || bytes_read >= shared_strings_bytes {
            progress_sender
                .blocking_send(Ok(XlsxStreamMessage::Progress(progress)))
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Excel import consumer closed"))?;
            last_shared_progress = Instant::now();
        }
        Ok(())
    };
    let is_cancelled = || cancelled.load(Ordering::Acquire);
    let mut shared_strings = open_xlsx_shared_strings_with_control(
        &mut zip,
        MAX_IN_MEMORY_XLSX_SHARED_STRINGS_BYTES,
        &is_cancelled,
        &mut on_shared_progress,
    )?;
    let row_range = effective_import_row_range(options)?;
    let min_import_row = row_range.title_row.unwrap_or(row_range.data_start_row);
    let sheet = zip.by_name(&sheet_path).map_err(|error| error.to_string())?;
    let uncompressed_sheet_bytes = sheet.size().max(1);
    let mut reader = XmlReader::from_reader(BufReader::new(sheet));
    reader.config_mut().trim_text(false);
    let mut rows = XlsxStreamRowsState::new(options, sender, row_range, None, expected_columns, batch_size);
    let mut buffer = Vec::new();
    let mut current_row = 0usize;
    let mut current_column = 0usize;
    let mut current_position = None;
    let mut current_cell = XlsxPreviewRawCell::default();
    let mut in_value = false;
    loop {
        // Convert the uncompressed worksheet offset into an approximate archive-byte offset so
        // progress remains monotonic without scanning the ZIP twice.
        if is_cancelled() {
            return Err("Import cancelled".to_string());
        }
        let progress = shared_progress_end.saturating_add(
            reader
                .buffer_position()
                .saturating_mul(total_bytes.saturating_sub(shared_progress_end))
                .checked_div(uncompressed_sheet_bytes)
                .unwrap_or_default()
                .min(total_bytes.saturating_sub(shared_progress_end)),
        );
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"dimension") =>
            {
                rows.dimension = xml_attr_value(&reader, &element, b"ref").as_deref().and_then(xlsx_dimension_bounds);
            }
            Ok(Event::Start(element)) | Ok(Event::Empty(element))
                if xml_local_name_eq(element.name().as_ref(), b"row") =>
            {
                current_row = xlsx_row_number(&reader, &element, current_row);
                current_column = 0;
                if !scan_full_worksheet && rows.selected_range_finished(current_row) {
                    break;
                }
            }
            Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                let position = xlsx_cell_position(&reader, &element, current_row, current_column);
                current_row = position.0;
                current_column = position.1;
                if current_row >= min_import_row && !rows.selected_range_finished(current_row) {
                    rows.push_cell(position.0, position.1, serde_json::Value::Null, false, progress)?;
                }
            }
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                let position = xlsx_cell_position(&reader, &element, current_row, current_column);
                current_row = position.0;
                current_column = position.1;
                current_position = Some(position);
                current_cell = XlsxPreviewRawCell {
                    cell_type: xml_attr_value(&reader, &element, b"t"),
                    style_id: xml_attr_value(&reader, &element, b"s").and_then(|value| value.parse::<usize>().ok()),
                    ..XlsxPreviewRawCell::default()
                };
            }
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => {
                current_cell.has_value = true;
                in_value = true;
            }
            Ok(Event::Empty(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => {
                current_cell.has_value = true;
            }
            Ok(Event::Start(element)) if xml_local_name_eq(element.name().as_ref(), b"is") => {
                if let Some(text) = read_xlsx_rich_text(&mut reader, b"is", &mut buffer, is_cancelled)? {
                    current_cell.has_inline_value = true;
                    current_cell.inline_value = text;
                }
            }
            Ok(Event::Text(text)) if in_value => {
                current_cell.value.push_str(&text.unescape().map_err(|error| error.to_string())?);
            }
            Ok(Event::End(element)) if xml_local_name_eq(element.name().as_ref(), b"v") => in_value = false,
            Ok(Event::End(element)) if xml_local_name_eq(element.name().as_ref(), b"c") => {
                if let Some((row, column)) = current_position.take() {
                    if row >= min_import_row && !rows.selected_range_finished(row) {
                        rows.ensure_column_range(row, column)?;
                        if rows.current_row != Some(row) {
                            // Finalize the title row before deciding how to decode the first data cell.
                            rows.flush_current_row(progress)?;
                        }
                        let format_as_text = row >= row_range.data_start_row
                            && !text_source_columns.is_empty()
                            && rows.is_text_source_column(column, &text_source_columns);
                        let values = if row >= row_range.data_start_row && !options.excel_value_maps.is_empty() {
                            let offset = column - rows.start_column;
                            if rows.columns.is_empty() {
                                options.excel_value_maps.get(&format!("column_{}", offset + 1))
                            } else {
                                rows.columns.get(offset).and_then(|name| options.excel_value_maps.get(name))
                            }
                        } else {
                            None
                        };
                        let value = xlsx_stream_cell_value(
                            &current_cell,
                            &mut shared_strings,
                            &styles,
                            date_1904,
                            format_as_text,
                            values,
                            empty_string_as_null,
                        )?;
                        rows.push_cell(row, column, value, current_cell.has_content(), progress)?;
                    }
                    current_cell = XlsxPreviewRawCell::default();
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(error.to_string()),
            _ => {}
        }
        buffer.clear();
    }
    rows.finish(total_bytes)
}

async fn receive_xlsx_stream_message(
    receiver: &mut tokio::sync::mpsc::Receiver<Result<XlsxStreamMessage, String>>,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    producer_cancelled: &AtomicBool,
) -> Result<Option<Result<XlsxStreamMessage, String>>, ()> {
    loop {
        if is_cancelled(import_id).await {
            producer_cancelled.store(true, Ordering::Release);
            return Err(());
        }
        if let Ok(message) = tokio::time::timeout(XLSX_CANCEL_POLL_INTERVAL, receiver.recv()).await {
            return Ok(message);
        }
    }
}

fn xlsx_import_pass_progress(bytes_read: u64, total_bytes: u64, second_pass: bool) -> u64 {
    let bytes_read = bytes_read.min(total_bytes);
    let first_pass_bytes = total_bytes / 2;
    if !second_pass {
        return bytes_read.saturating_mul(first_pass_bytes).checked_div(total_bytes.max(1)).unwrap_or_default();
    }
    first_pass_bytes.saturating_add(
        bytes_read
            .saturating_mul(total_bytes.saturating_sub(first_pass_bytes))
            .checked_div(total_bytes.max(1))
            .unwrap_or_default(),
    )
}

async fn validate_xlsx_worksheet_for_import(
    path: String,
    options: TableImportParseOptions,
    expected_columns: Option<Vec<String>>,
    text_source_columns: HashSet<String>,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    mut on_progress: impl FnMut(u64),
) -> Result<Vec<String>, String> {
    // Drain bounded row batches without writing. Full-sheet mode keeps parsing through the
    // worksheet EOF even when the selected import range ends earlier.
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<Result<XlsxStreamMessage, String>>(2);
    let producer_cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_for_producer = producer_cancelled.clone();
    let validation = tokio::task::spawn_blocking(move || {
        stream_xlsx_rows_to_channel_with_control(
            &path,
            &options,
            DEFAULT_BATCH_SIZE,
            expected_columns,
            text_source_columns,
            true,
            sender,
            cancelled_for_producer,
        )
    });

    let mut columns = None;
    loop {
        let message =
            match receive_xlsx_stream_message(&mut receiver, import_id, is_cancelled, &producer_cancelled).await {
                Ok(Some(message)) => message,
                Ok(None) => break,
                Err(()) => {
                    drop(receiver);
                    let _ = validation.await;
                    return Err("Import cancelled".to_string());
                }
            };
        match message {
            Ok(XlsxStreamMessage::Header(header)) => columns = Some(header),
            Ok(XlsxStreamMessage::Progress(bytes_read)) => on_progress(bytes_read),
            Ok(XlsxStreamMessage::Rows(_) | XlsxStreamMessage::Done) => {}
            Err(error) => {
                producer_cancelled.store(true, Ordering::Release);
                drop(receiver);
                let _ = validation.await;
                return Err(error);
            }
        }
    }

    validation.await.map_err(|error| error.to_string())??;
    columns.ok_or_else(|| "Excel stream ended before providing a header".to_string())
}

fn xlsx_calamine_dynamic_serial(cell: &impl calamine::DataType, style: Option<&XlsxCellStyle>) -> Option<f64> {
    // Calamine assigns one format to a style. Reinterpret its preserved numeric serial only
    // when our style has sections selected per value. A cell stored as text stays text.
    style?.temporal_sections.as_ref()?;
    cell.get_float()
        .or_else(|| cell.get_int().map(|value| value as f64))
        .or_else(|| cell.get_datetime().map(|value| value.as_f64()))
}

#[allow(clippy::too_many_arguments)]
fn parse_xlsx_range<T, Label, Value, TextValue, IsNumeric, IsEmpty>(
    range: &Range<T>,
    options: &TableImportParseOptions,
    preview_limit: usize,
    cell_styles: &XlsxSheetCellStyles,
    text_source_columns: &HashSet<String>,
    legacy_xls: bool,
    cell_label: Label,
    cell_value: Value,
    cell_text_value: TextValue,
    is_numeric: IsNumeric,
    is_empty: IsEmpty,
) -> Result<ParsedImportFile, String>
where
    T: CellType + calamine::DataType,
    Label: Fn(&T, Option<XlsxTemporalKind>) -> String,
    Value: Fn(&T, Option<XlsxTemporalKind>, bool) -> serde_json::Value,
    TextValue: Fn(&T, Option<&XlsxCellStyle>) -> Option<String>,
    IsNumeric: Fn(&T) -> bool,
    IsEmpty: Fn(&T) -> bool,
{
    let (range_start_row, range_start_column) =
        range.start().map(|(row, column)| (row as usize, column as usize)).unwrap_or_default();
    let row_range = effective_import_row_range(options)?;
    let empty_string_as_null = options.empty_string_as_null.unwrap_or(true);
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    let mut total_rows = 0;
    for (index, source_row) in range.rows().enumerate() {
        // Row options and XLSX style coordinates are worksheet-absolute; Calamine indices are range-relative.
        let row_number = range_start_row + index + 1;
        if row_range.title_row == Some(row_number) {
            columns = unique_import_headers(source_row.iter().enumerate().map(|(index, cell)| {
                let cell_position = (row_number, range_start_column + index + 1);
                let style = cell_styles.cells.get(&cell_position);
                let label = if let Some(number) = xlsx_calamine_dynamic_serial(cell, style) {
                    xlsx_preview_cell_label(&xlsx_styled_number_value(number, style, cell_styles.date_1904, false))
                } else {
                    cell_label(cell, style.and_then(|style| style.temporal_kind))
                };
                normalize_header(&label, index)
            }));
            continue;
        }
        if row_number < row_range.data_start_row {
            continue;
        }
        if row_range.last_data_row.is_some_and(|last| row_number > last) {
            break;
        }
        // Style-only cells (blank rows inserted by a spreadsheet app) are not data, so the
        // row must not be materialized as an all-NULL row (#8604).
        if source_row.iter().all(&is_empty) {
            continue;
        }
        if columns.is_empty() {
            columns = (0..source_row.len()).map(|index| format!("column_{}", index + 1)).collect();
        }
        if total_rows == 0 {
            options.validate_excel_value_maps(&columns)?;
        }
        total_rows += 1;
        if rows.len() >= preview_limit {
            continue;
        }
        let mut row = Vec::with_capacity(columns.len());
        for (index, column) in columns.iter().enumerate() {
            let cell_position = (row_number, range_start_column + index + 1);
            let style = cell_styles.cells.get(&cell_position);
            let format_as_text = text_source_columns.contains(column);
            let value = source_row
                .get(index)
                .map(|cell| {
                    if let Some(number) = xlsx_calamine_dynamic_serial(cell, style) {
                        return Ok(mapped_xlsx_number(number, style, cell_styles.date_1904, format_as_text, options.excel_value_maps.get(column)));
                    }
                    if format_as_text {
                        if legacy_xls && is_numeric(cell) {
                            return Err(format!(
                                "Legacy .xls files cannot preserve numeric display formatting for text target column '{column}'. Save the workbook as .xlsx or map this source column to a numeric target."
                            ));
                        }
                        if let Some(text) = cell_text_value(cell, style) {
                            return Ok(serde_json::Value::String(text));
                        }
                    }
                    Ok(map_excel_text(options.excel_value_maps.get(column), cell_value(cell, style.and_then(|style| style.temporal_kind), empty_string_as_null)))
                })
                .transpose()?
                .unwrap_or(serde_json::Value::Null);
            row.push(value);
        }
        rows.push(row);
    }
    if columns.is_empty() {
        return Err("Import file has no columns in the selected row range".to_string());
    }
    if total_rows == 0 {
        return Err("Import file has no data rows in the selected row range".to_string());
    }
    Ok(ParsedImportFile { columns, rows, total_rows, sql_hex_literals: false, effective_encoding: None })
}

pub fn parse_xlsx_file(path: &str, preview_limit: usize) -> Result<ParsedImportFile, String> {
    parse_xlsx_file_with_options(path, &TableImportParseOptions::default(), preview_limit)
}

fn ensure_non_streaming_file_size(path: &str, format: TableImportSourceFormat) -> Result<(), String> {
    // 分隔文本、SQL 脚本、JSON、Parquet 与 `.xlsx`/`.xlsm` 都是流式解析，
    // 内存占用不随文件体积增长，没有体积上限。
    if format.is_delimited()
        || format == TableImportSourceFormat::Sql
        || format == TableImportSourceFormat::Json
        || format == TableImportSourceFormat::Parquet
        || (format == TableImportSourceFormat::Excel && excel_path_streams_incrementally(path))
    {
        return Ok(());
    }
    let metadata = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let max_bytes = if format == TableImportSourceFormat::Excel && is_legacy_xls_path(path) {
        MAX_LEGACY_XLS_IMPORT_BYTES
    } else {
        MAX_NON_STREAMING_IMPORT_BYTES
    };
    if metadata.len() > max_bytes {
        return Err(format!(
            "File too large for {} import: {} bytes (max {} bytes)",
            format.label(),
            metadata.len(),
            max_bytes
        ));
    }
    Ok(())
}

pub async fn parse_import_file_with_options(
    path: &str,
    source_format: Option<TableImportSourceFormat>,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    parse_import_file_with_options_and_text_columns(path, source_format, options, preview_limit, HashSet::new()).await
}

async fn parse_import_file_with_options_and_text_columns(
    path: &str,
    source_format: Option<TableImportSourceFormat>,
    options: &TableImportParseOptions,
    preview_limit: usize,
    text_source_columns: HashSet<String>,
) -> Result<ParsedImportFile, String> {
    let format = effective_source_format(path, source_format)?;
    ensure_non_streaming_file_size(path, format)?;
    match format {
        TableImportSourceFormat::Csv | TableImportSourceFormat::Tsv | TableImportSourceFormat::Delimited => {
            let path = path.to_string();
            let options = options.clone();
            tokio::task::spawn_blocking(move || {
                parse_delimited_file_with_options(&path, format, &options, preview_limit)
            })
            .await
            .map_err(|e| e.to_string())?
        }
        TableImportSourceFormat::Json => {
            let path = path.to_string();
            let options = options.clone();
            tokio::task::spawn_blocking(move || parse_json_file_streaming(&path, &options, preview_limit))
                .await
                .map_err(|e| e.to_string())?
        }
        TableImportSourceFormat::Sql => {
            // 大脚本走增量解析：只保留前 `preview_limit` 行，内存不随体积增长。
            parse_sql_streaming_preview(path, options, preview_limit).await
        }
        TableImportSourceFormat::Excel => {
            let path = path.to_string();
            let options = options.clone();
            tokio::task::spawn_blocking(move || {
                parse_xlsx_file_with_options_and_text_columns(&path, &options, preview_limit, &text_source_columns)
            })
            .await
            .map_err(|e| e.to_string())?
        }
        TableImportSourceFormat::Parquet => Err("Parquet import requires a DuckDB connection".to_string()),
    }
}

async fn parse_import_preview_file_with_options(
    path: &str,
    format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    preview_limit: usize,
) -> Result<(ParsedImportFile, bool, Vec<String>), String> {
    if format.is_delimited() {
        let path = path.to_string();
        let options = options.clone();
        let parsed = tokio::task::spawn_blocking(move || {
            parse_delimited_preview_file_with_options(&path, format, &options, preview_limit)
        })
        .await
        .map_err(|e| e.to_string())??;
        return Ok((parsed, false, Vec::new()));
    }

    ensure_non_streaming_file_size(path, format)?;
    if format == TableImportSourceFormat::Excel && excel_path_streams_incrementally(path) {
        let path = path.to_string();
        let options = options.clone();
        let (parsed, sheets) =
            tokio::task::spawn_blocking(move || parse_xlsx_preview_file_with_options(&path, &options, preview_limit))
                .await
                .map_err(|e| e.to_string())??;
        let total_rows_exact = parsed.total_rows == 0;
        return Ok((parsed, total_rows_exact, sheets));
    }

    let parsed = parse_import_file_with_options(path, Some(format), options, preview_limit).await?;
    let sheets = if format == TableImportSourceFormat::Excel {
        let path = path.to_string();
        tokio::task::spawn_blocking(move || xlsx_sheet_names(&path)).await.map_err(|e| e.to_string())??
    } else {
        Vec::new()
    };
    Ok((parsed, true, sheets))
}

#[cfg(feature = "duckdb-sidecar")]
async fn parse_duckdb_parquet_preview(
    context: &DuckDbImportContext,
    path: &str,
    preview_limit: usize,
) -> Result<ParsedImportFile, String> {
    let total_rows = duckdb_count_result(&context.execute(duckdb_parquet_count_sql(path), Some(1)).await?)?;
    if total_rows == 0 {
        return Err("Parquet file has no rows".to_string());
    }
    let preview_limit = preview_limit.max(1);
    let result = context
        .execute_preserving_insertion_order(duckdb_parquet_scan_sql(path, preview_limit, None), Some(preview_limit))
        .await?;
    if result.columns.is_empty() {
        return Err("Parquet file has no columns".to_string());
    }
    if total_rows > 0 && result.rows.is_empty() {
        return Err("DuckDB Parquet scan returned no rows for a non-empty file".to_string());
    }
    Ok(ParsedImportFile {
        columns: result.columns,
        rows: result.rows,
        total_rows,
        sql_hex_literals: false,
        effective_encoding: None,
    })
}

async fn parse_import_preview_file_with_context(
    path: &str,
    format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    preview_limit: usize,
    duckdb_context: Option<&DuckDbImportContext>,
) -> Result<(ParsedImportFile, bool, Vec<String>), String> {
    if format == TableImportSourceFormat::Parquet {
        #[cfg(feature = "duckdb-sidecar")]
        {
            let context = duckdb_context.ok_or_else(|| "Parquet import requires a DuckDB connection".to_string())?;
            let parsed = parse_duckdb_parquet_preview(context, path, preview_limit).await?;
            return Ok((parsed, true, Vec::new()));
        }
        #[cfg(not(feature = "duckdb-sidecar"))]
        {
            let _ = (path, options, preview_limit, duckdb_context);
            return Err("DuckDB worker support is not compiled in this build".to_string());
        }
    }
    parse_import_preview_file_with_options(path, format, options, preview_limit).await
}

pub async fn parse_import_file(path: &str, preview_limit: usize) -> Result<ParsedImportFile, String> {
    parse_import_file_with_options(path, None, &TableImportParseOptions::default(), preview_limit).await
}

pub fn mapping_indexes(
    data: &ParsedImportFile,
    mappings: &[TableImportColumnMapping],
) -> Result<Vec<(Option<usize>, String)>, String> {
    mapping_indexes_for_columns(&data.columns, mappings)
}

pub fn mapping_indexes_for_columns(
    columns: &[String],
    mappings: &[TableImportColumnMapping],
) -> Result<Vec<(Option<usize>, String)>, String> {
    mapping_indexes_with_mappings(columns, mappings).map(|mapped| {
        mapped.into_iter().map(|(source_index, mapping)| (source_index, mapping.target_column.clone())).collect()
    })
}

fn mapping_indexes_with_mappings<'a>(
    columns: &[String],
    mappings: &'a [TableImportColumnMapping],
) -> Result<Vec<(Option<usize>, &'a TableImportColumnMapping)>, String> {
    if mappings.is_empty() {
        return Err("No columns mapped for import".to_string());
    }
    let mut mapped = Vec::new();
    let mut target_seen = HashSet::new();
    for mapping in mappings {
        let generator = mapping.generator.as_deref().and_then(TableImportGenerator::parse);
        let source_index = columns.iter().position(|column| column == &mapping.source_column);
        if generator.is_none() && source_index.is_none() {
            return Err(format!("Source column not found: {}", mapping.source_column));
        }
        if mapping.target_column.trim().is_empty() {
            return Err("Target column cannot be empty".to_string());
        }
        if !target_seen.insert(mapping.target_column.clone()) {
            return Err(format!("Target column mapped more than once: {}", mapping.target_column));
        }
        mapped.push((source_index, mapping));
    }
    Ok(mapped)
}

fn compile_import_plan(
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
) -> Result<CompiledImportPlan, String> {
    let mapped = mapping_indexes_with_mappings(columns, mappings)?;
    let mut column_sources = Vec::with_capacity(mapped.len());
    let mut target_columns = Vec::with_capacity(mapped.len());
    for (source_index, mapping) in mapped {
        let source = if let Some(gen) = mapping.generator.as_deref().and_then(TableImportGenerator::parse) {
            ImportColumnSource::Generator(gen)
        } else if let Some(idx) = source_index {
            ImportColumnSource::SourceIndex(idx)
        } else {
            return Err(format!("Source column not found: {}", mapping.source_column));
        };
        column_sources.push(source);
        target_columns.push(mapping.target_column.clone());
    }
    let column_types = target_columns
        .iter()
        .map(|column| {
            target_column_types
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(column))
                .map(|(_, data_type)| data_type.clone())
        })
        .collect::<Vec<_>>();
    Ok(CompiledImportPlan { column_sources, target_columns, column_types, sql_hex_literals: false })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportSqlPreviewRequest {
    pub connection_id: String,
    pub database: String,
    pub file_path: String,
    pub source_format: Option<TableImportSourceFormat>,
    #[serde(default)]
    pub parse_options: TableImportParseOptions,
    pub schema: String,
    pub table: String,
    pub mappings: Vec<TableImportColumnMapping>,
    pub target_column_types: Vec<(String, String)>,
    pub primary_key_columns: Vec<String>,
    pub mode: TableImportMode,
    pub conflict_policy: TableImportConflictPolicy,
    pub batch_size: usize,
    pub date_time_format: Option<String>,
}

async fn parse_import_write_sample(request: &TableImportSqlPreviewRequest) -> Result<ParsedImportFile, String> {
    const SAMPLE_LIMIT: usize = 10;
    let format = effective_source_format(&request.file_path, request.source_format)?;
    if format.is_delimited() {
        let path = request.file_path.clone();
        let mut options = request.parse_options.clone();
        return tokio::task::spawn_blocking(move || {
            let (encoding, _) = resolve_and_validate_text_encoding_from_file(&path, options.encoding, |_| {})?;
            options.encoding = Some(encoding);
            parse_delimited_preview_file_with_options(&path, format, &options, SAMPLE_LIMIT)
        })
        .await
        .map_err(|error| error.to_string())?;
    }

    let text_columns = textual_source_columns_for_import(&request.mappings, &request.target_column_types);
    if format == TableImportSourceFormat::Excel && excel_path_streams_incrementally(&request.file_path) {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(2);
        let path = request.file_path.clone();
        let options = request.parse_options.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let producer_cancelled = cancelled.clone();
        let producer = tokio::task::spawn_blocking(move || {
            stream_xlsx_rows_to_channel_with_control(
                &path,
                &options,
                SAMPLE_LIMIT,
                None,
                text_columns,
                false,
                sender,
                producer_cancelled,
            )
        });
        let mut columns = Vec::new();
        while let Some(message) = receiver.recv().await {
            match message? {
                XlsxStreamMessage::Header(header) => columns = header,
                XlsxStreamMessage::Rows(rows) => {
                    cancelled.store(true, Ordering::Release);
                    return Ok(ParsedImportFile {
                        columns,
                        total_rows: rows.len(),
                        rows,
                        sql_hex_literals: false,
                        effective_encoding: None,
                    });
                }
                XlsxStreamMessage::Progress(_) | XlsxStreamMessage::Done => {}
            }
        }
        producer.await.map_err(|error| error.to_string())??;
        return Err("Import file has no data rows in the selected row range".to_string());
    }

    parse_import_file_with_options_and_text_columns(
        &request.file_path,
        Some(format),
        &request.parse_options,
        SAMPLE_LIMIT,
        text_columns,
    )
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableImportSqlPreview {
    pub sql: String,
    pub sample_rows: usize,
}

pub async fn preview_table_import_write_sql(
    state: &AppState,
    request: &TableImportSqlPreviewRequest,
) -> Result<TableImportSqlPreview, String> {
    let db_type = crate::transfer::get_db_type(state, &request.connection_id).await?;
    if !matches!(db_type, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::Sqlite) {
        return Err("This target does not support an import SQL preview.".into());
    }
    if request.table.trim().is_empty() {
        return Err("Import SQL preview requires a target table.".into());
    }
    validate_update_existing_target(request.conflict_policy, &db_type, false)?;
    let sample = parse_import_write_sample(request).await?;
    let plan = compile_import_plan(&sample.columns, &request.mappings, &request.target_column_types)?;
    let hard_sql_bytes = if db_type == DatabaseType::Mysql {
        let pool_key = state.get_or_create_pool(&request.connection_id, Some(&request.database)).await?;
        mysql_import_sql_hard_limit(state, &pool_key).await
    } else {
        None
    };

    let batch_size = effective_import_batch_size(
        &db_type,
        if request.batch_size == 0 { DEFAULT_BATCH_SIZE } else { request.batch_size },
    );
    let mut statements = Vec::new();
    if matches!(request.mode, TableImportMode::Truncate) {
        // Show the cleanup statement without turning an incomplete sample into
        // a script that clears the whole destination before inserting it.
        let truncate = truncate_sql(&request.table, &request.schema, &db_type);
        statements.push(format!("-- {}", truncate.replace('\n', "\n-- ")));
    }
    for (index, rows) in sample.rows.chunks(batch_size).enumerate() {
        let batches = build_import_insert_batches_with_plan(
            rows,
            &plan,
            &request.table,
            &request.schema,
            &db_type,
            false,
            request.conflict_policy,
            &request.primary_key_columns,
            request.date_time_format.as_deref(),
            hard_sql_bytes,
            index * batch_size,
        )?;
        statements.extend(batches.into_iter().map(|batch| batch.sql));
    }
    let sql = statements
        .into_iter()
        .map(|sql| format!("{};", sql.trim_end().trim_end_matches(';')))
        .collect::<Vec<_>>()
        .join("\n\n");
    Ok(TableImportSqlPreview { sql, sample_rows: sample.rows.len() })
}

pub fn build_import_insert_batch_from_rows(
    rows: &[Vec<serde_json::Value>],
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
) -> Result<Option<ImportSqlBatch>, String> {
    build_import_insert_batch_from_rows_with_format(
        rows,
        columns,
        mappings,
        target_column_types,
        table,
        schema,
        db_type,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_import_insert_batch_from_rows_with_format(
    rows: &[Vec<serde_json::Value>],
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    date_time_format: Option<&str>,
) -> Result<Option<ImportSqlBatch>, String> {
    if rows.is_empty() {
        return Ok(None);
    }
    if *db_type == DatabaseType::CloudflareD1 {
        return crate::db::cloudflare_d1::build_streaming_import_insert_batch(
            rows,
            columns,
            mappings,
            target_column_types,
            table,
            schema,
            rows.len(),
            0,
        );
    }
    let plan = compile_import_plan(columns, mappings, target_column_types)?;
    build_import_insert_batch_with_plan(rows, &plan, table, schema, db_type, false, date_time_format, 0)
}

fn build_import_insert_batch_with_plan(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
    start_row_offset: usize,
) -> Result<Option<ImportSqlBatch>, String> {
    if rows.is_empty() {
        return Ok(None);
    }
    let value_rows =
        import_value_rows_sql(rows, plan, db_type, kingbase_oracle_mode, date_time_format, start_row_offset);
    let sql = generate_insert_typed_from_value_rows(&plan.target_columns, &value_rows, table, schema, db_type, None);
    Ok((!sql.trim().is_empty()).then_some(ImportSqlBatch { sql, row_count: rows.len() }))
}

#[allow(clippy::too_many_arguments)]
fn build_import_insert_batches_with_plan(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    conflict_policy: TableImportConflictPolicy,
    primary_key_columns: &[String],
    date_time_format: Option<&str>,
    hard_sql_bytes: Option<usize>,
    start_row_offset: usize,
) -> Result<Vec<ImportSqlBatch>, String> {
    build_import_insert_batches_with_plan_and_identifier_quote(
        rows,
        plan,
        table,
        schema,
        db_type,
        kingbase_oracle_mode,
        None,
        conflict_policy,
        primary_key_columns,
        date_time_format,
        hard_sql_bytes,
        start_row_offset,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_import_insert_batches_with_plan_and_identifier_quote(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    identifier_quote: Option<&str>,
    conflict_policy: TableImportConflictPolicy,
    primary_key_columns: &[String],
    date_time_format: Option<&str>,
    hard_sql_bytes: Option<usize>,
    start_row_offset: usize,
) -> Result<Vec<ImportSqlBatch>, String> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let value_rows =
        import_value_rows_sql(rows, plan, db_type, kingbase_oracle_mode, date_time_format, start_row_offset);
    let limits = SqlBatchLimits::for_database(db_type, rows.len()).with_hard_sql_bytes(hard_sql_bytes);
    let batches = match conflict_policy {
        TableImportConflictPolicy::Error | TableImportConflictPolicy::Skip => {
            crate::data::transfer::generate_insert_typed_sql_batches_from_value_rows_with_options(
                &plan.target_columns,
                &value_rows,
                table,
                schema,
                db_type,
                None,
                limits,
                conflict_policy == TableImportConflictPolicy::Skip,
                identifier_quote,
            )?
        }
        TableImportConflictPolicy::UpdateExisting => {
            crate::data::transfer::generate_primary_key_upsert_sql_batches_from_value_rows(
                &plan.target_columns,
                &value_rows,
                table,
                schema,
                db_type,
                None,
                limits,
                primary_key_columns,
                identifier_quote,
            )?
        }
    };
    Ok(batches.into_iter().map(|(sql, row_count)| ImportSqlBatch { sql, row_count }).collect())
}

fn import_value_rows_sql(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
    start_row_offset: usize,
) -> Vec<String> {
    let mut value_rows = Vec::with_capacity(rows.len());
    for (row_idx, row) in rows.iter().enumerate() {
        let row_sequence = (start_row_offset + row_idx + 1) as u64;
        let mut values = String::with_capacity(plan.column_sources.len().saturating_mul(16).saturating_add(2));
        values.push('(');
        for (target_index, source) in plan.column_sources.iter().enumerate() {
            if target_index > 0 {
                values.push_str(", ");
            }
            let data_type = plan.column_types.get(target_index).and_then(|data_type| data_type.as_deref());
            match source {
                ImportColumnSource::SourceIndex(source_index) => {
                    let source_value = row.get(*source_index).unwrap_or(&serde_json::Value::Null);
                    if sql_import_is_current_timestamp_value(source_value) {
                        values.push_str(sql_import_current_timestamp_sql(db_type));
                        continue;
                    }
                    // 只有 SQL 解析器创建的标记可还原为字面量；JSON 对象保持原样。
                    // 各目标通用的写法：StarRocks 不认识 `0x..`。
                    if let Some(hex) = plan.sql_hex_literals.then_some(source_value).and_then(sql_import_hex_literal) {
                        values.push_str("X'");
                        values.push_str(hex);
                        values.push('\'');
                        continue;
                    }
                    let normalized = normalize_import_value_cow(
                        source_value,
                        data_type,
                        db_type,
                        kingbase_oracle_mode,
                        date_time_format,
                    );
                    values.push_str(&escape_value_typed(normalized.as_ref(), db_type, data_type));
                }
                ImportColumnSource::Generator(generator) => match generator {
                    TableImportGenerator::Uuid => {
                        let uuid_str = uuid::Uuid::new_v4().to_string();
                        let owned = serde_json::Value::String(uuid_str);
                        values.push_str(&escape_value_typed(&owned, db_type, data_type));
                    }
                    TableImportGenerator::UuidSimple => {
                        let uuid_str = uuid::Uuid::new_v4().simple().to_string();
                        let owned = serde_json::Value::String(uuid_str);
                        values.push_str(&escape_value_typed(&owned, db_type, data_type));
                    }
                    TableImportGenerator::CurrentTimestamp => {
                        values.push_str(sql_import_current_timestamp_sql(db_type));
                    }
                    TableImportGenerator::CurrentDate => {
                        let date_str = chrono::Local::now().format("%Y-%m-%d").to_string();
                        let owned = serde_json::Value::String(date_str);
                        values.push_str(&escape_value_typed(&owned, db_type, data_type));
                    }
                    TableImportGenerator::Sequence => {
                        values.push_str(&row_sequence.to_string());
                    }
                    TableImportGenerator::Fixed(value) => {
                        let owned = serde_json::Value::String(value.clone());
                        let normalized = normalize_import_value_cow(
                            &owned,
                            data_type,
                            db_type,
                            kingbase_oracle_mode,
                            date_time_format,
                        );
                        values.push_str(&escape_value_typed(normalized.as_ref(), db_type, data_type));
                    }
                },
            }
        }
        values.push(')');
        value_rows.push(values);
    }
    value_rows
}

fn map_import_row_with_plan(
    row: &[serde_json::Value],
    plan: &CompiledImportPlan,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
    row_sequence: u64,
) -> Vec<serde_json::Value> {
    plan.column_sources
        .iter()
        .enumerate()
        .map(|(target_index, source)| {
            let data_type = plan.column_types.get(target_index).and_then(|data_type| data_type.as_deref());
            let value = match source {
                ImportColumnSource::SourceIndex(source_index) => {
                    row.get(*source_index).cloned().unwrap_or(serde_json::Value::Null)
                }
                ImportColumnSource::Generator(generator) => generator.generate_value(row_sequence),
            };
            normalize_import_value(&value, data_type, db_type, kingbase_oracle_mode, date_time_format)
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn build_import_execution_batches(
    rows: &[Vec<serde_json::Value>],
    plan: Option<&CompiledImportPlan>,
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    identifier_quote: Option<&str>,
    conflict_policy: TableImportConflictPolicy,
    primary_key_columns: &[String],
    date_time_format: Option<&str>,
    hard_sql_bytes: Option<usize>,
    start_row_offset: usize,
) -> Result<Vec<ImportSqlBatch>, String> {
    if let Some(plan) = plan {
        return build_import_insert_batches_with_plan_and_identifier_quote(
            rows,
            plan,
            table,
            schema,
            db_type,
            kingbase_oracle_mode,
            identifier_quote,
            conflict_policy,
            primary_key_columns,
            date_time_format,
            hard_sql_bytes,
            start_row_offset,
        );
    }
    if *db_type == DatabaseType::CloudflareD1 && conflict_policy != TableImportConflictPolicy::UpdateExisting {
        return crate::db::cloudflare_d1::build_import_insert_batches(
            rows,
            columns,
            mappings,
            target_column_types,
            table,
            schema,
            rows.len().max(1),
            start_row_offset,
        );
    }
    let plan = compile_import_plan(columns, mappings, target_column_types)?;
    build_import_insert_batches_with_plan_and_identifier_quote(
        rows,
        &plan,
        table,
        schema,
        db_type,
        kingbase_oracle_mode,
        identifier_quote,
        conflict_policy,
        primary_key_columns,
        date_time_format,
        hard_sql_bytes,
        start_row_offset,
    )
}

fn effective_import_batch_size(db_type: &DatabaseType, requested: usize) -> usize {
    // Some backends impose stricter limits than the UI batch setting; clamp here so every
    // import path, including streaming producers, uses the same safe value.
    let max_rows = match db_type {
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle => MAX_ORACLE_IMPORT_BATCH_ROWS,
        DatabaseType::Iris => 1,
        // HANA does not accept `INSERT ... VALUES (...), (...)`, so the SQL
        // generator still emits one row per statement. The JDBC prepared
        // batch path submits the caller's requested number of single-row
        // statements at once.
        DatabaseType::SapHana => usize::MAX,
        DatabaseType::Oscar => 1,
        DatabaseType::CloudflareD1 | DatabaseType::Transwarp => 100,
        DatabaseType::SqlServer => 1000,
        DatabaseType::Sqlite => SQLITE_APPEND_COMMIT_ROWS,
        _ => usize::MAX,
    };
    requested.max(1).min(max_rows)
}

fn default_import_batch_size(db_type: &DatabaseType, profile: Option<&str>) -> usize {
    // Other products (e.g. TiDB and Doris) also use the native MySQL driver.
    let profile = profile.unwrap_or_default().trim();
    match db_type {
        DatabaseType::Mysql
            if ["", "mysql", "mariadb", "oceanbase"].iter().any(|name| profile.eq_ignore_ascii_case(name)) =>
        {
            10_000
        }
        DatabaseType::SapHana => 10_000,
        // COPY accumulates across source batches using its own byte and row limits.
        DatabaseType::Postgres => 5_000,
        _ => DEFAULT_BATCH_SIZE,
    }
}

fn normalize_import_temporal_value_cow<'a>(
    value: &'a serde_json::Value,
    data_type: Option<&str>,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
) -> Cow<'a, serde_json::Value> {
    let date_type_preserves_time = (matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle)
        || (*db_type == DatabaseType::Kingbase && kingbase_oracle_mode))
        && data_type.is_some_and(|data_type| data_type.trim().eq_ignore_ascii_case("date"));
    crate::temporal_format::normalize_temporal_import_value_cow(
        value,
        if date_type_preserves_time { Some("datetime") } else { data_type },
        date_time_format,
    )
}

/// Lowercases a target column type and strips ClickHouse `Nullable(...)` / `LowCardinality(...)`
/// wrappers so classifiers see the underlying type.
fn unwrapped_import_target_type(data_type: &str) -> String {
    let mut lower = data_type.trim().trim_matches('"').to_ascii_lowercase();
    loop {
        let unwrapped = ["nullable", "lowcardinality"].iter().find_map(|wrapper| {
            lower
                .strip_prefix(&format!("{wrapper}("))
                .and_then(|inner| inner.strip_suffix(')'))
                .map(|inner| inner.trim().to_string())
        });
        match unwrapped {
            Some(inner) => lower = inner,
            None => break,
        }
    }
    lower
}

fn is_textual_import_target_type(data_type: &str) -> bool {
    let lower = unwrapped_import_target_type(data_type);
    if lower == "long raw" || lower.starts_with("long raw(") {
        return false;
    }
    let base = lower.split(['(', ':', ' ']).next().unwrap_or("").trim();
    matches!(
        base,
        "char"
            | "character"
            | "varchar"
            | "varchar2"
            | "nvarchar"
            | "nvarchar2"
            | "nchar"
            | "string"
            | "fixedstring"
            | "sysname"
            | "long"
            | "text"
            | "tinytext"
            | "mediumtext"
            | "longtext"
            | "ntext"
            | "clob"
            | "nclob"
            | "enum"
            | "set"
    ) || lower.starts_with("character varying")
}

fn textual_source_columns_for_import(
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
) -> HashSet<String> {
    mappings
        .iter()
        .filter(|mapping| mapping.generator.is_none())
        .filter(|mapping| {
            target_column_types
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(&mapping.target_column))
                .map(|(_, data_type)| data_type.as_str())
                .or(mapping.target_data_type.as_deref())
                .is_some_and(is_textual_import_target_type)
        })
        .map(|mapping| mapping.source_column.clone())
        .collect()
}

/// On strongly typed targets numeric and temporal columns have no empty-string value: PostgreSQL and strict MySQL
/// reject `''`, and SQL Server silently stores `0` for numeric columns. Delimited imports keep
/// empty fields as `""` by default (only `\N` means NULL), so an empty cell bound for one
/// of these columns is written as NULL instead (#17222). Whitespace-only strings count as empty
/// here as well: Excel cells "cleared" with a space arrive as `" "`, which strict MySQL/MariaDB
/// rejects with `ERROR 1366: Incorrect integer value: ' '`. Text columns keep the string.
fn is_empty_string_for_non_text_target(
    value: &serde_json::Value,
    data_type: Option<&str>,
    db_type: &DatabaseType,
) -> bool {
    // SQLite affinity permits empty text even in INTEGER/DATE columns. Preserve
    // the source's distinction between empty text and an explicit NULL.
    value.as_str().is_some_and(|value| value.trim().is_empty())
        && sql_import_dialect_family(*db_type) != SqlImportDialectFamily::Sqlite
        && data_type.is_some_and(is_numeric_or_temporal_import_target_type)
}

/// Covers the numeric and temporal spellings of the supported dialects, including the types
/// this importer creates itself (`DATETIME2`, ClickHouse `Int64`/`Float64`/`DateTime64`).
fn is_numeric_or_temporal_import_target_type(data_type: &str) -> bool {
    let lower = unwrapped_import_target_type(data_type);
    let base = lower.split(['(', ' ', '\t', '\n']).next().unwrap_or("");
    let sized = |prefix: &str| {
        base.strip_prefix(prefix).is_some_and(|bits| !bits.is_empty() && bits.bytes().all(|byte| byte.is_ascii_digit()))
    };
    matches!(
        base,
        "smallint"
            | "integer"
            | "int"
            | "bigint"
            | "tinyint"
            | "mediumint"
            | "numeric"
            | "decimal"
            | "dec"
            | "number"
            | "real"
            | "float"
            | "double"
            | "binary_float"
            | "binary_double"
            | "money"
            | "smallmoney"
            | "date"
            | "date32"
            | "time"
            | "timetz"
            | "datetime"
            | "datetime2"
            | "smalldatetime"
            | "datetimeoffset"
            | "datetime64"
            | "timestamptz"
            | "year"
            | "interval"
    ) || base.starts_with("timestamp")
        || sized("int")
        || sized("uint")
        || sized("float")
        || sized("decimal")
}

fn normalize_import_value_cow<'a>(
    value: &'a serde_json::Value,
    data_type: Option<&str>,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
) -> Cow<'a, serde_json::Value> {
    if is_empty_string_for_non_text_target(value, data_type, db_type) {
        return Cow::Owned(serde_json::Value::Null);
    }
    let normalized =
        normalize_import_temporal_value_cow(value, data_type, db_type, kingbase_oracle_mode, date_time_format);
    // Strip validated thousands separators before integer canonicalization so "1,234.00"
    // still collapses to a plain integer literal for integer targets.
    let thousands_canonical =
        normalized.as_str().and_then(|value| normalize_thousands_numeric_literal(value, data_type));
    if let Some(integer_text) = thousands_canonical
        .as_deref()
        .or_else(|| normalized.as_str())
        .and_then(|value| normalize_integer_literal(value, db_type, data_type))
        .and_then(|value| value.parse::<i64>().ok())
    {
        // Normalize before both INSERT and COPY paths; COPY does not pass through SQL literal escaping.
        return Cow::Owned(serde_json::Value::Number(integer_text.into()));
    }
    if let Some(number) = normalized.as_number() {
        if let Some(integer_text) = normalize_integer_literal(&number.to_string(), db_type, data_type)
            .and_then(|value| value.parse::<i64>().ok())
        {
            return Cow::Owned(serde_json::Value::Number(integer_text.into()));
        }
    }
    if let Some(canonical) = thousands_canonical {
        return Cow::Owned(serde_json::Value::String(canonical));
    }
    normalized
}

fn normalize_import_value(
    value: &serde_json::Value,
    data_type: Option<&str>,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    date_time_format: Option<&str>,
) -> serde_json::Value {
    normalize_import_value_cow(value, data_type, db_type, kingbase_oracle_mode, date_time_format).into_owned()
}

pub fn build_import_insert_batches(
    data: &ParsedImportFile,
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    batch_size: usize,
) -> Result<Vec<ImportSqlBatch>, String> {
    build_import_insert_batches_with_format(
        data,
        mappings,
        target_column_types,
        table,
        schema,
        db_type,
        false,
        batch_size,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_import_insert_batches_with_format(
    data: &ParsedImportFile,
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    batch_size: usize,
    date_time_format: Option<&str>,
) -> Result<Vec<ImportSqlBatch>, String> {
    if *db_type == DatabaseType::CloudflareD1 {
        return crate::db::cloudflare_d1::build_import_insert_batches(
            &data.rows,
            &data.columns,
            mappings,
            target_column_types,
            table,
            schema,
            effective_import_batch_size(db_type, batch_size),
            0,
        );
    }
    let plan =
        compile_import_plan(&data.columns, mappings, target_column_types)?.with_sql_hex_literals(data.sql_hex_literals);
    let batch_size = effective_import_batch_size(db_type, batch_size);
    let mut batches = Vec::new();
    let mut start_row_offset = 0usize;
    for rows in data.rows.chunks(batch_size) {
        batches.extend(build_import_insert_batches_with_plan(
            rows,
            &plan,
            table,
            schema,
            db_type,
            kingbase_oracle_mode,
            TableImportConflictPolicy::Error,
            &[],
            date_time_format,
            None,
            start_row_offset,
        )?);
        start_row_offset += rows.len();
    }
    Ok(batches)
}

pub fn truncate_sql(table: &str, schema: &str, db_type: &DatabaseType) -> String {
    import_truncate_sql(table, schema, db_type, None)
}

fn import_truncate_sql(table: &str, schema: &str, db_type: &DatabaseType, identifier_quote: Option<&str>) -> String {
    // Only native openGauss (or Postgres profiled as openGauss) uses a database-specific
    // quote here. Keep the JDBC standalone truncate guard documented in jdbc_import_identifier_quote.
    let full_table =
        if matches!(db_type, DatabaseType::OpenGauss | DatabaseType::Postgres) && identifier_quote.is_some() {
            crate::transfer::qualified_table_with_explicit_quote(table, schema, db_type, None, identifier_quote)
        } else {
            qualified_table(table, schema, db_type, None)
        };
    match db_type {
        DatabaseType::Sqlite | DatabaseType::CloudflareD1 => format!("DELETE FROM {full_table}"),
        // Db2 requires IMMEDIATE for row-organized tables (the default); the bare form is a
        // syntax error (SQLSTATE 42601 / SQLCODE=-104). The import truncate always runs as
        // its own statement, so the "must be the first statement in a transaction" rule holds.
        DatabaseType::Db2 => format!("TRUNCATE TABLE {full_table} IMMEDIATE"),
        _ => format!("TRUNCATE TABLE {full_table}"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImportInferredType {
    Boolean,
    Integer,
    Decimal,
    Date,
    Timestamp,
    Json,
    Binary,
    Text,
}

fn merge_inferred_type(current: Option<ImportInferredType>, next: ImportInferredType) -> ImportInferredType {
    let Some(current) = current else {
        return next;
    };
    if current == next {
        return current;
    }
    match (current, next) {
        (ImportInferredType::Text, _) | (_, ImportInferredType::Text) => ImportInferredType::Text,
        (ImportInferredType::Integer, ImportInferredType::Decimal)
        | (ImportInferredType::Decimal, ImportInferredType::Integer) => ImportInferredType::Decimal,
        (ImportInferredType::Date, ImportInferredType::Timestamp)
        | (ImportInferredType::Timestamp, ImportInferredType::Date) => ImportInferredType::Timestamp,
        _ => ImportInferredType::Text,
    }
}

fn has_numeric_leading_zero(value: &str) -> bool {
    let unsigned = value.trim_start_matches(['+', '-']);
    let bytes = unsigned.as_bytes();
    bytes.len() > 1 && bytes[0] == b'0' && bytes[1].is_ascii_digit()
}

fn is_likely_date(value: &str) -> bool {
    let value = crate::temporal_format::strip_csv_force_text_wrapper(value);
    ["%Y-%m-%d", "%Y/%m/%d"].iter().any(|format| NaiveDate::parse_from_str(value, format).is_ok())
}

fn is_likely_timestamp(value: &str) -> bool {
    let value = crate::temporal_format::strip_csv_force_text_wrapper(value);
    if DateTime::parse_from_rfc3339(value).is_ok() {
        return true;
    }
    ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f", "%Y/%m/%d %H:%M:%S%.f", "%Y/%m/%dT%H:%M:%S%.f"]
        .iter()
        .any(|format| NaiveDateTime::parse_from_str(value, format).is_ok())
}

fn infer_string_type(value: &str) -> ImportInferredType {
    let value = value.trim();
    if value.is_empty() {
        return ImportInferredType::Text;
    }
    if is_likely_timestamp(value) {
        return ImportInferredType::Timestamp;
    }
    if is_likely_date(value) {
        return ImportInferredType::Date;
    }
    if !has_numeric_leading_zero(value) {
        if value.parse::<i64>().is_ok() || value.parse::<u64>().is_ok() {
            return ImportInferredType::Integer;
        }
        if (value.contains('.') || value.contains('e') || value.contains('E'))
            && value.parse::<f64>().is_ok_and(|number| number.is_finite())
        {
            return ImportInferredType::Decimal;
        }
    }
    ImportInferredType::Text
}

fn infer_value_type(value: &serde_json::Value) -> Option<ImportInferredType> {
    if sql_import_is_current_timestamp_value(value) {
        return Some(ImportInferredType::Timestamp);
    }
    match value {
        serde_json::Value::Null => None,
        serde_json::Value::Bool(_) => Some(ImportInferredType::Boolean),
        serde_json::Value::Number(number) => {
            if number.is_i64() || number.is_u64() {
                Some(ImportInferredType::Integer)
            } else {
                Some(ImportInferredType::Decimal)
            }
        }
        serde_json::Value::String(value) => Some(infer_string_type(value)),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => Some(ImportInferredType::Json),
    }
}

fn infer_column_type(
    rows: &[Vec<serde_json::Value>],
    source_index: usize,
    sql_hex_literals: bool,
) -> ImportInferredType {
    let mut inferred = None;
    for value in rows.iter().filter_map(|row| row.get(source_index)) {
        // 二进制列可以保存文本（转储常把空 BLOB 写成 ''），反过来则会损坏数据，因此二进制优先。
        if sql_hex_literals && sql_import_hex_literal_marker(value).is_some() {
            return ImportInferredType::Binary;
        }
        if inferred == Some(ImportInferredType::Text) {
            continue;
        }
        if let Some(value_type) = infer_value_type(value) {
            inferred = Some(merge_inferred_type(inferred, value_type));
        }
    }
    inferred.unwrap_or(ImportInferredType::Text)
}

/// 只有 [`sql_import_supports_hex_literals`] 接受的目标会产生二进制标记，其它数据库不会走到这里。
fn binary_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::StarRocks => "VARBINARY",
        _ => "LONGBLOB",
    }
}

fn text_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::SqlServer => "NVARCHAR(MAX)",
        DatabaseType::SapHana => "NCLOB",
        DatabaseType::Oracle
        | DatabaseType::OceanbaseOracle
        | DatabaseType::Dameng
        | DatabaseType::Db2
        | DatabaseType::Oscar => "CLOB",
        DatabaseType::ClickHouse => "String",
        DatabaseType::Hive
        | DatabaseType::Transwarp
        | DatabaseType::Kyuubi
        | DatabaseType::Trino
        | DatabaseType::PrestoSql
        | DatabaseType::Databricks => "STRING",
        _ => "TEXT",
    }
}

fn integer_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => "INTEGER",
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => "NUMBER(19)",
        DatabaseType::ClickHouse => "Int64",
        _ => "BIGINT",
    }
}

fn decimal_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Postgres
        | DatabaseType::Gaussdb
        | DatabaseType::OpenGauss
        | DatabaseType::Redshift
        | DatabaseType::Kingbase
        | DatabaseType::Highgo
        | DatabaseType::Uxdb
        | DatabaseType::Kwdb
        | DatabaseType::Vastbase => "DOUBLE PRECISION",
        DatabaseType::SqlServer => "FLOAT",
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => "REAL",
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => "BINARY_DOUBLE",
        DatabaseType::ClickHouse => "Float64",
        _ => "DOUBLE",
    }
}

fn boolean_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Mysql
        | DatabaseType::Doris
        | DatabaseType::StarRocks
        | DatabaseType::Goldendb
        | DatabaseType::Sundb
        | DatabaseType::Databend => "TINYINT(1)",
        DatabaseType::SqlServer => "BIT",
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => "INTEGER",
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => "NUMBER(1)",
        DatabaseType::ClickHouse => "UInt8",
        _ => "BOOLEAN",
    }
}

fn date_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => "TEXT",
        DatabaseType::ClickHouse => "Date",
        _ => "DATE",
    }
}

fn timestamp_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Mysql
        | DatabaseType::Doris
        | DatabaseType::StarRocks
        | DatabaseType::Goldendb
        | DatabaseType::Sundb
        | DatabaseType::Databend => "DATETIME",
        DatabaseType::SqlServer => "DATETIME2",
        DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1 => "TEXT",
        DatabaseType::ClickHouse => "DateTime64",
        _ => "TIMESTAMP",
    }
}

fn json_data_type(db_type: &DatabaseType) -> &'static str {
    match db_type {
        DatabaseType::Postgres
        | DatabaseType::Gaussdb
        | DatabaseType::OpenGauss
        | DatabaseType::Kingbase
        | DatabaseType::Highgo
        | DatabaseType::Uxdb
        | DatabaseType::Kwdb
        | DatabaseType::Vastbase => "JSONB",
        DatabaseType::Mysql | DatabaseType::Databend => "JSON",
        _ => text_data_type(db_type),
    }
}

fn import_data_type(inferred_type: ImportInferredType, db_type: &DatabaseType) -> String {
    match inferred_type {
        ImportInferredType::Boolean => boolean_data_type(db_type),
        ImportInferredType::Integer => integer_data_type(db_type),
        ImportInferredType::Decimal => decimal_data_type(db_type),
        ImportInferredType::Date => date_data_type(db_type),
        ImportInferredType::Timestamp => timestamp_data_type(db_type),
        ImportInferredType::Json => json_data_type(db_type),
        ImportInferredType::Binary => binary_data_type(db_type),
        ImportInferredType::Text => text_data_type(db_type),
    }
    .to_string()
}

fn normalize_import_target_data_type(
    mapping: &TableImportColumnMapping,
    db_type: &DatabaseType,
) -> Result<Option<String>, String> {
    let Some(raw_data_type) = mapping.target_data_type.as_deref() else {
        return Ok(None);
    };
    let data_type = raw_data_type.trim();
    if data_type.is_empty() {
        return Err(format!("Target data type cannot be empty: {}", mapping.target_column));
    }
    validate_import_target_data_type(data_type)?;
    Ok(Some(with_default_length_if_required(data_type, db_type)))
}

/// MySQL and its wire-compatible engines reject a bare `VARCHAR`/`CHAR` column
/// (`ERROR 1064: You have an error in your SQL syntax`) -- unlike PostgreSQL,
/// where an unparameterized `VARCHAR` is valid and means "unlimited". The
/// import type picker offers these bare names as options (shared with the
/// table structure editor, which pairs them with a separate length field the
/// import dialog doesn't have), so a user selecting "VARCHAR" here sends a
/// type MySQL cannot create a table with. See #7302.
fn with_default_length_if_required(data_type: &str, db_type: &DatabaseType) -> String {
    let requires_length = matches!(
        db_type,
        DatabaseType::Mysql
            | DatabaseType::Doris
            | DatabaseType::StarRocks
            | DatabaseType::Goldendb
            | DatabaseType::Sundb
    );
    if requires_length && matches!(data_type.to_ascii_uppercase().as_str(), "VARCHAR" | "CHAR") {
        return format!("{data_type}(255)");
    }
    data_type.to_string()
}

fn validate_import_target_data_type(data_type: &str) -> Result<(), String> {
    let lowered = data_type.to_ascii_lowercase();
    if data_type.contains(';')
        || lowered.contains("--")
        || lowered.contains("/*")
        || lowered.contains("*/")
        || data_type.chars().any(char::is_control)
    {
        return Err(format!("Unsupported target data type syntax: {data_type}"));
    }

    // A user-entered type is a DDL fragment, so keep it constrained to one type
    // expression and reject separators that could add another column or clause.
    let mut paren_depth = 0usize;
    for ch in data_type.chars() {
        match ch {
            '(' => paren_depth += 1,
            ')' => {
                paren_depth = paren_depth
                    .checked_sub(1)
                    .ok_or_else(|| format!("Unsupported target data type syntax: {data_type}"))?;
            }
            ',' if paren_depth == 0 => {
                return Err(format!("Unsupported target data type syntax: {data_type}"));
            }
            _ => {}
        }
    }
    if paren_depth != 0 {
        return Err(format!("Unsupported target data type syntax: {data_type}"));
    }
    Ok(())
}

pub fn build_import_create_table_plan(
    data: &ParsedImportFile,
    mappings: &[TableImportColumnMapping],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
) -> Result<ImportCreateTablePlan, String> {
    build_import_create_table_plan_with_identifier_quote(data, mappings, table, schema, db_type, None)
}

fn build_import_create_table_plan_with_identifier_quote(
    data: &ParsedImportFile,
    mappings: &[TableImportColumnMapping],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> Result<ImportCreateTablePlan, String> {
    if table.trim().is_empty() {
        return Err("Target table name is required".to_string());
    }
    let mapped = mapping_indexes_with_mappings(&data.columns, mappings)?;
    let mut columns = Vec::with_capacity(mapped.len());
    for (source_index, mapping) in mapped {
        let data_type = match normalize_import_target_data_type(mapping, db_type)? {
            Some(data_type) => data_type,
            None => {
                let inferred_type = match source_index {
                    Some(idx) => infer_column_type(&data.rows, idx, data.sql_hex_literals),
                    None => match mapping.generator.as_deref().and_then(TableImportGenerator::parse) {
                        Some(TableImportGenerator::Uuid | TableImportGenerator::UuidSimple) => ImportInferredType::Text,
                        Some(TableImportGenerator::CurrentTimestamp) => ImportInferredType::Timestamp,
                        Some(TableImportGenerator::CurrentDate) => ImportInferredType::Date,
                        Some(TableImportGenerator::Sequence) => ImportInferredType::Integer,
                        Some(TableImportGenerator::Fixed(value)) => {
                            if value.trim().parse::<i64>().is_ok() {
                                ImportInferredType::Integer
                            } else {
                                ImportInferredType::Text
                            }
                        }
                        None => ImportInferredType::Text,
                    },
                };
                import_data_type(inferred_type, db_type)
            }
        };
        columns.push(ImportCreateTableColumn { name: mapping.target_column.clone(), data_type });
    }
    if columns.is_empty() {
        return Err("No columns mapped for import".to_string());
    }

    let full_table = crate::data::transfer::qualified_table_with_explicit_quote(
        table.trim(),
        schema,
        db_type,
        None,
        identifier_quote,
    );
    let column_sql = columns
        .iter()
        .map(|column| {
            format!(
                "{} {}",
                crate::data::transfer::quote_identifier_with_explicit_quote(&column.name, db_type, identifier_quote),
                column.data_type
            )
        })
        .collect::<Vec<_>>()
        .join(",\n  ");
    let engine_clause =
        if matches!(db_type, DatabaseType::ClickHouse) { " ENGINE = MergeTree() ORDER BY tuple()" } else { "" };
    Ok(ImportCreateTablePlan { sql: format!("CREATE TABLE {full_table} (\n  {column_sql}\n){engine_clause}"), columns })
}

/// A generic JDBC connection can reach any engine, so the static `Jdbc` mapping (ANSI double
/// quotes) breaks write SQL on MySQL-family servers, where a double quote starts a string literal.
/// The JDBC plugin does not report an identifier quote, so this recognises the MySQL family from
/// the same connection fields the frontend's `inferJdbcDialect` reads. That inference is also what
/// offers table import for these connections in the first place.
///
/// NOTE: `TRUNCATE` deliberately keeps the static quoting. Generic JDBC truncates in a separate
/// statement and then writes the batches in a transaction the JDBC plugin cannot open, so a
/// MySQL-valid `TRUNCATE` would empty the table before the import fails.
fn jdbc_import_identifier_quote(config: &ConnectionConfig) -> Option<&'static str> {
    if config.db_type != DatabaseType::Jdbc {
        return None;
    }
    let info = config.database_info.as_ref();
    let haystack = [
        config.driver_profile.as_deref(),
        config.driver_label.as_deref(),
        config.connection_string.as_deref(),
        config.jdbc_driver_class.as_deref(),
        info.and_then(|info| info.product_name.as_deref()),
        info.and_then(|info| info.server_comment.as_deref()),
        info.and_then(|info| info.driver_name.as_deref()),
    ]
    .into_iter()
    .flatten()
    .chain(config.jdbc_driver_paths.iter().map(String::as_str))
    .collect::<Vec<_>>()
    .join("\n")
    .to_ascii_lowercase();
    // `inferJdbcDialect` checks Phoenix before MySQL and keeps it on generic JDBC SQL.
    if haystack.contains("phoenix") {
        return None;
    }
    (haystack.contains("mysql") || haystack.contains("mariadb")).then_some("`")
}

async fn opengauss_import_identifier_quote(
    state: &AppState,
    connection_id: &str,
    pool_key: &str,
    db_type: &DatabaseType,
) -> Result<String, String> {
    crate::transfer::opengauss_pool_identifier_quote(state, connection_id, pool_key, db_type)
        .await?
        .ok_or_else(|| "Cannot resolve openGauss import target pool".to_string())
}

pub async fn preview_table_import_create_sql(
    state: &AppState,
    request: TableImportCreateTablePreviewRequest,
) -> Result<String, String> {
    let db_type = crate::transfer::get_db_type(state, &request.connection_id).await?;
    // The wizard requires explicit target types before review. No source rows
    // are needed to generate the same DDL the import will execute.
    for mapping in &request.mappings {
        if mapping.target_data_type.is_none() {
            return Err(format!("Target data type cannot be empty: {}", mapping.target_column));
        }
    }
    let identifier_quote = if crate::transfer::is_opengauss_quote_target(state, &request.connection_id, &db_type).await
    {
        // The wizard may target a database with a different compatibility mode.
        let database = request.database.as_deref().filter(|name| !name.trim().is_empty());
        let pool_key = state.get_or_create_pool(&request.connection_id, database).await?;
        Some(opengauss_import_identifier_quote(state, &request.connection_id, &pool_key, &db_type).await?)
    } else {
        state.configs.read().await.get(&request.connection_id).and_then(jdbc_import_identifier_quote).map(str::to_owned)
    };
    let sample = ParsedImportFile {
        columns: request.source_columns,
        rows: Vec::new(),
        total_rows: 0,
        sql_hex_literals: false,
        effective_encoding: None,
    };
    build_import_create_table_plan_with_identifier_quote(
        &sample,
        &request.mappings,
        &request.table,
        &request.schema,
        &db_type,
        identifier_quote.as_deref(),
    )
    .map(|plan| plan.sql)
}

fn import_error_message(request: &TableImportRequest, rows_imported: usize, error: impl AsRef<str>) -> String {
    format!("Import into table '{}' failed after {} imported rows: {}", request.table, rows_imported, error.as_ref())
}

/// A standalone truncate (continue-on-error, or an engine whose truncate cannot join the
/// chunk transaction) commits before any row is written, so a later fatal error cannot roll
/// it back and the target table stays emptied. The terminal error must say so explicitly.
fn append_truncate_note(message: String, table_truncated: bool) -> String {
    if table_truncated {
        format!("{message}; the table was already truncated before the failure")
    } else {
        message
    }
}

fn import_progress(
    import_id: &str,
    status: TableImportStatus,
    rows_imported: usize,
    total_rows: usize,
    started_at: Instant,
    error: Option<String>,
) -> TableImportProgress {
    let phase = match status {
        TableImportStatus::Running => TableImportPhase::Writing,
        TableImportStatus::Done | TableImportStatus::Error | TableImportStatus::Cancelled => TableImportPhase::Done,
    };
    import_progress_with_details(import_id, status, phase, rows_imported, total_rows, true, 0, 0, started_at, error)
}

#[allow(clippy::too_many_arguments)]
fn import_progress_with_details(
    import_id: &str,
    status: TableImportStatus,
    phase: TableImportPhase,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    bytes_read: u64,
    total_bytes: u64,
    started_at: Instant,
    error: Option<String>,
) -> TableImportProgress {
    TableImportProgress {
        import_id: import_id.to_string(),
        status,
        phase,
        rows_imported,
        total_rows,
        total_rows_exact,
        bytes_read,
        total_bytes,
        elapsed_ms: started_at.elapsed().as_millis(),
        error,
        rows_failed: 0,
        failures: Vec::new(),
        failures_truncated: false,
    }
}

/// Attaches the accumulated failed-row report to a terminal progress event.
fn with_import_failures(mut progress: TableImportProgress, sink: &ImportFailureSink) -> TableImportProgress {
    progress.rows_failed = sink.failed;
    progress.failures = sink.failures.clone();
    progress.failures_truncated = sink.failures_truncated();
    progress
}

#[cfg(test)]
fn import_summary(import_id: &str, rows_imported: usize, total_rows: usize, started_at: Instant) -> TableImportSummary {
    import_summary_with_failures(import_id, rows_imported, total_rows, started_at, &ImportFailureSink::default())
}

fn import_summary_with_failures(
    import_id: &str,
    rows_imported: usize,
    total_rows: usize,
    started_at: Instant,
    sink: &ImportFailureSink,
) -> TableImportSummary {
    TableImportSummary {
        import_id: import_id.to_string(),
        rows_imported,
        total_rows,
        elapsed_ms: started_at.elapsed().as_millis(),
        rows_failed: sink.failed,
        failures: sink.failures.clone(),
        failures_truncated: sink.failures_truncated(),
    }
}

async fn execute_import_statement(
    state: &AppState,
    pool_key: &str,
    sql: &str,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<crate::db::QueryResult, String> {
    let started_at = Instant::now();
    let result = execute_on_pool(state, pool_key, sql).await;
    *db_write_ms += started_at.elapsed().as_millis();
    *statement_count += 1;
    result
}

enum HanaImportParameter {
    Text,
    Temporal(&'static str),
    Number,
    Boolean,
}

impl HanaImportParameter {
    fn for_column(data_type: &str) -> Option<Self> {
        let base = data_type.trim().split(['(', ' ', '\t', '\n']).next()?.to_ascii_uppercase();
        match base.as_str() {
            "CHAR" | "NCHAR" | "VARCHAR" | "NVARCHAR" | "ALPHANUM" | "SHORTTEXT" | "TEXT" | "CLOB" | "NCLOB" => {
                Some(Self::Text)
            }
            // With bare placeholders ngdbc silently rolls invalid dates forward
            // (e.g. February 30). Let HANA parse the text as it does for SQL literals.
            "DATE" => Some(Self::Temporal("TO_DATE(?)")),
            "TIME" => Some(Self::Temporal("TO_TIME(?)")),
            "SECONDDATE" => Some(Self::Temporal("TO_SECONDDATE(?)")),
            "TIMESTAMP" => Some(Self::Temporal("TO_TIMESTAMP(?)")),
            "TINYINT" | "SMALLINT" | "INTEGER" | "BIGINT" | "DECIMAL" | "NUMERIC" | "REAL" | "DOUBLE" | "FLOAT" => {
                Some(Self::Number)
            }
            "BOOLEAN" => Some(Self::Boolean),
            _ => None,
        }
    }

    fn placeholder(&self) -> &'static str {
        match self {
            Self::Temporal(expression) => expression,
            _ => "?",
        }
    }

    fn accepts(&self, value: &serde_json::Value) -> bool {
        value.is_null()
            || match self {
                Self::Text | Self::Temporal(_) => value.is_string(),
                Self::Number => value.is_number() || value.is_string(),
                Self::Boolean => value.is_boolean(),
            }
    }
}

fn hana_parameterized_import_statements(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    table: &str,
    schema: &str,
    date_time_format: Option<&str>,
) -> Option<Vec<dbx_types::types::BlobBoundStatement>> {
    if rows.is_empty()
        || plan.target_columns.is_empty()
        || plan.column_types.len() != plan.target_columns.len()
        || plan.column_sources.len() != plan.target_columns.len()
    {
        return None;
    }
    let mut bindings = Vec::with_capacity(plan.target_columns.len());
    for (source, data_type) in plan.column_sources.iter().zip(&plan.column_types) {
        let ImportColumnSource::SourceIndex(index) = source else { return None };
        let data_type = data_type.as_deref()?;
        bindings.push((*index, data_type, HanaImportParameter::for_column(data_type)?));
    }
    let db_type = &DatabaseType::SapHana;
    let table_sql = qualified_table(table, schema, db_type, None);
    let columns = plan
        .target_columns
        .iter()
        .map(|column| format!("\"{}\"", column.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = bindings.iter().map(|(_, _, binding)| binding.placeholder()).collect::<Vec<_>>().join(", ");
    let sql = format!("INSERT INTO {table_sql} ({columns}) VALUES ({placeholders})");
    let mut result = Vec::with_capacity(rows.len());
    for row in rows {
        let mut parameters = Vec::with_capacity(bindings.len());
        for (index, data_type, binding) in &bindings {
            let raw = row.get(*index).unwrap_or(&serde_json::Value::Null);
            let value = match binding {
                // Text is already in its final form, including empty strings and leading zeros.
                HanaImportParameter::Text => Cow::Borrowed(raw),
                _ => normalize_import_value_cow(raw, Some(data_type), db_type, false, date_time_format),
            };
            // SQL expressions are represented by objects and must stay on the SQL path.
            if !binding.accepts(&value) {
                return None;
            }
            parameters.push(value.into_owned());
        }
        result.push(dbx_types::types::BlobBoundStatement {
            preview_sql: sql.clone(),
            sql: sql.clone(),
            parameters,
            blob_parameters: Vec::new(),
        });
    }
    Some(result)
}

async fn execute_hana_prepared_import_batch(
    state: &AppState,
    pool_key: &str,
    database: &str,
    schema: &str,
    statements: &[dbx_types::types::BlobBoundStatement],
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<crate::db::QueryResult, String> {
    let client = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Agent(client)) => client.clone(),
            _ => return Err("HANA import requires an Agent-backed JDBC connection".to_string()),
        }
    };
    let read_only_sql = statements
        .first()
        .map(|statement| statement.sql.as_str())
        .ok_or_else(|| "HANA prepared import received an empty batch".to_string())?;
    crate::query::check_read_only_for_connection(state, pool_key, read_only_sql).await?;
    let timeout = crate::query::configured_operation_budget_for_pool_key(state, pool_key).await.query_timeout;
    let started_at = Instant::now();
    let previews = statements.iter().map(|statement| statement.preview_sql.clone()).collect::<Vec<_>>();
    let result = {
        let mut client = client.lock().await;
        client
            .execute_blob_bound_typed::<crate::db::QueryResult>(
                (!database.trim().is_empty()).then_some(database),
                &previews,
                statements,
                (!schema.trim().is_empty()).then_some(schema),
                false,
                timeout,
            )
            .await
    };
    *db_write_ms += started_at.elapsed().as_millis();
    *statement_count += statements.len();
    match result {
        Ok(result) => Ok(result),
        Err(error) => {
            crate::query::discard_agent_pool_after_typed_error(
                state,
                pool_key,
                &client,
                &error,
                crate::agent_recovery::RecoveryScope::UserOperation,
            )
            .await;
            Err(error.into_legacy_string())
        }
    }
}

fn postgres_copy_text_value(value: &serde_json::Value) -> Result<String, String> {
    let raw = match value {
        serde_json::Value::Null => return Ok("\\N".to_string()),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
            return Err("PostgreSQL COPY fast path does not support structured values".to_string())
        }
    };
    if raw.contains('\0') {
        return Err("PostgreSQL COPY text format does not support NUL bytes".to_string());
    }
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '\t' => escaped.push_str("\\t"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\u{0008}' => escaped.push_str("\\b"),
            '\u{000C}' => escaped.push_str("\\f"),
            '\u{000B}' => escaped.push_str("\\v"),
            _ => escaped.push(ch),
        }
    }
    Ok(escaped)
}

fn postgres_copy_compatible_column_type(data_type: Option<&str>) -> bool {
    let Some(data_type) = data_type else {
        return true;
    };
    let base = data_type.trim().to_ascii_lowercase();
    !base.starts_with("bytea") && !base.starts_with("bit") && !base.starts_with("varbit")
}

#[derive(Debug)]
struct PostgresCopyBatch {
    sql: String,
    data: Vec<u8>,
    row_count: usize,
}

#[derive(Debug)]
struct PostgresCopyAccumulator {
    sql: String,
    data: Vec<u8>,
    row_count: usize,
    target_bytes: usize,
    max_rows: usize,
}

impl PostgresCopyAccumulator {
    fn new(sql: String) -> Self {
        Self::with_limits(sql, POSTGRES_COPY_TARGET_BYTES, POSTGRES_COPY_MAX_ROWS)
    }

    fn with_limits(sql: String, target_bytes: usize, max_rows: usize) -> Self {
        Self {
            sql,
            data: Vec::with_capacity(target_bytes.min(1024 * 1024)),
            row_count: 0,
            target_bytes: target_bytes.max(1),
            max_rows: max_rows.max(1),
        }
    }

    fn should_flush_before(&self, next_row_bytes: usize) -> bool {
        !self.is_empty()
            && (self.data.len().saturating_add(next_row_bytes) > self.target_bytes
                || self.row_count.saturating_add(1) > self.max_rows)
    }

    fn append_row(&mut self, row: &[u8]) {
        self.data.extend_from_slice(row);
        self.row_count += 1;
    }

    fn should_flush_after_append(&self) -> bool {
        !self.is_empty() && (self.data.len() >= self.target_bytes || self.row_count >= self.max_rows)
    }

    fn take_batch(&mut self) -> Option<PostgresCopyBatch> {
        if self.is_empty() {
            return None;
        }
        Some(PostgresCopyBatch {
            sql: self.sql.clone(),
            data: std::mem::take(&mut self.data),
            row_count: std::mem::take(&mut self.row_count),
        })
    }

    fn recycle_batch_buffer(&mut self, mut data: Vec<u8>) {
        data.clear();
        let max_reusable_capacity = self.target_bytes.saturating_mul(2);
        self.data = if data.capacity() <= max_reusable_capacity {
            data
        } else {
            Vec::with_capacity(self.target_bytes.min(1024 * 1024))
        };
    }

    fn is_empty(&self) -> bool {
        self.row_count == 0
    }

    #[cfg(test)]
    fn row_count(&self) -> usize {
        self.row_count
    }

    #[cfg(test)]
    fn data(&self) -> &[u8] {
        &self.data
    }
}

#[cfg(test)]
fn build_postgres_copy_text_batch(
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    table: &str,
    schema: &str,
    date_time_format: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    let mut data = Vec::new();
    for (row_idx, row) in rows.iter().enumerate() {
        let row_sequence = (row_idx + 1) as u64;
        data.extend_from_slice(&build_postgres_copy_text_row(row, plan, date_time_format, row_sequence)?);
    }
    Ok((postgres_copy_sql(plan, table, schema, None), data))
}

fn build_postgres_copy_text_row(
    row: &[serde_json::Value],
    plan: &CompiledImportPlan,
    date_time_format: Option<&str>,
    row_sequence: u64,
) -> Result<Vec<u8>, String> {
    let mapped_row =
        map_import_row_with_plan(row, plan, &DatabaseType::Postgres, false, date_time_format, row_sequence);
    let mut data = Vec::new();
    for (index, value) in mapped_row.iter().enumerate() {
        if index > 0 {
            data.push(b'\t');
        }
        data.extend_from_slice(postgres_copy_text_value(value)?.as_bytes());
    }
    data.push(b'\n');
    Ok(data)
}

fn postgres_copy_sql(plan: &CompiledImportPlan, table: &str, schema: &str, identifier_quote: Option<&str>) -> String {
    let table = crate::transfer::qualified_table_with_explicit_quote(
        table,
        schema,
        &DatabaseType::Postgres,
        None,
        identifier_quote,
    );
    let columns = plan
        .target_columns
        .iter()
        .map(|column| {
            crate::transfer::quote_identifier_with_explicit_quote(column, &DatabaseType::Postgres, identifier_quote)
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!("COPY {table} ({columns}) FROM STDIN WITH (FORMAT text)")
}

async fn execute_postgres_copy_batch(
    state: &AppState,
    pool_key: &str,
    sql: &str,
    data: &[u8],
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<(), String> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Err("PostgreSQL pool not found for COPY import".to_string()),
        }
    };
    let started_at = Instant::now();
    let result = crate::db::postgres::copy_in(&pool, sql, data).await;
    *db_write_ms += started_at.elapsed().as_millis();
    *statement_count += 1;
    result
}

fn postgres_copy_accumulator_for_plan(
    allowed: bool,
    plan: Option<&CompiledImportPlan>,
    table: &str,
    schema: &str,
    identifier_quote: Option<&str>,
) -> Option<PostgresCopyAccumulator> {
    let plan = plan.filter(|plan| {
        allowed && plan.column_types.iter().all(|data_type| postgres_copy_compatible_column_type(data_type.as_deref()))
    })?;
    Some(PostgresCopyAccumulator::new(postgres_copy_sql(plan, table, schema, identifier_quote)))
}

async fn flush_postgres_copy_accumulator(
    state: &AppState,
    pool_key: &str,
    accumulator: &mut PostgresCopyAccumulator,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, String> {
    let Some(batch) = accumulator.take_batch() else {
        return Ok(0);
    };
    match execute_postgres_copy_batch(state, pool_key, &batch.sql, &batch.data, db_write_ms, statement_count).await {
        Ok(()) => {
            let row_count = batch.row_count;
            accumulator.recycle_batch_buffer(batch.data);
            Ok(row_count)
        }
        Err(error) => Err(error),
    }
}

async fn flush_pending_postgres_copy(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    accumulator: &mut Option<PostgresCopyAccumulator>,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    match accumulator.as_mut() {
        Some(accumulator) if !accumulator.is_empty() => {
            ensure_import_write_allowed(import_id, is_cancelled, 0).await?;
            flush_postgres_copy_accumulator(state, pool_key, accumulator, db_write_ms, statement_count)
                .await
                .map_err(ImportRowsBatchError::before_write)
        }
        Some(_) | None => Ok(0),
    }
}

#[allow(clippy::too_many_arguments)]
async fn append_postgres_copy_rows(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    rows: &[Vec<serde_json::Value>],
    plan: &CompiledImportPlan,
    date_time_format: Option<&str>,
    accumulator: &mut PostgresCopyAccumulator,
    start_row_offset: usize,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    let mut rows_imported = 0usize;
    for (row_idx, row) in rows.iter().enumerate() {
        let row_sequence = (start_row_offset + row_idx + 1) as u64;
        let encoded = build_postgres_copy_text_row(row, plan, date_time_format, row_sequence)
            .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?;
        if accumulator.should_flush_before(encoded.len()) {
            ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
            rows_imported = rows_imported.saturating_add(
                flush_postgres_copy_accumulator(state, pool_key, accumulator, db_write_ms, statement_count)
                    .await
                    .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?,
            );
        }
        accumulator.append_row(&encoded);
        if accumulator.should_flush_after_append() {
            ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
            rows_imported = rows_imported.saturating_add(
                flush_postgres_copy_accumulator(state, pool_key, accumulator, db_write_ms, statement_count)
                    .await
                    .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?,
            );
        }
    }
    Ok(rows_imported)
}

fn postgres_copy_eligibility_sql(table: &str, schema: &str) -> String {
    let table = table.replace('\'', "''");
    let schema_filter = if schema.trim().is_empty() {
        "n.nspname = current_schema()".to_string()
    } else {
        format!("n.nspname = '{}'", schema.replace('\'', "''"))
    };
    format!(
        "SELECT NOT c.relrowsecurity AND NOT c.relhasrules AS copy_eligible \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE {schema_filter} AND c.relname = '{table}' AND c.relkind IN ('r', 'p') \
         LIMIT 1"
    )
}

async fn postgres_copy_fast_path_eligible(state: &AppState, pool_key: &str, table: &str, schema: &str) -> bool {
    let sql = postgres_copy_eligibility_sql(table, schema);
    match execute_on_pool(state, pool_key, &sql).await {
        Ok(result) => result.rows.first().and_then(|row| row.first()).is_some_and(|value| match value {
            serde_json::Value::Bool(value) => *value,
            serde_json::Value::String(value) => {
                matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "t" | "true")
            }
            serde_json::Value::Number(value) => value.as_u64() == Some(1),
            _ => false,
        }),
        Err(error) => {
            log::debug!("PostgreSQL COPY eligibility check failed; using INSERT fallback: {error}");
            false
        }
    }
}

#[derive(Debug)]
struct ImportRowsBatchError {
    rows_imported: usize,
    message: String,
    cancelled: bool,
}

impl ImportRowsBatchError {
    fn before_write(message: impl Into<String>) -> Self {
        Self::with_rows_imported(0, message)
    }

    fn with_rows_imported(rows_imported: usize, message: impl Into<String>) -> Self {
        Self { rows_imported, message: message.into(), cancelled: false }
    }

    fn cancelled(rows_imported: usize) -> Self {
        Self { rows_imported, message: "Import cancelled".to_string(), cancelled: true }
    }
}

async fn ensure_import_write_allowed(
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    rows_imported: usize,
) -> Result<(), ImportRowsBatchError> {
    if is_cancelled(import_id).await {
        Err(ImportRowsBatchError::cancelled(rows_imported))
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ImportBatchExecutionPolicy {
    transactional: bool,
    include_truncate: bool,
    allow_postgres_copy: bool,
}

#[derive(Debug)]
struct SqliteAppendTransaction {
    statements: Vec<String>,
    rows: usize,
    sql_bytes: usize,
    max_rows: usize,
    max_sql_bytes: usize,
}

impl SqliteAppendTransaction {
    fn new() -> Self {
        Self::with_limits(SQLITE_APPEND_COMMIT_ROWS, SQLITE_APPEND_COMMIT_SQL_BYTES)
    }

    fn with_limits(max_rows: usize, max_sql_bytes: usize) -> Self {
        Self {
            statements: Vec::new(),
            rows: 0,
            sql_bytes: 0,
            max_rows: max_rows.max(1),
            max_sql_bytes: max_sql_bytes.max(1),
        }
    }

    fn should_flush_before(&self, batch: &ImportSqlBatch) -> bool {
        !self.statements.is_empty()
            && (self.rows.saturating_add(batch.row_count) > self.max_rows
                || self.sql_bytes.saturating_add(batch.sql.len()) > self.max_sql_bytes)
    }

    fn push(&mut self, batch: ImportSqlBatch) {
        self.rows = self.rows.saturating_add(batch.row_count);
        self.sql_bytes = self.sql_bytes.saturating_add(batch.sql.len());
        self.statements.push(batch.sql);
    }

    fn is_ready(&self) -> bool {
        self.rows >= self.max_rows || self.sql_bytes >= self.max_sql_bytes
    }

    fn take(&mut self) -> (Vec<String>, usize) {
        let statements = std::mem::take(&mut self.statements);
        let rows = std::mem::take(&mut self.rows);
        self.sql_bytes = 0;
        (statements, rows)
    }
}

fn sqlite_append_transaction_for_import(
    mode: &TableImportMode,
    db_type: &DatabaseType,
    continue_on_error: bool,
) -> Option<SqliteAppendTransaction> {
    // The buffered transaction commits a whole chunk at once, which turns one
    // bad row into a failure for the entire chunk. Continue-on-error must keep
    // per-row attribution, so it writes through the ordinary statement path.
    (!continue_on_error && matches!(mode, TableImportMode::Append) && *db_type == DatabaseType::Sqlite)
        .then(SqliteAppendTransaction::new)
}

fn supports_transactional_import_truncate(db_type: &DatabaseType) -> bool {
    matches!(
        db_type,
        DatabaseType::Postgres
            | DatabaseType::Kingbase
            | DatabaseType::Sqlite
            | DatabaseType::CloudflareD1
            | DatabaseType::SqlServer
    )
}

fn supports_import_batch_transactions(db_type: &DatabaseType) -> bool {
    // These native drivers do not expose a transaction spanning separate requests.
    // Agent-backed JDBC drivers perform their own supportsTransactions check.
    !matches!(db_type, DatabaseType::ClickHouse | DatabaseType::Rqlite | DatabaseType::Turso)
}

fn import_batch_execution_policy(
    mode: &TableImportMode,
    pending_truncate: bool,
    db_type: &DatabaseType,
) -> ImportBatchExecutionPolicy {
    let transactional = matches!(mode, TableImportMode::Truncate) && supports_import_batch_transactions(db_type);
    let include_truncate = transactional && pending_truncate;
    ImportBatchExecutionPolicy {
        transactional,
        include_truncate,
        allow_postgres_copy: *db_type == DatabaseType::Postgres && !include_truncate,
    }
}

fn completed_import_rows(
    conflict_policy: TableImportConflictPolicy,
    submitted_rows: usize,
    affected_rows: u64,
) -> usize {
    if conflict_policy == TableImportConflictPolicy::Skip {
        affected_rows as usize
    } else {
        submitted_rows
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_import_transaction(
    state: &AppState,
    pool_key: &str,
    connection_id: &str,
    database: &str,
    schema: &str,
    statements: &[String],
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<crate::db::QueryResult, String> {
    let started_at = Instant::now();
    let result = crate::query::execute_statements_in_transaction_on_pool(
        state,
        pool_key,
        connection_id,
        database,
        statements,
        (!schema.trim().is_empty()).then_some(schema),
        None,
    )
    .await;
    *db_write_ms += started_at.elapsed().as_millis();
    *statement_count += statements.len();
    result
}

#[allow(clippy::too_many_arguments)]
async fn flush_sqlite_append_transaction(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    connection_id: &str,
    database: &str,
    schema: &str,
    transaction: &mut SqliteAppendTransaction,
    rows_imported: usize,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    if transaction.statements.is_empty() {
        return Ok(rows_imported);
    }
    ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
    let (statements, rows) = transaction.take();
    execute_import_transaction(
        state,
        pool_key,
        connection_id,
        database,
        schema,
        &statements,
        db_write_ms,
        statement_count,
    )
    .await
    .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?;
    Ok(rows_imported.saturating_add(rows))
}

#[allow(clippy::too_many_arguments)]
async fn finish_sqlite_append_transaction<F>(
    state: &AppState,
    pool_key: &str,
    request: &TableImportRequest,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    transaction: &mut Option<SqliteAppendTransaction>,
    rows_imported: usize,
    total_rows: usize,
    started_at: Instant,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
    progress_callback: &mut F,
) -> Result<usize, String>
where
    F: FnMut(TableImportProgress),
{
    let Some(transaction) = transaction.as_mut() else {
        return Ok(rows_imported);
    };
    match flush_sqlite_append_transaction(
        state,
        pool_key,
        &request.import_id,
        is_cancelled,
        &request.connection_id,
        &request.database,
        &request.schema,
        transaction,
        rows_imported,
        db_write_ms,
        statement_count,
    )
    .await
    {
        Ok(rows) => Ok(rows),
        Err(error) if error.cancelled => {
            progress_callback(import_progress(
                &request.import_id,
                TableImportStatus::Cancelled,
                rows_imported,
                total_rows,
                started_at,
                None,
            ));
            Err(error.message)
        }
        Err(error) => {
            Err(emit_import_error(progress_callback, request, rows_imported, total_rows, started_at, error.message))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_import_rows_batch(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    connection_id: &str,
    database: &str,
    rows: &[Vec<serde_json::Value>],
    plan: Option<&CompiledImportPlan>,
    sqlserver_bulk_plan: Option<&SqlServerBulkImportPlan>,
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    mode: &TableImportMode,
    pending_truncate: bool,
    postgres_copy_accumulator: &mut Option<PostgresCopyAccumulator>,
    sqlite_append_transaction: &mut Option<SqliteAppendTransaction>,
    kingbase_oracle_mode: bool,
    identifier_quote: Option<&str>,
    conflict_policy: TableImportConflictPolicy,
    primary_key_columns: &[String],
    date_time_format: Option<&str>,
    hard_sql_bytes: Option<usize>,
    start_row_offset: usize,
    continue_on_error: bool,
    failures: &mut ImportFailureSink,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    let execution_policy = import_batch_execution_policy(mode, pending_truncate, db_type);
    // Both fast paths write a whole chunk through one backend operation, so a
    // single bad row fails the batch with no way to tell which row it was.
    // Continue-on-error has to fall back to the portable INSERT generator.
    if !continue_on_error && conflict_policy == TableImportConflictPolicy::Error {
        if let Some((import_plan, bulk_plan)) = sqlserver_bulk_plans_for_rows(db_type, plan, sqlserver_bulk_plan, rows)
        {
            return execute_sqlserver_bulk_rows_batch(
                state,
                pool_key,
                import_id,
                is_cancelled,
                rows,
                import_plan,
                bulk_plan,
                execution_policy.include_truncate,
                date_time_format,
                start_row_offset,
                db_write_ms,
                statement_count,
            )
            .await;
        }
    }
    // COPY is used only for plain scalar PostgreSQL rows and ordinary tables. Any unsupported
    // value or table feature falls through to the portable INSERT generator below.
    if !continue_on_error
        && conflict_policy == TableImportConflictPolicy::Error
        && execution_policy.allow_postgres_copy
        && *db_type == DatabaseType::Postgres
        && !rows
            .iter()
            .flatten()
            .any(|value| matches!(value, serde_json::Value::Array(_) | serde_json::Value::Object(_)))
    {
        if let (Some(plan), Some(accumulator)) = (plan, postgres_copy_accumulator.as_mut()) {
            return append_postgres_copy_rows(
                state,
                pool_key,
                import_id,
                is_cancelled,
                rows,
                plan,
                date_time_format,
                accumulator,
                start_row_offset,
                db_write_ms,
                statement_count,
            )
            .await;
        }
    }
    let mut rows_imported = flush_pending_postgres_copy(
        state,
        pool_key,
        import_id,
        is_cancelled,
        postgres_copy_accumulator,
        db_write_ms,
        statement_count,
    )
    .await?;
    // Keep pending TRUNCATE and row-level error handling on the portable SQL path.
    let hana_agent_batch_available = if *db_type == DatabaseType::SapHana {
        match state.pool_handle(pool_key).await.as_ref() {
            Some(PoolKind::Agent(client)) => {
                client.lock().await.supports_capability(AgentCapability::BlobBindStatementsV1)
            }
            _ => false,
        }
    } else {
        false
    };
    if let Some(plan) = plan.filter(|_| {
        hana_agent_batch_available
            && !continue_on_error
            && conflict_policy == TableImportConflictPolicy::Error
            && !pending_truncate
    }) {
        ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
        if let Some(prepared) = hana_parameterized_import_statements(rows, plan, table, schema, date_time_format) {
            let result = execute_hana_prepared_import_batch(
                state,
                pool_key,
                database,
                schema,
                &prepared,
                db_write_ms,
                statement_count,
            )
            .await
            .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?;
            return Ok(rows_imported.saturating_add(completed_import_rows(
                conflict_policy,
                rows.len(),
                result.affected_rows,
            )));
        }
    }
    let batches = build_import_execution_batches(
        rows,
        plan,
        columns,
        mappings,
        target_column_types,
        table,
        schema,
        db_type,
        kingbase_oracle_mode,
        identifier_quote,
        conflict_policy,
        primary_key_columns,
        date_time_format,
        hard_sql_bytes,
        start_row_offset,
    )
    .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?;
    if *db_type == DatabaseType::Turso {
        let mut source_row = start_row_offset + 1;
        for batch in batches {
            ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
            let started_at = Instant::now();
            let result = execute_turso_write_on_pool(state, pool_key, &batch.sql).await;
            *db_write_ms += started_at.elapsed().as_millis();
            *statement_count += 1;
            match result {
                Ok(affected_rows) => {
                    rows_imported = rows_imported.saturating_add(completed_import_rows(
                        conflict_policy,
                        batch.row_count,
                        affected_rows,
                    ));
                }
                Err(TursoStatementError::Rejected(error)) if continue_on_error => failures.record(source_row, error),
                Err(TursoStatementError::OutcomeUnknown(error)) => {
                    let source = if batch.row_count == 1 {
                        format!("source row {source_row}")
                    } else {
                        format!("source rows {source_row}–{}", source_row + batch.row_count - 1)
                    };
                    return Err(ImportRowsBatchError::with_rows_imported(
                        rows_imported,
                        format!("Turso write outcome is unknown for {source}. Check the target table before retrying. {error}"),
                    ));
                }
                Err(error) => return Err(ImportRowsBatchError::with_rows_imported(rows_imported, error.to_string())),
            }
            source_row += batch.row_count;
        }
        return Ok(rows_imported);
    }
    if !continue_on_error {
        if let Some(transaction) = sqlite_append_transaction.as_mut() {
            for batch in batches {
                ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
                if transaction.should_flush_before(&batch) {
                    rows_imported = flush_sqlite_append_transaction(
                        state,
                        pool_key,
                        import_id,
                        is_cancelled,
                        connection_id,
                        database,
                        schema,
                        transaction,
                        rows_imported,
                        db_write_ms,
                        statement_count,
                    )
                    .await?;
                }
                transaction.push(batch);
                if transaction.is_ready() {
                    rows_imported = flush_sqlite_append_transaction(
                        state,
                        pool_key,
                        import_id,
                        is_cancelled,
                        connection_id,
                        database,
                        schema,
                        transaction,
                        rows_imported,
                        db_write_ms,
                        statement_count,
                    )
                    .await?;
                }
            }
            return Ok(rows_imported);
        }
        if execution_policy.transactional {
            ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
            let mut statements = Vec::with_capacity(batches.len() + usize::from(execution_policy.include_truncate));
            if execution_policy.include_truncate {
                statements.push(import_truncate_sql(table, schema, db_type, identifier_quote));
            }
            statements.extend(batches.into_iter().map(|batch| batch.sql));
            let result = execute_import_transaction(
                state,
                pool_key,
                connection_id,
                database,
                schema,
                &statements,
                db_write_ms,
                statement_count,
            )
            .await
            .map_err(|message| ImportRowsBatchError::with_rows_imported(rows_imported, message))?;
            return Ok(rows_imported.saturating_add(completed_import_rows(
                conflict_policy,
                rows.len(),
                result.affected_rows,
            )));
        }
        for batch in batches {
            ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
            let result = execute_import_statement(state, pool_key, &batch.sql, db_write_ms, statement_count)
                .await
                .map_err(|error| ImportRowsBatchError::with_rows_imported(rows_imported, error))?;
            rows_imported = rows_imported.saturating_add(completed_import_rows(
                conflict_policy,
                batch.row_count,
                result.affected_rows,
            ));
        }
        return Ok(rows_imported);
    }
    // Continue-on-error runs one statement per batch and retries a failed batch
    // row by row. It deliberately avoids the chunk-wide transaction above: a
    // rollback there would also undo batches that already succeeded, and
    // replaying those rows would insert them twice.
    let mut batch_start = 0usize;
    for batch in batches {
        ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
        let batch_end = (batch_start + batch.row_count).min(rows.len());
        let result = execute_import_statement(state, pool_key, &batch.sql, db_write_ms, statement_count).await;
        match result {
            Ok(result) => {
                rows_imported = rows_imported.saturating_add(completed_import_rows(
                    conflict_policy,
                    batch.row_count,
                    result.affected_rows,
                ));
            }
            Err(_) => {
                // Keep the batch error private: each retried row gets the
                // backend's own per-row message, which is what the user needs.
                rows_imported = rows_imported.saturating_add(
                    import_failed_batch_rows(
                        state,
                        pool_key,
                        import_id,
                        is_cancelled,
                        &rows[batch_start..batch_end],
                        plan,
                        columns,
                        mappings,
                        target_column_types,
                        table,
                        schema,
                        db_type,
                        kingbase_oracle_mode,
                        identifier_quote,
                        conflict_policy,
                        primary_key_columns,
                        date_time_format,
                        hard_sql_bytes,
                        start_row_offset + batch_start,
                        failures,
                        db_write_ms,
                        statement_count,
                    )
                    .await?,
                );
            }
        }
        batch_start = batch_end;
    }
    Ok(rows_imported)
}

/// Retries the rows of a failed batch one statement at a time, recording each
/// row that still fails instead of aborting the import.
#[allow(clippy::too_many_arguments)]
async fn import_failed_batch_rows(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    rows: &[Vec<serde_json::Value>],
    plan: Option<&CompiledImportPlan>,
    columns: &[String],
    mappings: &[TableImportColumnMapping],
    target_column_types: &[(String, String)],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    kingbase_oracle_mode: bool,
    identifier_quote: Option<&str>,
    conflict_policy: TableImportConflictPolicy,
    primary_key_columns: &[String],
    date_time_format: Option<&str>,
    hard_sql_bytes: Option<usize>,
    start_row_offset: usize,
    failures: &mut ImportFailureSink,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    let mut rows_imported = 0usize;
    for (local_index, row) in rows.iter().enumerate() {
        ensure_import_write_allowed(import_id, is_cancelled, rows_imported).await?;
        let source_row = start_row_offset.saturating_add(local_index).saturating_add(1);
        let row_start_offset = start_row_offset.saturating_add(local_index);
        let row_batches = match build_import_execution_batches(
            std::slice::from_ref(row),
            plan,
            columns,
            mappings,
            target_column_types,
            table,
            schema,
            db_type,
            kingbase_oracle_mode,
            identifier_quote,
            conflict_policy,
            primary_key_columns,
            date_time_format,
            hard_sql_bytes,
            row_start_offset,
        ) {
            Ok(batches) => batches,
            Err(error) => {
                failures.record(source_row, error);
                continue;
            }
        };
        for batch in row_batches {
            match execute_import_statement(state, pool_key, &batch.sql, db_write_ms, statement_count).await {
                Ok(result) => {
                    rows_imported = rows_imported.saturating_add(completed_import_rows(
                        conflict_policy,
                        batch.row_count,
                        result.affected_rows,
                    ));
                }
                Err(error) => {
                    failures.record(source_row, error);
                    break;
                }
            }
        }
    }
    Ok(rows_imported)
}

fn log_import_metrics(
    request: &TableImportRequest,
    source_format: TableImportSourceFormat,
    rows_imported: usize,
    started_at: Instant,
    db_write_ms: u128,
    statement_count: usize,
) {
    let elapsed_ms = started_at.elapsed().as_millis();
    let non_db_ms = elapsed_ms.saturating_sub(db_write_ms);
    let rows_per_second =
        if elapsed_ms == 0 { rows_imported as f64 } else { rows_imported as f64 * 1000.0 / elapsed_ms as f64 };
    log::info!(
        "[table-import:done] import_id={} format={} rows={} elapsed_ms={} db_write_ms={} non_db_ms={} statements={} rows_per_second={:.1}",
        request.import_id,
        source_format.label(),
        rows_imported,
        elapsed_ms,
        db_write_ms,
        non_db_ms,
        statement_count,
        rows_per_second,
    );
}

fn emit_import_error<F>(
    progress_callback: &mut F,
    request: &TableImportRequest,
    rows_imported: usize,
    total_rows: usize,
    started_at: Instant,
    error: impl AsRef<str>,
) -> String
where
    F: FnMut(TableImportProgress),
{
    emit_import_error_with_total_rows_exact(
        progress_callback,
        request,
        rows_imported,
        total_rows,
        true,
        started_at,
        error,
    )
}

/// 流式来源（`.sql`）在读完整份脚本之前并不知道总行数，所以失败事件也必须沿用
/// 「总数未知」这个标志；否则界面会把已解析到的部分行数当成总行数显示成 `N / M`。
#[allow(clippy::too_many_arguments)]
fn emit_import_error_with_total_rows_exact<F>(
    progress_callback: &mut F,
    request: &TableImportRequest,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    started_at: Instant,
    error: impl AsRef<str>,
) -> String
where
    F: FnMut(TableImportProgress),
{
    emit_import_error_and_sink(
        progress_callback,
        request,
        rows_imported,
        total_rows,
        total_rows_exact,
        started_at,
        error,
        None,
    )
}

/// Error terminal for an import that may already have skipped failed rows.
#[allow(clippy::too_many_arguments)]
fn emit_import_error_with_failures<F>(
    progress_callback: &mut F,
    request: &TableImportRequest,
    rows_imported: usize,
    total_rows: usize,
    started_at: Instant,
    error: impl AsRef<str>,
    failures: &ImportFailureSink,
) -> String
where
    F: FnMut(TableImportProgress),
{
    emit_import_error_and_sink(
        progress_callback,
        request,
        rows_imported,
        total_rows,
        true,
        started_at,
        error,
        Some(failures),
    )
}

#[allow(clippy::too_many_arguments)]
fn emit_import_error_with_total_rows_exact_with_failures<F>(
    progress_callback: &mut F,
    request: &TableImportRequest,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    started_at: Instant,
    error: impl AsRef<str>,
    failures: &ImportFailureSink,
) -> String
where
    F: FnMut(TableImportProgress),
{
    emit_import_error_and_sink(
        progress_callback,
        request,
        rows_imported,
        total_rows,
        total_rows_exact,
        started_at,
        error,
        Some(failures),
    )
}

#[allow(clippy::too_many_arguments)]
fn emit_import_error_and_sink<F>(
    progress_callback: &mut F,
    request: &TableImportRequest,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    started_at: Instant,
    error: impl AsRef<str>,
    failures: Option<&ImportFailureSink>,
) -> String
where
    F: FnMut(TableImportProgress),
{
    let message = import_error_message(request, rows_imported, error);
    let progress = import_progress_with_details(
        &request.import_id,
        TableImportStatus::Error,
        TableImportPhase::Done,
        rows_imported,
        total_rows,
        total_rows_exact,
        0,
        0,
        started_at,
        Some(message.clone()),
    );
    progress_callback(match failures {
        Some(failures) => with_import_failures(progress, failures),
        None => progress,
    });
    message
}

/// 取消事件同样要带上「总数是否已知」，流式来源取消时总数只是已解析的部分行数。
fn import_cancelled_progress(
    import_id: &str,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    started_at: Instant,
) -> TableImportProgress {
    import_progress_with_details(
        import_id,
        TableImportStatus::Cancelled,
        TableImportPhase::Done,
        rows_imported,
        total_rows,
        total_rows_exact,
        0,
        0,
        started_at,
        None,
    )
}

/// Cancellation terminal for an import that may already have skipped failed rows.
fn import_cancelled_progress_with_failures(
    import_id: &str,
    rows_imported: usize,
    total_rows: usize,
    total_rows_exact: bool,
    started_at: Instant,
    failures: &ImportFailureSink,
) -> TableImportProgress {
    with_import_failures(
        import_cancelled_progress(import_id, rows_imported, total_rows, total_rows_exact, started_at),
        failures,
    )
}

fn delimited_record_to_row(
    record: &csv::StringRecord,
    columns_len: usize,
    config: &DelimitedParseConfig,
) -> Vec<serde_json::Value> {
    (0..columns_len)
        .map(|index| {
            record.get(index).map(|value| csv_value_with_config(value, config)).unwrap_or(serde_json::Value::Null)
        })
        .collect()
}

fn delimited_columns_and_first_record<R: std::io::Read>(
    reader: &mut DelimitedReader<R>,
    config: &DelimitedParseConfig,
) -> Result<(Vec<String>, Option<csv::StringRecord>), String> {
    let mut columns = Vec::new();
    let mut record = csv::StringRecord::new();
    let mut row_number = 0;
    while reader.read_record(&mut record)? {
        row_number += 1;
        if config.row_range.title_row == Some(row_number) {
            columns = delimited_import_headers(&record, config);
            continue;
        }
        if row_number < config.row_range.data_start_row {
            continue;
        }
        if config.row_range.last_data_row.is_some_and(|last| row_number > last) {
            break;
        }
        if columns.is_empty() {
            columns = (0..record.len()).map(|index| format!("column_{}", index + 1)).collect();
        }
        if columns.is_empty() {
            return Err("Import file has no columns".to_string());
        }
        return Ok((columns, Some(record)));
    }
    Err("Import file has no data rows in the selected row range".to_string())
}

#[derive(Debug)]
enum DelimitedStreamMessage {
    Header(Vec<String>),
    Rows { rows: Vec<Vec<serde_json::Value>>, bytes_read: u64 },
    Done,
}

fn delimited_batch_target_bytes(db_type: &DatabaseType, default_batch_size: usize) -> usize {
    // Oracle 的行数上限无法约束宽行的内存占用，解析队列也需要按字节提前交付整行。
    if matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle)
        || default_batch_size > DEFAULT_BATCH_SIZE
    {
        ROW_BATCH_TARGET_BYTES
    } else {
        usize::MAX
    }
}

fn stream_delimited_rows_to_channel(
    path: &str,
    source_format: TableImportSourceFormat,
    options: &TableImportParseOptions,
    batch_size: usize,
    target_batch_bytes: usize,
    sender: tokio::sync::mpsc::Sender<Result<DelimitedStreamMessage, String>>,
) -> Result<(), String> {
    // Keep CSV parsing off the async executor while the bounded channel prevents unbounded
    // accumulation when the database consumer is under load.
    let (mut reader, config, _) = open_delimited_csv_reader_with_progress(path, source_format, options, |_| {})?;
    let (columns, first_record) = delimited_columns_and_first_record(&mut reader, &config)?;
    sender
        .blocking_send(Ok(DelimitedStreamMessage::Header(columns.clone())))
        .map_err(|_| "Delimited import consumer closed before the stream started".to_string())?;

    let batch_size = batch_size.max(1);
    let mut pending_rows = Vec::with_capacity(batch_size);
    let mut pending_bytes = 0usize;
    let row_overhead = std::mem::size_of::<Vec<serde_json::Value>>()
        .saturating_add(columns.len().saturating_mul(std::mem::size_of::<serde_json::Value>()));
    let mut next_record = first_record;
    let mut source_row_number = config.row_range.data_start_row.saturating_sub(1);
    loop {
        let record = if let Some(record) = next_record.take() {
            record
        } else {
            let mut record = csv::StringRecord::new();
            if !reader.read_record(&mut record)? {
                break;
            }
            record
        };
        source_row_number = source_row_number.saturating_add(1);
        if config.row_range.last_data_row.is_some_and(|last| source_row_number > last) {
            break;
        }
        // Include empty cells and decoded text. A single large row must still make progress.
        pending_bytes = pending_bytes.saturating_add(row_overhead).saturating_add(record.as_slice().len());
        pending_rows.push(delimited_record_to_row(&record, columns.len(), &config));
        if pending_rows.len() >= batch_size || pending_bytes >= target_batch_bytes {
            sender
                .blocking_send(Ok(DelimitedStreamMessage::Rows {
                    rows: std::mem::take(&mut pending_rows),
                    bytes_read: reader.get_ref().source_bytes_read(),
                }))
                .map_err(|_| "Delimited import consumer closed before the stream finished".to_string())?;
            pending_rows = Vec::with_capacity(batch_size);
            pending_bytes = 0;
        }
    }
    if !pending_rows.is_empty() {
        sender
            .blocking_send(Ok(DelimitedStreamMessage::Rows {
                rows: pending_rows,
                bytes_read: reader.get_ref().source_bytes_read(),
            }))
            .map_err(|_| "Delimited import consumer closed before the stream finished".to_string())?;
    }
    sender
        .blocking_send(Ok(DelimitedStreamMessage::Done))
        .map_err(|_| "Delimited import consumer closed before the stream finished".to_string())?;
    Ok(())
}

fn import_source_fingerprint(
    path: &str,
    format: TableImportSourceFormat,
    options: &TableImportParseOptions,
) -> Result<String, String> {
    let metadata = std::fs::metadata(path).map_err(|error| error.to_string())?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let canonical_path = std::fs::canonicalize(path).unwrap_or_else(|_| Path::new(path).to_path_buf());
    let mut hasher = Sha256::new();
    hasher.update(canonical_path.to_string_lossy().as_bytes());
    hasher.update(metadata.len().to_le_bytes());
    hasher.update(modified_nanos.to_le_bytes());
    hasher.update(format.label().as_bytes());
    hasher.update(serde_json::to_vec(options).map_err(|error| error.to_string())?);
    Ok(format!("{:x}", hasher.finalize()))
}

fn validated_prepared_import_source(
    request: &TableImportRequest,
    format: TableImportSourceFormat,
) -> Option<ParsedImportFile> {
    let prepared = request.prepared_source.as_ref()?;
    if prepared.columns.is_empty() || prepared.total_rows == 0 {
        return None;
    }
    // A value mapping added after preview changes the inference sample, but not the
    // worksheet columns. Reuse only the header if every other option still matches.
    let fingerprint = import_source_fingerprint(&request.file_path, format, &request.parse_options).ok()?;
    let rows = if fingerprint == prepared.fingerprint {
        prepared.rows.clone()
    } else {
        if format != TableImportSourceFormat::Excel || request.parse_options.excel_value_maps.is_empty() {
            return None;
        }
        let mut preview_options = request.parse_options.clone();
        preview_options.excel_value_maps.clear();
        if import_source_fingerprint(&request.file_path, format, &preview_options).ok()? != prepared.fingerprint {
            return None;
        }
        Vec::new()
    };
    Some(ParsedImportFile {
        columns: prepared.columns.clone(),
        rows,
        total_rows: prepared.total_rows,
        sql_hex_literals: format == TableImportSourceFormat::Sql
            && request.parse_options.sql_dialect.is_some_and(sql_import_supports_hex_literals),
        effective_encoding: prepared.effective_encoding,
    })
}

fn prepared_create_table_sample(
    prepared: Option<&ParsedImportFile>,
    total_rows_exact: bool,
) -> Option<&ParsedImportFile> {
    let prepared = prepared?;
    let required_rows = if total_rows_exact {
        prepared.total_rows.min(CREATE_TABLE_INFERENCE_ROWS)
    } else {
        CREATE_TABLE_INFERENCE_ROWS
    };
    (!prepared.columns.is_empty() && !prepared.rows.is_empty() && prepared.rows.len() >= required_rows)
        .then_some(prepared)
}

async fn preview_table_import_file_with_context(
    request: TableImportPreviewRequest,
    duckdb_context: Option<&DuckDbImportContext>,
) -> Result<TableImportPreview, String> {
    let format = effective_source_format(&request.file_path, request.source_format)?;
    let visible_limit = request.preview_limit.unwrap_or(DEFAULT_PREVIEW_LIMIT);
    let sample_limit = if format == TableImportSourceFormat::Sql {
        visible_limit.max(CREATE_TABLE_INFERENCE_ROWS)
    } else {
        visible_limit
    };
    let (mut parsed, total_rows_exact, sheets) = parse_import_preview_file_with_context(
        &request.file_path,
        format,
        &request.parse_options,
        sample_limit,
        duckdb_context,
    )
    .await?;
    if format == TableImportSourceFormat::Sql {
        parsed.rows.iter_mut().flatten().for_each(shorten_sql_import_hex_preview);
    }
    let additional_inference_rows = if format == TableImportSourceFormat::Sql && parsed.rows.len() > visible_limit {
        parsed.rows.split_off(visible_limit)
    } else {
        Vec::new()
    };
    let metadata = tokio::fs::metadata(&request.file_path).await.map_err(|e| e.to_string())?;
    let source_fingerprint = import_source_fingerprint(&request.file_path, format, &request.parse_options)?;
    let file_name = Path::new(&request.file_path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&request.file_path)
        .to_string();
    Ok(TableImportPreview {
        file_name,
        file_path: request.file_path,
        source_ref: request.source_ref,
        file_type: format.label().to_string(),
        size_bytes: metadata.len(),
        columns: parsed.columns,
        rows: parsed.rows,
        additional_inference_rows,
        total_rows: parsed.total_rows,
        total_rows_exact,
        source_fingerprint,
        effective_encoding: parsed.effective_encoding,
        sheets,
    })
}

pub async fn preview_table_import_file_with_request(
    request: TableImportPreviewRequest,
) -> Result<TableImportPreview, String> {
    preview_table_import_file_with_context(request, None).await
}

pub async fn preview_table_import_file_with_state(
    state: &AppState,
    request: TableImportPreviewRequest,
) -> Result<TableImportPreview, String> {
    let format = effective_source_format(&request.file_path, request.source_format)?;
    if format != TableImportSourceFormat::Parquet {
        return preview_table_import_file_with_request(request).await;
    }
    let connection_id = request
        .connection_id
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Parquet import preview requires a DuckDB connection".to_string())?
        .to_string();
    let db_type = crate::transfer::get_db_type(state, &connection_id).await?;
    if db_type != DatabaseType::DuckDb {
        return Err("Parquet import is only supported for DuckDB connections".to_string());
    }
    let database = request.database.clone().filter(|value| !value.trim().is_empty());
    let client_session_id = format!("table-import-preview-{}", uuid::Uuid::new_v4());
    let pool_key =
        state.get_or_create_pool_for_session(&connection_id, database.as_deref(), Some(&client_session_id)).await?;
    let context =
        duckdb_import_context_for_source(state, &pool_key, &db_type, database.as_deref().unwrap_or_default(), format)
            .await;
    let result = match context {
        Ok(context) => preview_table_import_file_with_context(request, context.as_ref()).await,
        Err(error) => Err(error),
    };
    let _ = state.detach_client_session_pool(&connection_id, database.as_deref(), &client_session_id).await;
    result
}

pub async fn preview_table_import_file_core(file_path: &str) -> Result<TableImportPreview, String> {
    preview_table_import_file_with_request(TableImportPreviewRequest {
        file_path: file_path.to_string(),
        connection_id: None,
        database: None,
        source_ref: None,
        source_format: None,
        parse_options: TableImportParseOptions::default(),
        preview_limit: Some(DEFAULT_PREVIEW_LIMIT),
    })
    .await
}

async fn kingbase_oracle_compatibility_mode(state: &AppState, pool_key: &str, db_type: &DatabaseType) -> bool {
    if *db_type != DatabaseType::Kingbase {
        return false;
    }
    let client = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Agent(client)) => client.clone(),
            _ => return false,
        }
    };
    let mut agent = client.lock().await;
    agent
        .connection_info(Some(crate::db::connection_timeout()))
        .await
        .ok()
        .and_then(|info| info.compatibility_mode)
        .is_some_and(|mode| mode.trim().eq_ignore_ascii_case("oracle"))
}

async fn mysql_import_sql_hard_limit(state: &AppState, pool_key: &str) -> Option<usize> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::Mysql(pool, _)) => pool.clone(),
            _ => return None,
        }
    };
    match crate::db::mysql::max_allowed_packet(&pool).await {
        Ok(packet_bytes) => crate::db::mysql::mysql_sql_statement_hard_limit(packet_bytes),
        Err(error) => {
            log::debug!("MySQL max_allowed_packet query failed; using conservative SQL batch target: {error}");
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerBulkImportPlan {
    target_table: String,
    target_columns: Vec<String>,
    target_types: Vec<String>,
    requires_identity_insert: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqlServerBulkBatchSql {
    create_staging: String,
    write_target: String,
    drop_staging: String,
}

impl SqlServerBulkImportPlan {
    fn batch_sql(&self, staging_table: &str, truncate_target: bool) -> SqlServerBulkBatchSql {
        let quoted_staging = quote_identifier(staging_table, &DatabaseType::SqlServer);
        let staging_columns = (0..self.target_columns.len())
            .map(|index| format!("[c{index}] NVARCHAR(MAX) NULL"))
            .collect::<Vec<_>>()
            .join(", ");
        let target_columns = self
            .target_columns
            .iter()
            .map(|column| quote_identifier(column, &DatabaseType::SqlServer))
            .collect::<Vec<_>>()
            .join(", ");
        let converted_columns = self
            .target_types
            .iter()
            .enumerate()
            .map(|(index, data_type)| sqlserver_bulk_conversion_expression(index, data_type))
            .collect::<Vec<_>>()
            .join(", ");
        let insert = format!(
            "INSERT INTO {} ({target_columns}) SELECT {converted_columns} FROM {quoted_staging}",
            self.target_table
        );
        let write_target = if truncate_target || self.requires_identity_insert {
            let mut statements = String::from("BEGIN TRY\nBEGIN TRANSACTION;\n");
            if self.requires_identity_insert {
                statements.push_str(&format!("SET IDENTITY_INSERT {} ON;\n", self.target_table));
            }
            if truncate_target {
                statements.push_str(&format!("TRUNCATE TABLE {};\n", self.target_table));
            }
            statements.push_str(&format!("{insert};\n"));
            if self.requires_identity_insert {
                statements.push_str(&format!("SET IDENTITY_INSERT {} OFF;\n", self.target_table));
            }
            statements
                .push_str("COMMIT TRANSACTION;\nEND TRY\nBEGIN CATCH\nIF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;\n");
            if self.requires_identity_insert {
                statements.push_str(&format!("SET IDENTITY_INSERT {} OFF;\n", self.target_table));
            }
            statements.push_str("THROW;\nEND CATCH");
            statements
        } else {
            insert
        };

        SqlServerBulkBatchSql {
            create_staging: format!("CREATE TABLE {quoted_staging} ({staging_columns})"),
            write_target,
            drop_staging: format!("DROP TABLE {quoted_staging}"),
        }
    }
}

fn compile_sqlserver_bulk_import_plan(
    import_plan: &CompiledImportPlan,
    metadata: &[crate::db::sqlserver::SqlServerColumnMetadata],
    table: &str,
    schema: &str,
) -> Result<SqlServerBulkImportPlan, String> {
    let mut target_types = Vec::with_capacity(import_plan.target_columns.len());
    let mut requires_identity_insert = false;
    for target_column in &import_plan.target_columns {
        let column = metadata
            .iter()
            .find(|column| column.column.name.eq_ignore_ascii_case(target_column))
            .ok_or_else(|| format!("SQL Server bulk target column not found: {target_column}"))?;
        if column.is_computed {
            return Err(format!("SQL Server computed column is not bulk insertable: {target_column}"));
        }
        if column.is_hidden || column.generated_always_type != 0 {
            return Err(format!("SQL Server hidden/generated column is not bulk insertable: {target_column}"));
        }
        sqlserver_bulk_type_kind(&column.column.data_type)
            .ok_or_else(|| format!("SQL Server type is not supported by bulk staging: {}", column.column.data_type))?;
        requires_identity_insert |= column.is_identity;
        target_types.push(column.column.data_type.clone());
    }
    Ok(SqlServerBulkImportPlan {
        target_table: qualified_table(table, schema, &DatabaseType::SqlServer, None),
        target_columns: import_plan.target_columns.clone(),
        target_types,
        requires_identity_insert,
    })
}

async fn sqlserver_bulk_import_plan_for_pool(
    state: &AppState,
    pool_key: &str,
    db_type: &DatabaseType,
    import_plan: Option<&CompiledImportPlan>,
    table: &str,
    schema: &str,
) -> Option<SqlServerBulkImportPlan> {
    if *db_type != DatabaseType::SqlServer {
        return None;
    }
    let import_plan = import_plan?;
    let client = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::SqlServer(client)) => client.clone(),
            _ => return None,
        }
    };
    let metadata = {
        let mut client = client.lock().await;
        match crate::db::sqlserver::get_column_metadata(&mut client, schema, table).await {
            Ok(metadata) => metadata,
            Err(error) => {
                log::debug!("SQL Server bulk metadata lookup failed; using SQL fallback: {error}");
                return None;
            }
        }
    };
    match compile_sqlserver_bulk_import_plan(import_plan, &metadata, table, schema) {
        Ok(plan) => Some(plan),
        Err(error) => {
            log::debug!("SQL Server bulk import is not eligible; using SQL fallback: {error}");
            None
        }
    }
}

fn sqlserver_bulk_plans_for_rows<'a>(
    db_type: &DatabaseType,
    import_plan: Option<&'a CompiledImportPlan>,
    bulk_plan: Option<&'a SqlServerBulkImportPlan>,
    rows: &[Vec<serde_json::Value>],
) -> Option<(&'a CompiledImportPlan, &'a SqlServerBulkImportPlan)> {
    if *db_type != DatabaseType::SqlServer
        || rows
            .iter()
            .flatten()
            .any(|value| matches!(value, serde_json::Value::Array(_) | serde_json::Value::Object(_)))
    {
        return None;
    }
    let import_plan = import_plan?;
    let bulk_plan = bulk_plan?;
    let binary_columns = bulk_plan
        .target_types
        .iter()
        .enumerate()
        .filter(|(_, data_type)| sqlserver_bulk_type_kind(data_type) == Some(SqlServerBulkTypeKind::Binary));
    for (target_index, _) in binary_columns {
        let Some(ImportColumnSource::SourceIndex(source_index)) = import_plan.column_sources.get(target_index) else {
            // Generator values (UUID/timestamp strings, sequence numbers) are never
            // hex-encoded, so the staging CONVERT(..., 1) would fail per row at write
            // time; fall back to INSERT batches like any other non-hex source value.
            return None;
        };
        if rows
            .iter()
            .map(|row| row.get(*source_index).unwrap_or(&serde_json::Value::Null))
            .any(|value| !sqlserver_bulk_binary_value_compatible(value))
        {
            return None;
        }
    }
    Some((import_plan, bulk_plan))
}

fn sqlserver_bulk_binary_value_compatible(value: &serde_json::Value) -> bool {
    let serde_json::Value::String(value) = value else {
        return value.is_null();
    };
    let Some(hex) = value.strip_prefix("0x") else {
        return false;
    };
    hex.len() % 2 == 0 && hex.as_bytes().iter().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqlServerBulkTypeKind {
    Scalar,
    Binary,
}

fn sqlserver_bulk_type_kind(data_type: &str) -> Option<SqlServerBulkTypeKind> {
    let normalized = data_type.trim().to_ascii_lowercase();
    let base = normalized.split(['(', ' ', '\t', '\n']).next().unwrap_or("");
    if matches!(base, "timestamp" | "rowversion") {
        return None;
    }
    if matches!(base, "binary" | "varbinary") {
        return Some(SqlServerBulkTypeKind::Binary);
    }
    matches!(
        base,
        "bigint"
            | "bit"
            | "char"
            | "date"
            | "datetime"
            | "datetime2"
            | "datetimeoffset"
            | "decimal"
            | "float"
            | "int"
            | "money"
            | "nchar"
            | "numeric"
            | "nvarchar"
            | "real"
            | "smalldatetime"
            | "smallint"
            | "smallmoney"
            | "sysname"
            | "time"
            | "tinyint"
            | "uniqueidentifier"
            | "varchar"
            | "xml"
    )
    .then_some(SqlServerBulkTypeKind::Scalar)
}

fn sqlserver_bulk_conversion_expression(index: usize, data_type: &str) -> String {
    match sqlserver_bulk_type_kind(data_type) {
        Some(SqlServerBulkTypeKind::Binary) => format!("CONVERT({data_type}, [c{index}], 1)"),
        Some(SqlServerBulkTypeKind::Scalar) => format!("CONVERT({data_type}, [c{index}])"),
        None => unreachable!("SQL Server bulk plan validates target types before building SQL"),
    }
}

fn sqlserver_bulk_text_row(
    row: &[serde_json::Value],
    plan: &CompiledImportPlan,
    date_time_format: Option<&str>,
    row_index: usize,
    memory_limit: usize,
) -> Result<Vec<Option<String>>, String> {
    let memory_limit = memory_limit.max(1);
    let mut memory_bytes = plan.column_sources.len().saturating_mul(std::mem::size_of::<Option<String>>());
    if memory_bytes > memory_limit {
        return Err(sqlserver_bulk_row_memory_error(row_index, memory_bytes, memory_limit));
    }
    let mut values = Vec::with_capacity(plan.column_sources.len());
    for (target_index, source) in plan.column_sources.iter().enumerate() {
        let (source_value, owned_value);
        match source {
            ImportColumnSource::SourceIndex(source_index) => {
                source_value = row.get(*source_index).unwrap_or(&serde_json::Value::Null);
            }
            ImportColumnSource::Generator(generator) => {
                owned_value = generator.generate_value(row_index as u64 + 1);
                source_value = &owned_value;
            }
        }
        if let serde_json::Value::String(value) = source_value {
            // Check before cloning so a single oversized source cell cannot create an
            // unbounded duplicate allocation merely to discover that it is too large.
            let projected = memory_bytes.saturating_add(sqlserver_bulk_str_memory_bytes(value));
            if projected > memory_limit {
                return Err(sqlserver_bulk_row_memory_error(row_index, projected, memory_limit));
            }
        }
        let normalized = normalize_import_value(
            source_value,
            plan.column_types.get(target_index).and_then(|data_type| data_type.as_deref()),
            &DatabaseType::SqlServer,
            false,
            date_time_format,
        );
        let value = match normalized {
            serde_json::Value::Null => None,
            serde_json::Value::Bool(value) => Some(if value { "1" } else { "0" }.to_string()),
            serde_json::Value::Number(value) => Some(value.to_string()),
            serde_json::Value::String(value) => Some(value),
            serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
                return Err(format!(
                    "SQL Server bulk row {} contains a structured value; using SQL fallback is required",
                    row_index + 1
                ))
            }
        };
        if let Some(value) = value.as_ref() {
            memory_bytes = memory_bytes.saturating_add(sqlserver_bulk_owned_string_memory_bytes(value));
            if memory_bytes > memory_limit {
                return Err(sqlserver_bulk_row_memory_error(row_index, memory_bytes, memory_limit));
            }
        }
        values.push(value);
    }
    Ok(values)
}

fn sqlserver_bulk_str_memory_bytes(value: &str) -> usize {
    // Count both the owned UTF-8 staging String and its UTF-16 TDS payload.
    // Tiberius may retain either representation while encoding a TokenRow.
    value.len().saturating_add(value.encode_utf16().count().saturating_mul(2))
}

fn sqlserver_bulk_owned_string_memory_bytes(value: &String) -> usize {
    value.capacity().saturating_add(value.encode_utf16().count().saturating_mul(2))
}

fn sqlserver_bulk_row_memory_error(row_index: usize, actual_bytes: usize, memory_limit: usize) -> String {
    format!(
        "SQL Server bulk row {} requires {actual_bytes} converted bytes and exceeds the {memory_limit} byte row memory limit",
        row_index + 1
    )
}

async fn invalidate_sqlserver_pool_after_staging_cleanup_failure<T>(
    state: &AppState,
    pool_key: &str,
    locked_client: T,
    staging_name: &str,
    error: &str,
) {
    drop(locked_client);
    log::warn!("SQL Server bulk staging cleanup failed for {staging_name}: {error}; invalidating connection pool");
    state.remove_pool_by_key(pool_key).await;
}

fn sqlserver_staging_cleanup_error_after_target_write(
    write_error: Option<&str>,
    attempted_rows: usize,
    cleanup_error: &str,
) -> ImportRowsBatchError {
    match write_error {
        None => ImportRowsBatchError::with_rows_imported(
            attempted_rows,
            format!("SQL Server bulk staging cleanup failed after writing {attempted_rows} rows: {cleanup_error}"),
        ),
        Some(write_error) => ImportRowsBatchError::before_write(format!(
            "SQL Server bulk target write failed: {write_error}; staging cleanup also failed: {cleanup_error}"
        )),
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_sqlserver_bulk_rows_batch(
    state: &AppState,
    pool_key: &str,
    import_id: &str,
    is_cancelled: &impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    rows: &[Vec<serde_json::Value>],
    import_plan: &CompiledImportPlan,
    bulk_plan: &SqlServerBulkImportPlan,
    truncate_target: bool,
    date_time_format: Option<&str>,
    start_row_offset: usize,
    db_write_ms: &mut u128,
    statement_count: &mut usize,
) -> Result<usize, ImportRowsBatchError> {
    ensure_import_write_allowed(import_id, is_cancelled, 0).await?;
    let staging_name = format!("#dbx_import_{}", uuid::Uuid::new_v4().simple());
    let quoted_staging = quote_identifier(&staging_name, &DatabaseType::SqlServer);
    let sql = bulk_plan.batch_sql(&staging_name, truncate_target);
    crate::query::check_read_only_for_connection(state, pool_key, &sql.write_target)
        .await
        .map_err(ImportRowsBatchError::before_write)?;
    let client = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(PoolKind::SqlServer(client)) => client.clone(),
            _ => {
                return Err(ImportRowsBatchError::before_write(
                    "Native SQL Server connection not found for bulk import",
                ))
            }
        }
    };

    let started_at = Instant::now();
    let mut client = client.lock().await;
    *statement_count += 1;
    if let Err(error) = crate::db::sqlserver::execute_query(&mut client, &sql.create_staging).await {
        *db_write_ms += started_at.elapsed().as_millis();
        return Err(ImportRowsBatchError::before_write(error));
    }

    *statement_count += 1;
    let bulk_count = match crate::db::sqlserver::bulk_insert_text_rows(
        &mut client,
        &quoted_staging,
        rows,
        import_plan.target_columns.len(),
        |row_index, row| {
            sqlserver_bulk_text_row(
                row,
                import_plan,
                date_time_format,
                start_row_offset + row_index,
                SQLSERVER_BULK_ROW_MEMORY_BYTES,
            )
        },
    )
    .await
    {
        Ok(count) => count,
        Err(error) => {
            drop(client);
            *db_write_ms += started_at.elapsed().as_millis();
            state.remove_pool_by_key(pool_key).await;
            return Err(ImportRowsBatchError::before_write(error));
        }
    };
    if bulk_count != rows.len() as u64 {
        *statement_count += 1;
        if let Err(error) = crate::db::sqlserver::execute_query(&mut client, &sql.drop_staging).await {
            invalidate_sqlserver_pool_after_staging_cleanup_failure(state, pool_key, client, &staging_name, &error)
                .await;
            *db_write_ms += started_at.elapsed().as_millis();
            return Err(ImportRowsBatchError::before_write(format!(
                "SQL Server bulk load staged {bulk_count} rows; expected {}; staging cleanup failed: {error}",
                rows.len()
            )));
        }
        *db_write_ms += started_at.elapsed().as_millis();
        return Err(ImportRowsBatchError::before_write(format!(
            "SQL Server bulk load staged {bulk_count} rows; expected {}",
            rows.len()
        )));
    }

    if is_cancelled(import_id).await {
        *statement_count += 1;
        if let Err(error) = crate::db::sqlserver::execute_query(&mut client, &sql.drop_staging).await {
            invalidate_sqlserver_pool_after_staging_cleanup_failure(state, pool_key, client, &staging_name, &error)
                .await;
        }
        *db_write_ms += started_at.elapsed().as_millis();
        return Err(ImportRowsBatchError::cancelled(0));
    }

    *statement_count += 1;
    let write_result = crate::db::sqlserver::execute_batch(&mut client, &sql.write_target).await;
    *statement_count += 1;
    if let Err(error) = crate::db::sqlserver::execute_query(&mut client, &sql.drop_staging).await {
        let batch_error = sqlserver_staging_cleanup_error_after_target_write(
            write_result.as_ref().err().map(String::as_str),
            rows.len(),
            &error,
        );
        invalidate_sqlserver_pool_after_staging_cleanup_failure(state, pool_key, client, &staging_name, &error).await;
        *db_write_ms += started_at.elapsed().as_millis();
        return Err(batch_error);
    }
    drop(client);
    *db_write_ms += started_at.elapsed().as_millis();

    if let Err(error) = write_result {
        return Err(ImportRowsBatchError::before_write(error));
    }
    Ok(rows.len())
}

/// Core import logic. Returns (rows_imported, total_rows).
/// `progress_callback` is invoked for progress updates.
pub async fn import_table_file_core<F>(
    state: &AppState,
    request: &TableImportRequest,
    db_type: &DatabaseType,
    pool_key: &str,
    is_cancelled: impl Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>>,
    mut progress_callback: F,
) -> Result<TableImportSummary, String>
where
    F: FnMut(TableImportProgress),
{
    crate::query::mysql_data_charset_policy::reject_operation(
        state,
        &request.connection_id,
        crate::query::mysql_data_charset_policy::READ_ONLY,
    )
    .await?;
    let started_at = Instant::now();
    let mut db_write_ms = 0u128;
    let mut statement_count = 0usize;
    let (default_batch_size, jdbc_quote, target_is_opengauss) = {
        let configs = state.configs.read().await;
        let config = configs.get(&request.connection_id);
        let profile = config.and_then(|config| config.driver_profile.as_deref());
        (
            default_import_batch_size(db_type, profile),
            config.and_then(jdbc_import_identifier_quote),
            crate::transfer::is_opengauss_quote_config(db_type, profile),
        )
    };
    let batch_size = if *db_type == DatabaseType::Turso && request.continue_on_error {
        // One result per source row lets us skip a confirmed rejection without replaying any writes.
        1
    } else if request.batch_size == 0 {
        default_batch_size
    } else {
        request.batch_size
    };
    // Mark the import's pool busy for the whole run. A session-scoped pool keeps a single
    // connection, and the transactional batch path holds it for an entire chunk, so the
    // keepalive probe cannot check out a connection on time. Without this registration the
    // probe treats that healthy-but-busy pool as dead, invalidates it, and the next chunk
    // fails with "Connection not found for transaction".
    let import_execution_id = table_import_execution_id(&request.import_id);
    let _import_activity = state.running_queries.register(import_execution_id.clone());
    state.running_queries.set_pool_key(&import_execution_id, pool_key);
    state.touch_pool_activity(pool_key).await;
    let _activity_touch = state.pool_activity_touch(pool_key);
    let kingbase_oracle_mode = kingbase_oracle_compatibility_mode(state, pool_key, db_type).await;
    let opengauss_quote = if target_is_opengauss {
        match opengauss_import_identifier_quote(state, &request.connection_id, pool_key, db_type).await {
            Ok(quote) => Some(quote),
            Err(error) => return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error)),
        }
    } else {
        None
    };
    let identifier_quote = opengauss_quote.as_deref().or(jdbc_quote);
    let conflict_policy = request.effective_conflict_policy();
    if let Err(error) = validate_update_existing_target(conflict_policy, db_type, request.create_table) {
        return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
    }
    let source_format = match effective_source_format(&request.file_path, request.source_format) {
        Ok(format) => format,
        Err(error) => {
            return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
        }
    };

    if let Err(error) = tokio::fs::metadata(&request.file_path).await {
        return Err(emit_import_error(
            &mut progress_callback,
            request,
            0,
            0,
            started_at,
            format!("Import source is no longer available: {error}"),
        ));
    }
    let duckdb_context =
        match duckdb_import_context_for_source(state, pool_key, db_type, &request.database, source_format).await {
            Ok(context) => context,
            Err(error) => return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error)),
        };
    let import_sql_hard_limit = mysql_import_sql_hard_limit(state, pool_key).await;
    let prepared_source = validated_prepared_import_source(request, source_format);
    let prepared_source_total_exact =
        prepared_source.is_some() && request.prepared_source.as_ref().is_some_and(|prepared| prepared.total_rows_exact);

    // Validate the entire text source before writing so a malformed tail cannot leave partial batches behind.
    let validated_text_encoding = if source_format.is_delimited() {
        let total_bytes = tokio::fs::metadata(&request.file_path).await.map(|metadata| metadata.len()).unwrap_or(0);
        progress_callback(import_progress_with_details(
            &request.import_id,
            TableImportStatus::Running,
            TableImportPhase::DetectingEncoding,
            0,
            0,
            false,
            0,
            total_bytes,
            started_at,
            None,
        ));
        let mut last_encoding_progress_emit = Instant::now() - IMPORT_PROGRESS_INTERVAL;
        let path = request.file_path.clone();
        let requested_encoding = request.parse_options.encoding;
        let (encoding_progress_sender, mut encoding_progress_receiver) = tokio::sync::mpsc::channel(16);
        let validation = tokio::task::spawn_blocking(move || {
            let mut last_progress_send = Instant::now() - IMPORT_PROGRESS_INTERVAL;
            resolve_and_validate_text_encoding_from_file(&path, requested_encoding, |bytes_read| {
                if last_progress_send.elapsed() >= IMPORT_PROGRESS_INTERVAL
                    || (total_bytes > 0 && bytes_read >= total_bytes)
                {
                    let _ = encoding_progress_sender.blocking_send(bytes_read);
                    last_progress_send = Instant::now();
                }
            })
        });
        while let Some(bytes_read) = encoding_progress_receiver.recv().await {
            if last_encoding_progress_emit.elapsed() >= IMPORT_PROGRESS_INTERVAL
                || (total_bytes > 0 && bytes_read >= total_bytes)
            {
                progress_callback(import_progress_with_details(
                    &request.import_id,
                    TableImportStatus::Running,
                    TableImportPhase::DetectingEncoding,
                    0,
                    0,
                    false,
                    bytes_read.min(total_bytes),
                    total_bytes,
                    started_at,
                    None,
                ));
                last_encoding_progress_emit = Instant::now();
            }
        }
        let validation = match validation.await {
            Ok(validation) => validation,
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error.to_string()));
            }
        };
        match validation {
            Ok(resolved) => Some(resolved),
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
            }
        }
    } else {
        None
    };
    let mut import_parse_options = request.parse_options.clone();
    if let Some((encoding, _)) = validated_text_encoding {
        import_parse_options.encoding = Some(encoding);
    } else if source_format == TableImportSourceFormat::Sql {
        if let Some(encoding) = prepared_source.as_ref().and_then(|prepared| prepared.effective_encoding) {
            import_parse_options.encoding = Some(encoding);
        }
    }

    let mut create_table_sample: Option<ParsedImportFile> = None;
    let mut created_column_types: Option<Vec<(String, String)>> = None;
    if request.create_table {
        if matches!(request.mode, TableImportMode::Truncate) {
            return Err(emit_import_error(
                &mut progress_callback,
                request,
                0,
                0,
                started_at,
                "Cannot truncate a table that is being created by the import",
            ));
        }
        let parsed = match prepared_create_table_sample(prepared_source.as_ref(), prepared_source_total_exact) {
            Some(prepared) => prepared.clone(),
            None => match parse_import_preview_file_with_context(
                &request.file_path,
                source_format,
                &import_parse_options,
                CREATE_TABLE_INFERENCE_ROWS,
                duckdb_context.as_ref(),
            )
            .await
            {
                Ok((parsed, _, _)) => parsed,
                Err(error) => {
                    return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
                }
            },
        };
        let total_rows = parsed.total_rows;
        let plan = match build_import_create_table_plan_with_identifier_quote(
            &parsed,
            &request.mappings,
            &request.table,
            &request.schema,
            db_type,
            identifier_quote,
        ) {
            Ok(plan) => plan,
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
            }
        };
        // The table must be created before streaming rows so existing import batching
        // can reuse the same INSERT path and database-specific value escaping.
        if let Err(error) =
            execute_import_statement(state, pool_key, &plan.sql, &mut db_write_ms, &mut statement_count).await
        {
            return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
        }
        created_column_types =
            Some(plan.columns.iter().map(|column| (column.name.clone(), column.data_type.clone())).collect());
        create_table_sample = Some(parsed);
    }

    let target_columns = match get_columns_for_transfer(
        state,
        pool_key,
        &request.connection_id,
        &request.database,
        &request.schema,
        &request.table,
        None,
    )
    .await
    {
        Ok(columns) => columns,
        Err(error) if conflict_policy == TableImportConflictPolicy::UpdateExisting => {
            return Err(emit_import_error(
                &mut progress_callback,
                request,
                0,
                0,
                started_at,
                format!("Update-existing import could not load target primary-key metadata: {error}"),
            ));
        }
        Err(_) => Vec::new(),
    };
    let primary_key_columns =
        match update_existing_primary_key_columns(conflict_policy, &request.mappings, &target_columns, db_type) {
            Ok(columns) => columns,
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
            }
        };
    let mut target_column_types =
        target_columns.iter().map(|column| (column.name.clone(), column.data_type.clone())).collect::<Vec<_>>();
    if target_column_types.is_empty() {
        target_column_types = created_column_types.clone().unwrap_or_default();
    }

    if source_format.is_delimited() {
        let parsed = if let Some(parsed) = create_table_sample.clone().or_else(|| prepared_source.clone()) {
            parsed
        } else {
            match parse_import_preview_file_with_options(&request.file_path, source_format, &import_parse_options, 1)
                .await
            {
                Ok((parsed, _, _)) => parsed,
                Err(error) => {
                    return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
                }
            }
        };
        let known_total_rows = prepared_source_total_exact.then_some(parsed.total_rows);
        let progress_total_rows = known_total_rows.unwrap_or_default();
        let total_rows = progress_total_rows;
        let total_rows_exact = known_total_rows.is_some();
        if let Err(error) = mapping_indexes_for_columns(&parsed.columns, &request.mappings) {
            return Err(emit_import_error(&mut progress_callback, request, 0, progress_total_rows, started_at, error));
        }

        let total_bytes = tokio::fs::metadata(&request.file_path).await.map(|metadata| metadata.len()).unwrap_or(0);

        let (resolved_encoding, _) =
            validated_text_encoding.ok_or_else(|| "Delimited import encoding was not validated".to_string())?;
        let mut streaming_options = import_parse_options.clone();
        streaming_options.encoding = Some(resolved_encoding);
        progress_callback(import_progress_with_details(
            &request.import_id,
            TableImportStatus::Running,
            TableImportPhase::Reading,
            0,
            progress_total_rows,
            known_total_rows.is_some(),
            0,
            total_bytes,
            started_at,
            None,
        ));
        let effective_batch_size = effective_import_batch_size(db_type, batch_size);
        let (sender, mut receiver) = tokio::sync::mpsc::channel::<Result<DelimitedStreamMessage, String>>(2);
        let path = request.file_path.clone();
        let producer_options = streaming_options.clone();
        // Limit buffered data for the larger defaults without changing other targets' batch boundaries.
        let target_batch_bytes = delimited_batch_target_bytes(db_type, default_batch_size);
        let producer = tokio::task::spawn_blocking(move || {
            stream_delimited_rows_to_channel(
                &path,
                source_format,
                &producer_options,
                effective_batch_size,
                target_batch_bytes,
                sender,
            )
        });
        let columns = match receiver.recv().await {
            Some(Ok(DelimitedStreamMessage::Header(columns))) => columns,
            Some(Ok(_)) => {
                drop(receiver);
                let _ = producer.await;
                return Err(emit_import_error(
                    &mut progress_callback,
                    request,
                    0,
                    total_rows,
                    started_at,
                    "Delimited stream did not provide a header before data rows",
                ));
            }
            Some(Err(error)) => {
                let _ = producer.await;
                return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
            }
            None => {
                let error = producer
                    .await
                    .map_err(|error| error.to_string())?
                    .err()
                    .unwrap_or_else(|| "Delimited stream ended before providing a header".to_string());
                return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
            }
        };
        if columns.is_empty() {
            drop(receiver);
            let _ = producer.await;
            return Err(emit_import_error(
                &mut progress_callback,
                request,
                0,
                total_rows,
                started_at,
                "Import file has no columns in the selected row range",
            ));
        }
        if let Err(error) = mapping_indexes_for_columns(&columns, &request.mappings) {
            drop(receiver);
            let _ = producer.await;
            return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
        }
        let compiled_plan = if *db_type == DatabaseType::CloudflareD1 {
            None
        } else {
            match compile_import_plan(&columns, &request.mappings, &target_column_types) {
                Ok(plan) => Some(plan),
                Err(error) => {
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
                }
            }
        };
        let sqlserver_bulk_plan = sqlserver_bulk_import_plan_for_pool(
            state,
            pool_key,
            db_type,
            compiled_plan.as_ref(),
            &request.table,
            &request.schema,
        )
        .await;
        let allow_postgres_copy = *db_type == DatabaseType::Postgres
            && !target_is_opengauss
            && postgres_copy_fast_path_eligible(state, pool_key, &request.table, &request.schema).await;
        let mut postgres_copy_accumulator = postgres_copy_accumulator_for_plan(
            allow_postgres_copy,
            compiled_plan.as_ref(),
            &request.table,
            &request.schema,
            identifier_quote,
        );
        let mut sqlite_append_transaction =
            sqlite_append_transaction_for_import(&request.mode, db_type, request.continue_on_error);
        // Continue-on-error skips the chunk-wide transaction, so the truncate
        // must run on its own (below) or it would never execute.
        let mut pending_truncate = matches!(request.mode, TableImportMode::Truncate)
            && supports_transactional_import_truncate(db_type)
            && !request.continue_on_error;
        let mut table_truncated = false;
        if matches!(request.mode, TableImportMode::Truncate) && !pending_truncate {
            let sql = import_truncate_sql(&request.table, &request.schema, db_type, identifier_quote);
            if let Err(error) =
                execute_import_statement(state, pool_key, &sql, &mut db_write_ms, &mut statement_count).await
            {
                drop(receiver);
                let _ = producer.await;
                return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
            }
            // The truncate committed on its own, so no later failure can roll it back.
            table_truncated = true;
        }
        let mut rows_imported = 0usize;
        let mut import_failures = ImportFailureSink::new(&request.table);
        let mut sequence_offset = 0usize;
        let mut last_bytes_read = 0u64;
        let mut last_progress_emit = Instant::now();
        loop {
            let message = match receiver.recv().await {
                Some(message) => message,
                None => break,
            };
            match message {
                Ok(DelimitedStreamMessage::Header(_)) => {}
                Ok(DelimitedStreamMessage::Rows { rows, bytes_read }) => {
                    last_bytes_read = last_bytes_read.max(bytes_read);
                    if is_cancelled(&request.import_id).await {
                        drop(receiver);
                        let _ = producer.await;
                        progress_callback(with_import_failures(
                            import_progress_with_details(
                                &request.import_id,
                                TableImportStatus::Cancelled,
                                TableImportPhase::Done,
                                rows_imported,
                                total_rows,
                                total_rows_exact,
                                last_bytes_read.min(total_bytes),
                                total_bytes,
                                started_at,
                                None,
                            ),
                            &import_failures,
                        ));
                        return Err("Import cancelled".to_string());
                    }
                    let row_count = match execute_import_rows_batch(
                        state,
                        pool_key,
                        &request.import_id,
                        &is_cancelled,
                        &request.connection_id,
                        &request.database,
                        &rows,
                        compiled_plan.as_ref(),
                        sqlserver_bulk_plan.as_ref(),
                        &columns,
                        &request.mappings,
                        &target_column_types,
                        &request.table,
                        &request.schema,
                        db_type,
                        &request.mode,
                        pending_truncate,
                        &mut postgres_copy_accumulator,
                        &mut sqlite_append_transaction,
                        kingbase_oracle_mode,
                        identifier_quote,
                        conflict_policy,
                        &primary_key_columns,
                        request.date_time_format.as_deref(),
                        import_sql_hard_limit,
                        sequence_offset,
                        request.continue_on_error,
                        &mut import_failures,
                        &mut db_write_ms,
                        &mut statement_count,
                    )
                    .await
                    {
                        Ok(row_count) => {
                            sequence_offset += rows.len();
                            row_count
                        }
                        Err(error) => {
                            drop(receiver);
                            let _ = producer.await;
                            rows_imported = rows_imported.saturating_add(error.rows_imported);
                            if error.cancelled {
                                progress_callback(with_import_failures(
                                    import_progress_with_details(
                                        &request.import_id,
                                        TableImportStatus::Cancelled,
                                        TableImportPhase::Done,
                                        rows_imported,
                                        total_rows,
                                        total_rows_exact,
                                        last_bytes_read.min(total_bytes),
                                        total_bytes,
                                        started_at,
                                        None,
                                    ),
                                    &import_failures,
                                ));
                                return Err(error.message);
                            }
                            return Err(emit_import_error_with_total_rows_exact_with_failures(
                                &mut progress_callback,
                                request,
                                rows_imported,
                                total_rows,
                                total_rows_exact,
                                started_at,
                                append_truncate_note(error.message, table_truncated),
                                &import_failures,
                            ));
                        }
                    };
                    rows_imported = rows_imported.saturating_add(row_count);
                    pending_truncate = false;
                    if let Some(known_total_rows) = known_total_rows {
                        rows_imported = rows_imported.min(known_total_rows);
                    }
                    if last_progress_emit.elapsed() >= IMPORT_PROGRESS_INTERVAL {
                        progress_callback(import_progress_with_details(
                            &request.import_id,
                            TableImportStatus::Running,
                            TableImportPhase::Writing,
                            rows_imported,
                            total_rows,
                            total_rows_exact,
                            last_bytes_read.min(total_bytes),
                            total_bytes,
                            started_at,
                            None,
                        ));
                        last_progress_emit = Instant::now();
                    }
                }
                Ok(DelimitedStreamMessage::Done) => break,
                Err(error) => {
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error_with_failures(
                        &mut progress_callback,
                        request,
                        rows_imported,
                        total_rows,
                        started_at,
                        append_truncate_note(error, table_truncated),
                        &import_failures,
                    ));
                }
            }
        }
        match producer.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    total_rows,
                    started_at,
                    append_truncate_note(error, table_truncated),
                    &import_failures,
                ));
            }
            Err(error) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    total_rows,
                    started_at,
                    append_truncate_note(error.to_string(), table_truncated),
                    &import_failures,
                ));
            }
        }
        rows_imported = finish_sqlite_append_transaction(
            state,
            pool_key,
            request,
            &is_cancelled,
            &mut sqlite_append_transaction,
            rows_imported,
            total_rows,
            started_at,
            &mut db_write_ms,
            &mut statement_count,
            &mut progress_callback,
        )
        .await?;
        let flushed_rows = match flush_pending_postgres_copy(
            state,
            pool_key,
            &request.import_id,
            &is_cancelled,
            &mut postgres_copy_accumulator,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        {
            Ok(rows) => rows,
            Err(error) if error.cancelled => {
                progress_callback(with_import_failures(
                    import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Cancelled,
                        TableImportPhase::Done,
                        rows_imported,
                        total_rows,
                        total_rows_exact,
                        last_bytes_read.min(total_bytes),
                        total_bytes,
                        started_at,
                        None,
                    ),
                    &import_failures,
                ));
                return Err(error.message);
            }
            Err(error) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    total_rows,
                    started_at,
                    append_truncate_note(error.message, table_truncated),
                    &import_failures,
                ));
            }
        };
        rows_imported = rows_imported.saturating_add(flushed_rows);
        if let Some(known_total_rows) = known_total_rows {
            rows_imported = rows_imported.min(known_total_rows);
        }

        progress_callback(with_import_failures(
            import_progress_with_details(
                &request.import_id,
                TableImportStatus::Done,
                TableImportPhase::Done,
                rows_imported,
                sequence_offset,
                true,
                total_bytes,
                total_bytes,
                started_at,
                None,
            ),
            &import_failures,
        ));
        log_import_metrics(request, source_format, rows_imported, started_at, db_write_ms, statement_count);

        return Ok(import_summary_with_failures(
            &request.import_id,
            rows_imported,
            sequence_offset,
            started_at,
            &import_failures,
        ));
    }

    if source_format == TableImportSourceFormat::Excel && excel_path_streams_incrementally(&request.file_path) {
        let total_bytes = tokio::fs::metadata(&request.file_path).await.map(|metadata| metadata.len()).unwrap_or(0);
        progress_callback(import_progress_with_details(
            &request.import_id,
            TableImportStatus::Running,
            TableImportPhase::Reading,
            0,
            0,
            false,
            0,
            total_bytes,
            started_at,
            None,
        ));
        let effective_batch_size = effective_import_batch_size(db_type, batch_size);
        let expected_columns =
            create_table_sample.as_ref().or(prepared_source.as_ref()).map(|source| source.columns.clone());
        let text_source_columns = textual_source_columns_for_import(&request.mappings, &target_column_types);
        // No truncate, INSERT, or COPY may run until the selected worksheet parses to EOF.
        let mut last_xlsx_read_bytes = 0u64;
        let validated_columns = match validate_xlsx_worksheet_for_import(
            request.file_path.clone(),
            request.parse_options.clone(),
            expected_columns.clone(),
            text_source_columns.clone(),
            &request.import_id,
            &is_cancelled,
            |bytes_read| {
                last_xlsx_read_bytes =
                    last_xlsx_read_bytes.max(xlsx_import_pass_progress(bytes_read, total_bytes, false));
                progress_callback(import_progress_with_details(
                    &request.import_id,
                    TableImportStatus::Running,
                    TableImportPhase::Reading,
                    0,
                    0,
                    false,
                    last_xlsx_read_bytes,
                    total_bytes,
                    started_at,
                    None,
                ));
            },
        )
        .await
        {
            Ok(columns) => columns,
            Err(error) if error == "Import cancelled" => {
                progress_callback(import_progress_with_details(
                    &request.import_id,
                    TableImportStatus::Cancelled,
                    TableImportPhase::Done,
                    0,
                    0,
                    false,
                    last_xlsx_read_bytes,
                    total_bytes,
                    started_at,
                    None,
                ));
                return Err(error);
            }
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
            }
        };
        let expected_columns = Some(validated_columns);
        // Full-sheet validation can take long enough for the user to cancel. Recheck before
        // starting the producer or executing a non-transactional truncate.
        if is_cancelled(&request.import_id).await {
            progress_callback(import_progress_with_details(
                &request.import_id,
                TableImportStatus::Cancelled,
                TableImportPhase::Done,
                0,
                0,
                false,
                last_xlsx_read_bytes,
                total_bytes,
                started_at,
                None,
            ));
            return Err("Import cancelled".to_string());
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel::<Result<XlsxStreamMessage, String>>(2);
        let producer_cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_producer = producer_cancelled.clone();
        let path = request.file_path.clone();
        let options = request.parse_options.clone();
        let producer = tokio::task::spawn_blocking(move || {
            stream_xlsx_rows_to_channel_with_control(
                &path,
                &options,
                effective_batch_size,
                expected_columns,
                text_source_columns,
                false,
                sender,
                cancelled_for_producer,
            )
        });
        let columns = loop {
            let message = match receive_xlsx_stream_message(
                &mut receiver,
                &request.import_id,
                &is_cancelled,
                &producer_cancelled,
            )
            .await
            {
                Ok(Some(message)) => message,
                Ok(None) => {
                    let error = producer
                        .await
                        .map_err(|error| error.to_string())?
                        .err()
                        .unwrap_or_else(|| "Excel stream ended before providing a header".to_string());
                    return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
                }
                Err(()) => {
                    drop(receiver);
                    let _ = producer.await;
                    progress_callback(import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Cancelled,
                        TableImportPhase::Done,
                        0,
                        0,
                        false,
                        last_xlsx_read_bytes,
                        total_bytes,
                        started_at,
                        None,
                    ));
                    return Err("Import cancelled".to_string());
                }
            };
            match message {
                Ok(XlsxStreamMessage::Header(columns)) => break columns,
                Ok(XlsxStreamMessage::Progress(bytes_read)) => {
                    last_xlsx_read_bytes =
                        last_xlsx_read_bytes.max(xlsx_import_pass_progress(bytes_read, total_bytes, true));
                    progress_callback(import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Running,
                        TableImportPhase::Reading,
                        0,
                        0,
                        false,
                        last_xlsx_read_bytes,
                        total_bytes,
                        started_at,
                        None,
                    ));
                }
                Ok(_) => {
                    producer_cancelled.store(true, Ordering::Release);
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error(
                        &mut progress_callback,
                        request,
                        0,
                        0,
                        started_at,
                        "Excel stream did not provide a header before data rows",
                    ));
                }
                Err(error) => {
                    producer_cancelled.store(true, Ordering::Release);
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
                }
            }
        };
        if columns.is_empty() {
            producer_cancelled.store(true, Ordering::Release);
            drop(receiver);
            let _ = producer.await;
            return Err(emit_import_error(
                &mut progress_callback,
                request,
                0,
                0,
                started_at,
                "Import file has no columns in the selected row range",
            ));
        }
        if let Err(error) = mapping_indexes_for_columns(&columns, &request.mappings) {
            producer_cancelled.store(true, Ordering::Release);
            drop(receiver);
            let _ = producer.await;
            return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
        }
        let compiled_plan = if *db_type == DatabaseType::CloudflareD1 {
            None
        } else {
            match compile_import_plan(&columns, &request.mappings, &target_column_types) {
                Ok(plan) => Some(plan),
                Err(error) => {
                    producer_cancelled.store(true, Ordering::Release);
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
                }
            }
        };
        let sqlserver_bulk_plan = sqlserver_bulk_import_plan_for_pool(
            state,
            pool_key,
            db_type,
            compiled_plan.as_ref(),
            &request.table,
            &request.schema,
        )
        .await;
        let allow_postgres_copy = *db_type == DatabaseType::Postgres
            && !target_is_opengauss
            && postgres_copy_fast_path_eligible(state, pool_key, &request.table, &request.schema).await;
        let mut postgres_copy_accumulator = postgres_copy_accumulator_for_plan(
            allow_postgres_copy,
            compiled_plan.as_ref(),
            &request.table,
            &request.schema,
            identifier_quote,
        );
        let mut sqlite_append_transaction =
            sqlite_append_transaction_for_import(&request.mode, db_type, request.continue_on_error);
        // Continue-on-error skips the chunk-wide transaction, so the truncate
        // must run on its own (below) or it would never execute.
        let mut pending_truncate = matches!(request.mode, TableImportMode::Truncate)
            && supports_transactional_import_truncate(db_type)
            && !request.continue_on_error;
        let mut table_truncated = false;
        if matches!(request.mode, TableImportMode::Truncate) && !pending_truncate {
            let sql = import_truncate_sql(&request.table, &request.schema, db_type, identifier_quote);
            if let Err(error) =
                execute_import_statement(state, pool_key, &sql, &mut db_write_ms, &mut statement_count).await
            {
                producer_cancelled.store(true, Ordering::Release);
                drop(receiver);
                let _ = producer.await;
                return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
            }
            // The truncate committed on its own, so no later failure can roll it back.
            table_truncated = true;
        }
        let mut rows_imported = 0usize;
        let mut import_failures = ImportFailureSink::new(&request.table);
        let mut sequence_offset = 0usize;
        loop {
            let message = match receive_xlsx_stream_message(
                &mut receiver,
                &request.import_id,
                &is_cancelled,
                &producer_cancelled,
            )
            .await
            {
                Ok(Some(message)) => message,
                Ok(None) => break,
                Err(()) => {
                    drop(receiver);
                    let _ = producer.await;
                    progress_callback(with_import_failures(
                        import_progress_with_details(
                            &request.import_id,
                            TableImportStatus::Cancelled,
                            TableImportPhase::Done,
                            rows_imported,
                            0,
                            false,
                            last_xlsx_read_bytes,
                            total_bytes,
                            started_at,
                            None,
                        ),
                        &import_failures,
                    ));
                    return Err("Import cancelled".to_string());
                }
            };
            match message {
                Ok(XlsxStreamMessage::Header(_)) => {}
                Ok(XlsxStreamMessage::Rows(rows)) => {
                    if is_cancelled(&request.import_id).await {
                        producer_cancelled.store(true, Ordering::Release);
                        drop(receiver);
                        let _ = producer.await;
                        progress_callback(with_import_failures(
                            import_progress_with_details(
                                &request.import_id,
                                TableImportStatus::Cancelled,
                                TableImportPhase::Done,
                                rows_imported,
                                0,
                                false,
                                last_xlsx_read_bytes,
                                total_bytes,
                                started_at,
                                None,
                            ),
                            &import_failures,
                        ));
                        return Err("Import cancelled".to_string());
                    }
                    let row_count = match execute_import_rows_batch(
                        state,
                        pool_key,
                        &request.import_id,
                        &is_cancelled,
                        &request.connection_id,
                        &request.database,
                        &rows,
                        compiled_plan.as_ref(),
                        sqlserver_bulk_plan.as_ref(),
                        &columns,
                        &request.mappings,
                        &target_column_types,
                        &request.table,
                        &request.schema,
                        db_type,
                        &request.mode,
                        pending_truncate,
                        &mut postgres_copy_accumulator,
                        &mut sqlite_append_transaction,
                        kingbase_oracle_mode,
                        identifier_quote,
                        conflict_policy,
                        &primary_key_columns,
                        request.date_time_format.as_deref(),
                        import_sql_hard_limit,
                        sequence_offset,
                        request.continue_on_error,
                        &mut import_failures,
                        &mut db_write_ms,
                        &mut statement_count,
                    )
                    .await
                    {
                        Ok(row_count) => {
                            sequence_offset += rows.len();
                            row_count
                        }
                        Err(error) => {
                            producer_cancelled.store(true, Ordering::Release);
                            drop(receiver);
                            let _ = producer.await;
                            rows_imported = rows_imported.saturating_add(error.rows_imported);
                            if error.cancelled {
                                progress_callback(with_import_failures(
                                    import_progress_with_details(
                                        &request.import_id,
                                        TableImportStatus::Cancelled,
                                        TableImportPhase::Done,
                                        rows_imported,
                                        0,
                                        false,
                                        0,
                                        total_bytes,
                                        started_at,
                                        None,
                                    ),
                                    &import_failures,
                                ));
                                return Err(error.message);
                            }
                            return Err(emit_import_error_with_total_rows_exact_with_failures(
                                &mut progress_callback,
                                request,
                                rows_imported,
                                0,
                                false,
                                started_at,
                                append_truncate_note(error.message, table_truncated),
                                &import_failures,
                            ));
                        }
                    };
                    rows_imported = rows_imported.saturating_add(row_count);
                    pending_truncate = false;
                    progress_callback(import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Running,
                        TableImportPhase::Writing,
                        rows_imported,
                        0,
                        false,
                        0,
                        total_bytes,
                        started_at,
                        None,
                    ));
                }
                Ok(XlsxStreamMessage::Progress(bytes_read)) => {
                    last_xlsx_read_bytes =
                        last_xlsx_read_bytes.max(xlsx_import_pass_progress(bytes_read, total_bytes, true));
                    progress_callback(import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Running,
                        TableImportPhase::Writing,
                        rows_imported,
                        0,
                        false,
                        last_xlsx_read_bytes,
                        total_bytes,
                        started_at,
                        None,
                    ));
                }
                Ok(XlsxStreamMessage::Done) => break,
                Err(error) => {
                    producer_cancelled.store(true, Ordering::Release);
                    drop(receiver);
                    let _ = producer.await;
                    return Err(emit_import_error_with_failures(
                        &mut progress_callback,
                        request,
                        rows_imported,
                        0,
                        started_at,
                        append_truncate_note(error, table_truncated),
                        &import_failures,
                    ));
                }
            }
        }
        match producer.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    0,
                    started_at,
                    append_truncate_note(error, table_truncated),
                    &import_failures,
                ));
            }
            Err(error) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    0,
                    started_at,
                    append_truncate_note(error.to_string(), table_truncated),
                    &import_failures,
                ));
            }
        }
        rows_imported = finish_sqlite_append_transaction(
            state,
            pool_key,
            request,
            &is_cancelled,
            &mut sqlite_append_transaction,
            rows_imported,
            0,
            started_at,
            &mut db_write_ms,
            &mut statement_count,
            &mut progress_callback,
        )
        .await?;
        let flushed_rows = match flush_pending_postgres_copy(
            state,
            pool_key,
            &request.import_id,
            &is_cancelled,
            &mut postgres_copy_accumulator,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        {
            Ok(rows) => rows,
            Err(error) if error.cancelled => {
                progress_callback(with_import_failures(
                    import_progress_with_details(
                        &request.import_id,
                        TableImportStatus::Cancelled,
                        TableImportPhase::Done,
                        rows_imported,
                        0,
                        false,
                        total_bytes,
                        total_bytes,
                        started_at,
                        None,
                    ),
                    &import_failures,
                ));
                return Err(error.message);
            }
            Err(error) => {
                return Err(emit_import_error_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    0,
                    started_at,
                    append_truncate_note(error.message, table_truncated),
                    &import_failures,
                ));
            }
        };
        rows_imported = rows_imported.saturating_add(flushed_rows);
        progress_callback(with_import_failures(
            import_progress_with_details(
                &request.import_id,
                TableImportStatus::Done,
                TableImportPhase::Done,
                rows_imported,
                sequence_offset,
                true,
                total_bytes,
                total_bytes,
                started_at,
                None,
            ),
            &import_failures,
        ));
        log_import_metrics(request, source_format, rows_imported, started_at, db_write_ms, statement_count);
        return Ok(import_summary_with_failures(
            &request.import_id,
            rows_imported,
            sequence_offset,
            started_at,
            &import_failures,
        ));
    }

    let total_bytes = tokio::fs::metadata(&request.file_path).await.map(|metadata| metadata.len()).unwrap_or(0);
    progress_callback(import_progress_with_details(
        &request.import_id,
        TableImportStatus::Running,
        TableImportPhase::Reading,
        0,
        0,
        false,
        0,
        total_bytes,
        started_at,
        None,
    ));
    let text_source_columns = textual_source_columns_for_import(&request.mappings, &target_column_types);
    let effective_batch_size = effective_import_batch_size(db_type, batch_size);
    let mut row_source = match ImportRowSource::open(
        &request.file_path,
        source_format,
        &import_parse_options,
        text_source_columns,
        effective_batch_size,
        duckdb_context.clone(),
    )
    .await
    {
        Ok(source) => source,
        Err(error) => {
            return Err(emit_import_error(&mut progress_callback, request, 0, 0, started_at, error));
        }
    };

    let total_rows = row_source.total_rows();
    let total_rows_exact = row_source.total_rows_known();
    // 流式来源在读完之前不知道总行数，进度与计数都不能按已知总数裁剪。
    let total_rows_cap = if total_rows_exact { total_rows } else { usize::MAX };
    let source_columns = match row_source.columns() {
        Ok(columns) => columns,
        Err(error) => {
            return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
        }
    };
    if let Err(error) = mapping_indexes_for_columns(&source_columns, &request.mappings) {
        return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
    }
    if total_rows_exact {
        progress_callback(import_progress_with_details(
            &request.import_id,
            TableImportStatus::Running,
            TableImportPhase::Writing,
            0,
            total_rows,
            true,
            total_bytes,
            total_bytes,
            started_at,
            None,
        ));
    } else {
        progress_callback(import_progress_with_details(
            &request.import_id,
            TableImportStatus::Running,
            TableImportPhase::Writing,
            0,
            total_rows,
            false,
            row_source.bytes_read(total_bytes),
            total_bytes,
            started_at,
            None,
        ));
    }
    let mut last_progress_emit = Instant::now();

    let compiled_plan = if *db_type == DatabaseType::CloudflareD1 {
        None
    } else {
        match compile_import_plan(&source_columns, &request.mappings, &target_column_types) {
            Ok(plan) => Some(plan.with_sql_hex_literals(row_source.sql_hex_literals())),
            Err(error) => {
                return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
            }
        }
    };
    let sqlserver_bulk_plan = sqlserver_bulk_import_plan_for_pool(
        state,
        pool_key,
        db_type,
        compiled_plan.as_ref(),
        &request.table,
        &request.schema,
    )
    .await;
    let allow_postgres_copy = *db_type == DatabaseType::Postgres
        && !target_is_opengauss
        && postgres_copy_fast_path_eligible(state, pool_key, &request.table, &request.schema).await;
    let mut postgres_copy_accumulator = postgres_copy_accumulator_for_plan(
        allow_postgres_copy,
        compiled_plan.as_ref(),
        &request.table,
        &request.schema,
        identifier_quote,
    );
    let mut sqlite_append_transaction =
        sqlite_append_transaction_for_import(&request.mode, db_type, request.continue_on_error);

    // Continue-on-error skips the chunk-wide transaction, so the truncate must
    // run on its own (below) or it would never execute.
    let mut pending_truncate = matches!(request.mode, TableImportMode::Truncate)
        && supports_transactional_import_truncate(db_type)
        && !request.continue_on_error;
    let mut table_truncated = false;
    if matches!(request.mode, TableImportMode::Truncate) && !pending_truncate {
        let sql = import_truncate_sql(&request.table, &request.schema, db_type, identifier_quote);
        if let Err(error) =
            execute_import_statement(state, pool_key, &sql, &mut db_write_ms, &mut statement_count).await
        {
            return Err(emit_import_error(&mut progress_callback, request, 0, total_rows, started_at, error));
        }
        // The truncate committed on its own, so no later failure can roll it back.
        table_truncated = true;
    }

    let mut rows_imported = 0;
    let mut import_failures = ImportFailureSink::new(&request.table);
    let mut sequence_offset = 0usize;
    loop {
        let rows = match row_source.next_batch(effective_batch_size).await {
            Ok(Some(rows)) => rows,
            Ok(None) => break,
            Err(error) => {
                return Err(emit_import_error_with_total_rows_exact_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    total_rows,
                    total_rows_exact,
                    started_at,
                    append_truncate_note(error, table_truncated),
                    &import_failures,
                ));
            }
        };
        if is_cancelled(&request.import_id).await {
            progress_callback(import_cancelled_progress_with_failures(
                &request.import_id,
                rows_imported,
                total_rows,
                total_rows_exact,
                started_at,
                &import_failures,
            ));
            return Err("Import cancelled".to_string());
        }

        let row_count = match execute_import_rows_batch(
            state,
            pool_key,
            &request.import_id,
            &is_cancelled,
            &request.connection_id,
            &request.database,
            &rows,
            compiled_plan.as_ref(),
            sqlserver_bulk_plan.as_ref(),
            &source_columns,
            &request.mappings,
            &target_column_types,
            &request.table,
            &request.schema,
            db_type,
            &request.mode,
            pending_truncate,
            &mut postgres_copy_accumulator,
            &mut sqlite_append_transaction,
            kingbase_oracle_mode,
            identifier_quote,
            conflict_policy,
            &primary_key_columns,
            request.date_time_format.as_deref(),
            import_sql_hard_limit,
            sequence_offset,
            request.continue_on_error,
            &mut import_failures,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        {
            Ok(row_count) => {
                sequence_offset += rows.len();
                row_count
            }
            Err(error) => {
                rows_imported = (rows_imported + error.rows_imported).min(total_rows_cap);
                if error.cancelled {
                    progress_callback(import_cancelled_progress_with_failures(
                        &request.import_id,
                        rows_imported,
                        total_rows,
                        total_rows_exact,
                        started_at,
                        &import_failures,
                    ));
                    return Err(error.message);
                }
                return Err(emit_import_error_with_total_rows_exact_with_failures(
                    &mut progress_callback,
                    request,
                    rows_imported,
                    total_rows,
                    total_rows_exact,
                    started_at,
                    append_truncate_note(error.message, table_truncated),
                    &import_failures,
                ));
            }
        };
        rows_imported = (rows_imported + row_count).min(total_rows_cap);
        pending_truncate = false;
        if last_progress_emit.elapsed() >= IMPORT_PROGRESS_INTERVAL {
            if total_rows_exact {
                progress_callback(import_progress(
                    &request.import_id,
                    TableImportStatus::Running,
                    rows_imported,
                    total_rows,
                    started_at,
                    None,
                ));
            } else {
                progress_callback(import_progress_with_details(
                    &request.import_id,
                    TableImportStatus::Running,
                    TableImportPhase::Writing,
                    rows_imported,
                    total_rows,
                    false,
                    row_source.bytes_read(total_bytes),
                    total_bytes,
                    started_at,
                    None,
                ));
            }
            last_progress_emit = Instant::now();
        }
    }

    rows_imported = finish_sqlite_append_transaction(
        state,
        pool_key,
        request,
        &is_cancelled,
        &mut sqlite_append_transaction,
        rows_imported,
        total_rows,
        started_at,
        &mut db_write_ms,
        &mut statement_count,
        &mut progress_callback,
    )
    .await?
    .min(total_rows_cap);

    let flushed_rows = flush_pending_postgres_copy(
        state,
        pool_key,
        &request.import_id,
        &is_cancelled,
        &mut postgres_copy_accumulator,
        &mut db_write_ms,
        &mut statement_count,
    )
    .await;
    let flushed_rows = match flushed_rows {
        Ok(rows) => rows,
        Err(error) if error.cancelled => {
            progress_callback(import_cancelled_progress_with_failures(
                &request.import_id,
                rows_imported,
                total_rows,
                total_rows_exact,
                started_at,
                &import_failures,
            ));
            return Err(error.message);
        }
        Err(error) => {
            return Err(emit_import_error_with_total_rows_exact_with_failures(
                &mut progress_callback,
                request,
                rows_imported,
                total_rows,
                total_rows_exact,
                started_at,
                append_truncate_note(error.message, table_truncated),
                &import_failures,
            ));
        }
    };
    rows_imported = rows_imported.saturating_add(flushed_rows).min(total_rows_cap);

    // 流式脚本到 EOF 才能确认总行数；写入全部成功时它就是已导入的行数。
    let reported_total_rows = if total_rows_exact { total_rows } else { sequence_offset };
    progress_callback(with_import_failures(
        import_progress(
            &request.import_id,
            TableImportStatus::Done,
            rows_imported,
            reported_total_rows,
            started_at,
            None,
        ),
        &import_failures,
    ));
    log_import_metrics(request, source_format, rows_imported, started_at, db_write_ms, statement_count);

    Ok(import_summary_with_failures(
        &request.import_id,
        rows_imported,
        reported_total_rows,
        started_at,
        &import_failures,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::connection::{ConnectionConfig, DatabaseType};
    use crate::xlsx_export::{build_xlsx_workbook_multi, XlsxWorksheetData};
    use std::io::{Cursor, Write};

    fn xlsx_named_spill_files() -> std::collections::HashSet<std::path::PathBuf> {
        std::fs::read_dir(std::env::temp_dir())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("dbx-xlsx-shared-"))
            .map(|entry| entry.path())
            .collect()
    }

    #[test]
    fn parquet_extension_maps_to_the_duckdb_source_format() {
        assert_eq!(source_format_for_path("sales.PARQUET").unwrap(), TableImportSourceFormat::Parquet);
        assert_eq!(import_file_kind("sales.parquet").unwrap(), ImportFileKind::Parquet);
    }

    #[cfg(feature = "duckdb-sidecar")]
    #[test]
    fn parquet_scan_sql_escapes_paths_and_adds_offset_after_limit() {
        let sql = duckdb_parquet_scan_sql(r"C:\data\customer's.parquet", 250, Some(500));

        assert_eq!(sql, "SELECT * FROM read_parquet('C:\\data\\customer''s.parquet') LIMIT 250 OFFSET 500");
    }

    #[test]
    fn parquet_source_size_is_not_rejected_by_the_materialized_file_limit() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-parquet-limit-{}.parquet", uuid::Uuid::new_v4()));
        let file = File::create(&path).unwrap();
        file.set_len(MAX_NON_STREAMING_IMPORT_BYTES + 1).unwrap();

        ensure_non_streaming_file_size(&path.to_string_lossy(), TableImportSourceFormat::Parquet).unwrap();
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn table_import_progress_and_summary_report_elapsed_ms() {
        let started_at = std::time::Instant::now() - std::time::Duration::from_millis(25);

        let progress = import_progress("import-1", TableImportStatus::Running, 10, 20, started_at, None);
        let summary = import_summary("import-1", 20, 20, started_at);
        let progress_json = serde_json::to_value(&progress).unwrap();
        let summary_json = serde_json::to_value(&summary).unwrap();

        assert!(progress.elapsed_ms >= 25);
        assert!(summary.elapsed_ms >= progress.elapsed_ms);
        assert_eq!(progress_json["elapsedMs"], serde_json::json!(progress.elapsed_ms));
        assert_eq!(summary_json["elapsedMs"], serde_json::json!(summary.elapsed_ms));
        assert_eq!(progress_json["phase"], serde_json::json!("writing"));
        assert_eq!(progress_json["totalRowsExact"], serde_json::json!(true));
    }

    #[test]
    fn error_and_cancel_terminals_carry_recorded_failures() {
        let request: TableImportRequest = serde_json::from_value(serde_json::json!({
            "importId": "import-1",
            "connectionId": "connection-1",
            "database": "db",
            "schema": "public",
            "table": "items",
            "filePath": "items.csv",
            "mappings": [],
            "mode": "append",
            "batchSize": 500
        }))
        .unwrap();
        let mut failures = ImportFailureSink::new("items");
        failures.record(2, "value too long");
        let mut events = Vec::new();
        {
            let mut callback = |progress: TableImportProgress| events.push(progress);
            let message =
                emit_import_error_with_failures(&mut callback, &request, 1, 3, Instant::now(), "fatal", &failures);
            assert!(message.contains("fatal"));
            events.push(import_cancelled_progress_with_failures(
                &request.import_id,
                1,
                3,
                true,
                Instant::now(),
                &failures,
            ));
        }

        assert_eq!(events.len(), 2);
        assert_eq!(events[0].status, TableImportStatus::Error);
        assert_eq!(events[1].status, TableImportStatus::Cancelled);
        for event in events {
            assert_eq!(event.rows_failed, 1);
            assert_eq!(event.failures.len(), 1);
            assert_eq!(event.failures[0].table, "items");
            assert_eq!(event.failures[0].row, 2);
            assert_eq!(event.failures[0].error, "value too long");
            assert!(!event.failures_truncated);
        }
    }

    #[test]
    fn table_import_conflict_policy_preserves_legacy_skip_requests() {
        let request_json = serde_json::json!({
            "importId": "import-1",
            "connectionId": "connection-1",
            "database": "db",
            "schema": "public",
            "table": "users",
            "filePath": "users.csv",
            "mappings": [],
            "mode": "append",
            "batchSize": 500
        });

        let default_request: TableImportRequest = serde_json::from_value(request_json.clone()).unwrap();
        assert_eq!(default_request.effective_conflict_policy(), TableImportConflictPolicy::Error);

        let mut legacy_skip_json = request_json.clone();
        legacy_skip_json["skipDuplicateRows"] = serde_json::json!(true);
        let legacy_skip: TableImportRequest = serde_json::from_value(legacy_skip_json).unwrap();
        assert_eq!(legacy_skip.effective_conflict_policy(), TableImportConflictPolicy::Skip);

        let mut explicit_json = request_json;
        explicit_json["skipDuplicateRows"] = serde_json::json!(true);
        explicit_json["conflictPolicy"] = serde_json::json!("updateExisting");
        let explicit: TableImportRequest = serde_json::from_value(explicit_json).unwrap();
        assert_eq!(explicit.effective_conflict_policy(), TableImportConflictPolicy::UpdateExisting);
    }

    #[test]
    fn update_existing_progress_counts_source_rows_not_database_affected_rows() {
        assert_eq!(completed_import_rows(TableImportConflictPolicy::Error, 3, 3), 3);
        assert_eq!(completed_import_rows(TableImportConflictPolicy::Skip, 3, 1), 1);
        // MySQL reports two affected rows for a changed row handled by ON DUPLICATE KEY UPDATE.
        assert_eq!(completed_import_rows(TableImportConflictPolicy::UpdateExisting, 3, 6), 3);
    }

    #[test]
    fn update_existing_requires_supported_dialect_and_complete_primary_key_mapping() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "tenant".to_string(),
                target_column: "tenant_id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let target_columns = vec![
            crate::db::ColumnInfo { name: "tenant_id".to_string(), is_primary_key: true, ..Default::default() },
            crate::db::ColumnInfo { name: "id".to_string(), is_primary_key: true, ..Default::default() },
            crate::db::ColumnInfo { name: "name".to_string(), ..Default::default() },
        ];

        let missing_key = update_existing_primary_key_columns(
            TableImportConflictPolicy::UpdateExisting,
            &mappings,
            &target_columns,
            &DatabaseType::Postgres,
        )
        .unwrap_err();
        assert!(missing_key.contains("id"));

        let missing_metadata = update_existing_primary_key_columns(
            TableImportConflictPolicy::UpdateExisting,
            &mappings,
            &[crate::db::ColumnInfo { name: "name".to_string(), ..Default::default() }],
            &DatabaseType::Postgres,
        )
        .unwrap_err();
        assert!(missing_metadata.contains("primary-key metadata"));

        let doris_unique_columns = vec![
            crate::db::ColumnInfo {
                name: "id".to_string(),
                is_unique: true,
                is_primary_key: false,
                ..Default::default()
            },
            crate::db::ColumnInfo { name: "name".to_string(), ..Default::default() },
        ];
        // The Doris unique-key column still has to be mapped, like any key column —
        // only the key discovery itself differs (is_unique instead of is_primary_key).
        let mut doris_mappings = mappings.clone();
        doris_mappings.push(TableImportColumnMapping {
            source_column: "uid".to_string(),
            target_column: "id".to_string(),
            target_data_type: None,
            generator: None,
        });
        let doris_keys = update_existing_primary_key_columns(
            TableImportConflictPolicy::UpdateExisting,
            &doris_mappings,
            &doris_unique_columns,
            &DatabaseType::Doris,
        )
        .expect("Doris unique key column should qualify as an update-existing key");
        assert_eq!(doris_keys, vec!["id"]);

        let mysql_without_pk = update_existing_primary_key_columns(
            TableImportConflictPolicy::UpdateExisting,
            &mappings,
            &doris_unique_columns,
            &DatabaseType::Mysql,
        )
        .unwrap_err();
        assert!(mysql_without_pk.contains("primary-key metadata"));

        let unsupported =
            validate_update_existing_target(TableImportConflictPolicy::UpdateExisting, &DatabaseType::Oracle, false)
                .unwrap_err();
        assert!(unsupported.contains("not supported for oracle"));
    }

    #[test]
    fn compiled_import_plan_reuses_source_indexes_and_target_types() {
        let columns = vec!["name".to_string(), "id".to_string()];
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "user_id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "display_name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];

        let plan = compile_import_plan(
            &columns,
            &mappings,
            &[("DISPLAY_NAME".to_string(), "VARCHAR(255)".to_string()), ("user_id".to_string(), "BIGINT".to_string())],
        )
        .unwrap();

        assert_eq!(plan.column_sources, vec![ImportColumnSource::SourceIndex(1), ImportColumnSource::SourceIndex(0)]);
        assert_eq!(plan.target_columns, vec!["user_id", "display_name"]);
        assert_eq!(plan.column_types, vec![Some("BIGINT".to_string()), Some("VARCHAR(255)".to_string())]);
    }

    #[test]
    fn duplicate_import_headers_receive_stable_case_insensitive_suffixes() {
        assert_eq!(
            unique_import_headers(["Name", "name", "name", "name_1"].into_iter().map(str::to_string)),
            vec!["Name", "name_1", "name_2", "name_1_1"]
        );
        assert_eq!(
            unique_import_headers(["id", "display_name"].into_iter().map(str::to_string)),
            vec!["id", "display_name"]
        );
        let many = unique_import_headers(std::iter::repeat_n("value".to_string(), 10_000));
        assert_eq!(many.len(), 10_000);
        assert_eq!(many.last().map(String::as_str), Some("value_9999"));
    }

    #[test]
    fn prepared_import_source_is_reused_only_while_fingerprint_matches() {
        let legacy_prepared: TableImportPreparedSource = serde_json::from_value(serde_json::json!({
            "fingerprint": "legacy",
            "columns": ["id"],
            "rows": [[1]],
            "totalRows": 1
        }))
        .unwrap();
        assert!(legacy_prepared.total_rows_exact);

        let path = std::env::temp_dir().join(format!("dbx-table-import-prepared-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"id,name\n1,Ada\n").unwrap();
        let file_path = path.to_string_lossy().to_string();
        let parse_options = TableImportParseOptions::default();
        let fingerprint = import_source_fingerprint(&file_path, TableImportSourceFormat::Csv, &parse_options).unwrap();
        let request = TableImportRequest {
            import_id: "import-1".to_string(),
            connection_id: "connection-1".to_string(),
            database: "db".to_string(),
            schema: "public".to_string(),
            table: "users".to_string(),
            file_path: file_path.clone(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options,
            mappings: vec![],
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 500,
            date_time_format: None,
            prepared_source: Some(TableImportPreparedSource {
                fingerprint,
                columns: vec!["id".to_string(), "name".to_string()],
                rows: vec![vec![serde_json::json!(1), serde_json::json!("Ada")]],
                total_rows: 1,
                total_rows_exact: true,
                effective_encoding: Some(TableImportTextEncoding::Utf8),
            }),
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let prepared = validated_prepared_import_source(&request, TableImportSourceFormat::Csv).unwrap();
        assert_eq!(prepared.total_rows, 1);
        assert_eq!(prepared.columns, vec!["id", "name"]);

        std::fs::write(&path, b"id,name\n1,Ada\n2,Grace\n").unwrap();
        assert!(validated_prepared_import_source(&request, TableImportSourceFormat::Csv).is_none());
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn csv_preview_with_zero_limit_keeps_first_row_visible() {
        let path = std::env::temp_dir().join(format!("dbx-import-zero-limit-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"name\nAda\nGrace\n").unwrap();
        let preview = preview_table_import_file_with_request(TableImportPreviewRequest {
            file_path: path.to_string_lossy().into_owned(),
            source_format: Some(TableImportSourceFormat::Csv),
            preview_limit: Some(0),
            connection_id: None,
            database: None,
            source_ref: None,
            parse_options: TableImportParseOptions::default(),
        })
        .await;
        let _ = std::fs::remove_file(path);
        let preview = preview.unwrap();
        assert_eq!(preview.rows, vec![vec![serde_json::json!("Ada")]]);
        assert!(preview.additional_inference_rows.is_empty());
    }

    #[tokio::test]
    async fn sql_preview_retains_type_inference_rows_beyond_the_display_limit() {
        let path = std::env::temp_dir().join(format!("dbx-import-inference-{}.sql", uuid::Uuid::new_v4()));
        let values = (1..=100)
            .map(|id| if id == 51 { format!("({id}, 'late text')") } else { format!("({id}, {id})") })
            .collect::<Vec<_>>()
            .join(",");
        std::fs::write(&path, format!("INSERT INTO sample (id, amount) VALUES {values};")).unwrap();
        let preview = preview_table_import_file_with_request(TableImportPreviewRequest {
            file_path: path.to_string_lossy().into_owned(),
            source_format: Some(TableImportSourceFormat::Sql),
            preview_limit: Some(50),
            connection_id: None,
            database: None,
            source_ref: None,
            parse_options: TableImportParseOptions::default(),
        })
        .await;
        let _ = std::fs::remove_file(path);
        let preview = preview.unwrap();
        assert_eq!(preview.rows.len(), 50);
        assert_eq!(preview.additional_inference_rows.len(), 50);
        assert_eq!(preview.additional_inference_rows[0][1], serde_json::json!("late text"));
        let mut prepared = ParsedImportFile {
            columns: preview.columns,
            rows: preview.rows,
            total_rows: preview.total_rows,
            sql_hex_literals: false,
            effective_encoding: preview.effective_encoding,
        };
        assert!(prepared_create_table_sample(Some(&prepared), true).is_none());
        assert!(prepared_create_table_sample(Some(&prepared), false).is_none());
        prepared.rows.extend(preview.additional_inference_rows);
        let sample = prepared_create_table_sample(Some(&prepared), true).unwrap();
        let mapping = TableImportColumnMapping {
            source_column: "amount".to_string(),
            target_column: "amount".to_string(),
            target_data_type: None,
            generator: None,
        };
        let plan = build_import_create_table_plan(sample, &[mapping], "target", "", &DatabaseType::Mysql).unwrap();
        assert_eq!(plan.columns[0].data_type, "TEXT");
        prepared.rows.truncate(3);
        prepared.total_rows = 3;
        assert!(prepared_create_table_sample(Some(&prepared), true).is_some());
        assert!(prepared_create_table_sample(Some(&prepared), false).is_none());
    }

    fn write_xlsx_test_entry<W: Write + std::io::Seek>(zip: &mut zip::ZipWriter<W>, path: &str, content: &str) {
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.start_file(path, options).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }

    fn build_styled_test_xlsx<S: AsRef<str>>(date1904: bool, cells: &[(S, usize, f64)]) -> Vec<u8> {
        build_styled_test_xlsx_with_dimension(date1904, None, cells)
    }

    fn build_styled_test_xlsx_with_dimension<S: AsRef<str>>(
        date1904: bool,
        dimension_ref: Option<&str>,
        cells: &[(S, usize, f64)],
    ) -> Vec<u8> {
        let mut rows = std::collections::BTreeMap::<usize, String>::new();
        for (reference, style_id, value) in cells {
            let reference = reference.as_ref();
            let (row, _) = xlsx_cell_ref_position(reference).expect("valid XLSX cell reference");
            rows.entry(row).or_default().push_str(&format!(r#"<c r="{reference}" s="{style_id}"><v>{value}</v></c>"#));
        }
        let rows_xml =
            rows.into_iter().map(|(row, cells)| format!(r#"<row r="{row}">{cells}</row>"#)).collect::<String>();
        build_styled_test_xlsx_with_sheet_data(date1904, dimension_ref, &rows_xml)
    }

    fn build_styled_test_xlsx_with_sheet_data(date1904: bool, dimension_ref: Option<&str>, rows_xml: &str) -> Vec<u8> {
        build_test_xlsx_with_styles(date1904, dimension_ref, rows_xml, None)
    }

    fn build_test_xlsx_with_styles(
        date1904: bool,
        dimension_ref: Option<&str>,
        rows_xml: &str,
        styles_xml: Option<&str>,
    ) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(cursor);
        let workbook_pr = if date1904 { r#"<workbookPr date1904="1"/>"# } else { "" };
        write_xlsx_test_entry(
            &mut zip,
            "[Content_Types].xml",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "_rels/.rels",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/workbook.xml",
            &format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  {workbook_pr}
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#
            ),
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/_rels/workbook.xml.rels",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/styles.xml",
            styles_xml.unwrap_or(r##"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="12">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
    <numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/>
    <numFmt numFmtId="166" formatCode="hh:mm:ss"/>
    <numFmt numFmtId="167" formatCode="[h]:mm:ss"/>
    <numFmt numFmtId="168" formatCode="0.0"/>
    <numFmt numFmtId="169" formatCode="0.00"/>
    <numFmt numFmtId="170" formatCode="00000"/>
    <numFmt numFmtId="171" formatCode="#,##0.00"/>
    <numFmt numFmtId="172" formatCode="0.00E+00"/>
    <numFmt numFmtId="173" formatCode="0.0%"/>
    <numFmt numFmtId="174" formatCode="[$€-407]#,##0.00"/>
    <numFmt numFmtId="175" formatCode="[$-409]#,##0.00"/>
  </numFmts>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="17">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="169" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="170" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="171" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="172" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="173" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="174" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="175" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="31" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="57" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="58" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="32" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  </styleSheet>"##),
        );
        let dimension_xml = dimension_ref.map(|d| format!(r#"<dimension ref="{d}"/>"#)).unwrap_or_default();
        write_xlsx_test_entry(
            &mut zip,
            "xl/worksheets/sheet1.xml",
            &format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  {dimension_xml}
  <sheetData>{rows_xml}</sheetData>
</worksheet>"#
            ),
        );

        zip.finish().unwrap().into_inner()
    }

    fn build_preview_test_xlsx(sheet_xml: &str, shared_strings_xml: Option<&str>) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(cursor);
        write_xlsx_test_entry(
            &mut zip,
            "[Content_Types].xml",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "_rels/.rels",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/workbook.xml",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/_rels/workbook.xml.rels",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>"#,
        );
        write_xlsx_test_entry(
            &mut zip,
            "xl/styles.xml",
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="1"><xf numFmtId="0"/></cellXfs>
</styleSheet>"#,
        );
        if let Some(shared_strings_xml) = shared_strings_xml {
            write_xlsx_test_entry(&mut zip, "xl/sharedStrings.xml", shared_strings_xml);
        }
        write_xlsx_test_entry(&mut zip, "xl/worksheets/sheet1.xml", sheet_xml);
        zip.finish().unwrap().into_inner()
    }

    fn assert_xlsx_absolute_row_selection(path_kind: &str) {
        for origin in [1, 3, 7] {
            for first_column in *b"AC" {
                let last_column = char::from(first_column + 3);
                let first_column_label = char::from(first_column);
                let mut rows_xml = format!(
                    r#"<row r="{origin}"><c r="{first_column_label}{origin}" t="inlineStr"><is><t>report</t></is></c></row><row r="8">"#
                );
                for index in 0..4 {
                    let column = char::from(first_column + index);
                    let label = index + 1;
                    rows_xml.push_str(&format!(r#"<c r="{column}8" t="inlineStr"><is><t>列{label}</t></is></c>"#));
                }
                rows_xml.push_str("</row>");
                for row in 9..=12 {
                    rows_xml.push_str(&format!(r#"<row r="{row}">"#));
                    for index in 0..4 {
                        let column = char::from(first_column + index);
                        let value = row - 8;
                        rows_xml.push_str(&format!(r#"<c r="{column}{row}"><v>{value}</v></c>"#));
                    }
                    rows_xml.push_str("</row>");
                }
                let sheet_xml = format!(
                    r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="{first_column_label}{origin}:{last_column}12"/><sheetData>{rows_xml}</sheetData></worksheet>"#
                );
                let path = std::env::temp_dir().join(format!("dbx-absolute-rows-{}.xlsx", uuid::Uuid::new_v4()));
                std::fs::write(&path, build_preview_test_xlsx(&sheet_xml, None)).unwrap();
                for title_row in [8, 0] {
                    for last_data_row in [0, 10] {
                        let options = TableImportParseOptions {
                            title_row: Some(title_row),
                            data_start_row: Some(9),
                            last_data_row: Some(last_data_row),
                            ..TableImportParseOptions::default()
                        };
                        let (columns, rows) = match path_kind {
                            "preview" => {
                                let (parsed, _) =
                                    parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50)
                                        .unwrap();
                                (parsed.columns, parsed.rows)
                            }
                            "parse" => {
                                let parsed =
                                    parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
                                assert_eq!(parsed.total_rows, if last_data_row == 0 { 4 } else { 2 });
                                (parsed.columns, parsed.rows)
                            }
                            "stream" => {
                                let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
                                stream_xlsx_rows_to_channel(
                                    &path.to_string_lossy(),
                                    &options,
                                    500,
                                    None,
                                    HashSet::new(),
                                    false,
                                    sender,
                                )
                                .unwrap();
                                let mut columns = Vec::new();
                                let mut rows = Vec::new();
                                while let Some(message) = receiver.blocking_recv() {
                                    match message.unwrap() {
                                        XlsxStreamMessage::Header(header) => columns = header,
                                        XlsxStreamMessage::Rows(batch) => rows.extend(batch),
                                        _ => {}
                                    }
                                }
                                (columns, rows)
                            }
                            _ => unreachable!(),
                        };
                        let expected_columns = (1..=4)
                            .map(|index| if title_row == 0 { format!("column_{index}") } else { format!("列{index}") })
                            .collect::<Vec<_>>();
                        let expected_rows = (1..=if last_data_row == 0 { 4 } else { 2 })
                            .map(|value| vec![serde_json::json!(value); 4])
                            .collect::<Vec<_>>();
                        assert_eq!(
                            columns, expected_columns,
                            "{path_kind}, origin {origin}, title {title_row}, last {last_data_row}"
                        );
                        assert_eq!(
                            rows, expected_rows,
                            "{path_kind}, origin {origin}, title {title_row}, last {last_data_row}"
                        );
                    }
                }
                let _ = std::fs::remove_file(path);
            }
        }
    }

    #[test]
    fn xlsx_absolute_rows_preview() {
        assert_xlsx_absolute_row_selection("preview");
    }

    #[test]
    fn xlsx_absolute_rows_full_parse() {
        assert_xlsx_absolute_row_selection("parse");
    }

    #[test]
    fn xlsx_absolute_rows_streaming() {
        assert_xlsx_absolute_row_selection("stream");
    }

    #[test]
    fn xlsx_absolute_rows_preview_limit_excludes_leading_unused_rows() {
        let path = std::env::temp_dir().join(format!("dbx-leading-unused-rows-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(false, &[("C100", 0, 5.0), ("C101", 0, 6.0)])).unwrap();
        let options = TableImportParseOptions { title_row: Some(0), ..TableImportParseOptions::default() };
        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 1).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 1).unwrap();
        assert_eq!(preview.columns, vec!["column_1"]);
        assert_eq!(preview.rows, vec![vec![serde_json::json!(5)]]);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(parsed.total_rows, 2);
        let limited = TableImportParseOptions { last_data_row: Some(99), ..options };
        let (empty_preview, sheets) =
            parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &limited, 1).unwrap();
        assert!(empty_preview.rows.is_empty());
        assert!(!sheets.is_empty());
        assert!(parse_xlsx_file_with_options(&path.to_string_lossy(), &limited, 1).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_absolute_rows_preserve_header_and_value_styles() {
        let path = std::env::temp_dir().join(format!("dbx-absolute-row-styles-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx(
                false,
                &[
                    ("C7", 0, -1.0),
                    ("C8", 0, 10.0),
                    ("D8", 2, 45996.0),
                    ("E8", 0, 42.0),
                    ("C9", 5, 20.0),
                    ("D9", 1, 45996.0),
                    ("E9", 0, 1.5),
                    ("C10", 0, 99.0),
                ],
            ),
        )
        .unwrap();
        let options = TableImportParseOptions {
            title_row: Some(8),
            data_start_row: Some(9),
            last_data_row: Some(9),
            ..TableImportParseOptions::default()
        };
        let text_columns = HashSet::from(["10".to_string()]);
        let parsed =
            parse_xlsx_file_with_options_and_text_columns(&path.to_string_lossy(), &options, 50, &text_columns)
                .unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
        assert_eq!(parsed.columns, vec!["10", "2025-12-05 00:00:00", "42"]);
        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(
            parsed.rows,
            vec![vec![serde_json::json!("20.0"), serde_json::json!("2025-12-05"), serde_json::json!(1.5)]]
        );
        assert_eq!(
            preview.rows,
            vec![vec![serde_json::json!(20), serde_json::json!("2025-12-05"), serde_json::json!(1.5)]]
        );
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(preview.columns),
            text_columns,
            false,
            sender,
        )
        .unwrap();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }
        assert_eq!(streamed_rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_absolute_rows_streaming_stops_at_worksheet_last_row() {
        let options = TableImportParseOptions {
            title_row: Some(8),
            data_start_row: Some(9),
            last_data_row: Some(10),
            ..TableImportParseOptions::default()
        };
        let (sender, _receiver) = tokio::sync::mpsc::channel(16);
        let mut state =
            XlsxStreamRowsState::new(&options, sender, effective_import_row_range(&options).unwrap(), None, None, 500);
        state.initialize_range(7, 3);
        assert!(!state.selected_range_finished(10));
        assert!(state.selected_range_finished(11));
    }

    #[test]
    fn xlsx_stream_custom_title_row_with_leading_row_cells() {
        // Reproduces #11525: Row 1 has cells starting at column B (e.g. B1 banner),
        // title_row is 2 (starting at column A: A2, B2), and data_start_row is 3 (A3, B3).
        let path = std::env::temp_dir().join(format!("dbx-excel-leading-row-cells-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx(
                false,
                &[
                    ("B1", 0, 999.0),
                    ("A2", 0, 10.0),
                    ("B2", 0, 20.0),
                    ("A3", 0, 1.0),
                    ("B3", 0, 2.0),
                    ("A4", 0, 3.0),
                    ("B4", 0, 4.0),
                ],
            ),
        )
        .unwrap();
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(3),
            ..TableImportParseOptions::default()
        };
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
        assert_eq!(preview.columns, vec!["10", "20"]);
        assert_eq!(
            preview.rows,
            vec![vec![serde_json::json!(1), serde_json::json!(2)], vec![serde_json::json!(3), serde_json::json!(4)],]
        );

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        let stream_result = stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(preview.columns.clone()),
            HashSet::new(),
            false,
            sender,
        );
        assert!(stream_result.is_ok(), "stream_xlsx_rows_to_channel failed: {:?}", stream_result.err());

        let mut streamed_header = None;
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(header) => streamed_header = Some(header),
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(streamed_header, Some(preview.columns));
        assert_eq!(streamed_rows, preview.rows);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_stream_title_row_with_empty_leading_cell() {
        // Title row 1 only has cell B1; data row 2 has cells A2 and B2.
        let path = std::env::temp_dir().join(format!("dbx-excel-empty-leading-cell-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(false, &[("B1", 0, 20.0), ("A2", 0, 1.0), ("B2", 0, 2.0)]))
            .unwrap();
        let options = TableImportParseOptions {
            title_row: Some(1),
            data_start_row: Some(2),
            ..TableImportParseOptions::default()
        };
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
        assert_eq!(preview.columns, vec!["column_1", "20"]);

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        let stream_result = stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(preview.columns.clone()),
            HashSet::new(),
            false,
            sender,
        );
        assert!(stream_result.is_ok());

        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }
        assert_eq!(streamed_rows, vec![vec![serde_json::json!(1), serde_json::json!(2)]]);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_stream_initialize_range_dimension_column_equality() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(16);
        let options = TableImportParseOptions::default();
        let row_range = effective_import_row_range(&options).unwrap();

        // 1. Dimension ((1, 1), (10, 5)) starts at column 1, but first cell is at column 2 (B).
        // Since column axis requires equality (*start_column == first_column), the dimension
        // is rejected so streaming start_column matches first_column without being pulled left.
        let mut state =
            XlsxStreamRowsState::new(&options, sender.clone(), row_range, Some(((1, 1), (10, 5))), None, 500);
        state.initialize_range(2, 2);
        assert_eq!(state.start_row, Some(2));
        assert_eq!(state.start_column, 2);
        assert_eq!(state.declared_column_count, None);

        // 2. Dimension ((1, 2), (10, 5)) starts at column 2, and first cell is at row 3, column 2.
        // Row axis containment (*start_row <= first_row <= *end_row) holds and column axis matches (*start_column == first_column).
        // Dimension is accepted: declared_column_count = 5 - 2 + 1 = 4.
        let mut state = XlsxStreamRowsState::new(&options, sender, row_range, Some(((1, 2), (10, 5))), None, 500);
        state.initialize_range(3, 2);
        assert_eq!(state.start_row, Some(3));
        assert_eq!(state.start_column, 2);
        assert_eq!(state.declared_column_count, Some(4));
    }

    #[test]
    fn xlsx_stream_custom_title_row_with_dimension() {
        // Covers initialize_range and preview when worksheet contains a <dimension> element.
        // Row 1 is a banner row, title_row is 2, data_start_row is 3.
        let path = std::env::temp_dir().join(format!("dbx-excel-dimension-custom-title-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx_with_dimension(
                false,
                Some("A1:B4"),
                &[
                    ("A1", 0, 999.0),
                    ("A2", 0, 10.0),
                    ("B2", 0, 20.0),
                    ("A3", 0, 1.0),
                    ("B3", 0, 2.0),
                    ("A4", 0, 3.0),
                    ("B4", 0, 4.0),
                ],
            ),
        )
        .unwrap();
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(3),
            ..TableImportParseOptions::default()
        };
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
        assert_eq!(preview.columns, vec!["10", "20"]);
        assert_eq!(
            preview.rows,
            vec![vec![serde_json::json!(1), serde_json::json!(2)], vec![serde_json::json!(3), serde_json::json!(4)],]
        );

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        let stream_result = stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(preview.columns.clone()),
            HashSet::new(),
            false,
            sender,
        );
        assert!(stream_result.is_ok(), "stream_xlsx_rows_to_channel failed: {:?}", stream_result.err());

        let mut streamed_header = None;
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(header) => streamed_header = Some(header),
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(streamed_header, Some(preview.columns));
        assert_eq!(streamed_rows, preview.rows);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_stream_leading_empty_column_with_dimension() {
        // Dimension declares A1:C3, but column A is completely empty across all rows.
        // Data only occupies columns B and C.
        // Column equality prevents streaming start_column from being pulled to column A.
        let path =
            std::env::temp_dir().join(format!("dbx-excel-dimension-empty-leading-col-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx_with_dimension(
                false,
                Some("A1:C3"),
                &[("B1", 0, 10.0), ("C1", 0, 20.0), ("B2", 0, 1.0), ("C2", 0, 2.0), ("B3", 0, 3.0), ("C3", 0, 4.0)],
            ),
        )
        .unwrap();
        let options = TableImportParseOptions {
            title_row: Some(1),
            data_start_row: Some(2),
            ..TableImportParseOptions::default()
        };
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 50).unwrap();
        assert_eq!(preview.columns, vec!["10", "20"]);
        assert_eq!(
            preview.rows,
            vec![vec![serde_json::json!(1), serde_json::json!(2)], vec![serde_json::json!(3), serde_json::json!(4)],]
        );

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        let stream_result = stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(preview.columns.clone()),
            HashSet::new(),
            false,
            sender,
        );
        assert!(stream_result.is_ok(), "stream_xlsx_rows_to_channel failed: {:?}", stream_result.err());

        let mut streamed_header = None;
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(header) => streamed_header = Some(header),
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(streamed_header, Some(preview.columns));
        assert_eq!(streamed_rows, preview.rows);

        let _ = std::fs::remove_file(path);
    }

    fn assert_xlsx_empty_string_option(options: TableImportParseOptions, expected_row: Vec<serde_json::Value>) {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-empty-string-option-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:E2"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>inline</t></is></c>
      <c r="B1" t="inlineStr"><is><t>shared</t></is></c>
      <c r="C1" t="inlineStr"><is><t>formula</t></is></c>
      <c r="D1" t="inlineStr"><is><t>absent</t></is></c>
      <c r="E1" t="inlineStr"><is><t>empty_cell</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t></t></is></c>
      <c r="B2" t="s"><v>0</v></c>
      <c r="C2" t="str"><f>""</f><v></v></c>
      <c r="E2"/>
    </row>
  </sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
  <si><t></t></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(&path.to_string_lossy(), &options, 500, None, HashSet::new(), false, sender)
            .unwrap();

        let mut streamed_columns = Vec::new();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(columns) => streamed_columns = columns,
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }

        assert_eq!(parsed.columns, vec!["inline", "shared", "formula", "absent", "empty_cell"]);
        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(streamed_columns, parsed.columns);
        assert_eq!(parsed.rows, vec![expected_row.clone()]);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(streamed_rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_value_maps_are_column_scoped_and_match_preview_full_and_streamed_rows() {
        let path = std::env::temp_dir().join(format!("dbx-value-map-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <dimension ref="A1:B5"/><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>gender</t></is></c><c r="B1" t="inlineStr"><is><t>other</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>男</t></is></c><c r="B2" t="inlineStr"><is><t>男</t></is></c></row>
            <row r="3"><c r="A3" t="inlineStr"><is><t>女</t></is></c></row>
            <row r="4"><c r="A4" t="inlineStr"><is><t>unknown</t></is></c></row>
            <row r="5"><c r="B5"><v>1</v></c></row>
          </sheetData></worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet, None)).unwrap();
        let file = path.to_string_lossy();
        let mut options = TableImportParseOptions::default();
        options.excel_value_maps.insert(
            "gender".into(),
            BTreeMap::from([
                ("男".into(), "1".into()),
                ("女".into(), "2".into()),
                ("1".into(), "not recursive".into()),
            ]),
        );
        let parsed = parse_xlsx_file_with_options(&file, &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&file, &options, 10).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(32);
        stream_xlsx_rows_to_channel(&file, &options, 1, None, HashSet::new(), false, sender).unwrap();
        let mut streamed = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed.extend(rows);
            }
        }
        assert_eq!(preview.rows, streamed);
        assert_eq!(parsed.rows, preview.rows);
        assert_eq!(
            serde_json::json!(streamed),
            serde_json::json!([["1", "男"], ["2", null], ["unknown", null], [null, 1]])
        );
        options.excel_value_maps.insert("gone".into(), BTreeMap::new());
        assert!(parse_xlsx_preview_file_with_options(&file, &options, 10).unwrap_err().contains("unknown column"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_duplicate_headers_are_unique_in_preview_parse_and_streaming() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-duplicate-headers-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B2"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>name</t></is></c>
      <c r="B1" t="inlineStr"><is><t>name</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Ada</t></is></c>
      <c r="B2" t="inlineStr"><is><t>Lovelace</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let options = TableImportParseOptions::default();

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(&path.to_string_lossy(), &options, 500, None, HashSet::new(), false, sender)
            .unwrap();

        let mut streamed_columns = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Header(columns) = message.unwrap() {
                streamed_columns = columns;
            }
        }

        assert_eq!(parsed.columns, vec!["name", "name_1"]);
        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(streamed_columns, parsed.columns);
        assert_eq!(parsed.rows, vec![vec![serde_json::json!("Ada"), serde_json::json!("Lovelace")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_preserves_explicit_empty_strings_when_configured() {
        let options =
            TableImportParseOptions { empty_string_as_null: Some(false), ..TableImportParseOptions::default() };

        assert_xlsx_empty_string_option(
            options,
            vec![
                serde_json::json!(""),
                serde_json::json!(""),
                serde_json::json!(""),
                serde_json::Value::Null,
                serde_json::Value::Null,
            ],
        );
    }

    #[test]
    fn xlsx_defaults_explicit_empty_strings_to_null() {
        assert_xlsx_empty_string_option(TableImportParseOptions::default(), vec![serde_json::Value::Null; 5]);
    }

    #[test]
    fn xlsx_whitespace_only_cells_follow_the_empty_string_option() {
        // Excel cells "cleared" with the spacebar hold " " (and web exports leave no-break
        // spaces behind): with the option on they import as NULL, otherwise byte-for-byte.
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:C2"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>inline_space</t></is></c>
      <c r="B1" t="inlineStr"><is><t>shared_nbsp</t></is></c>
      <c r="C1" t="inlineStr"><is><t>formula_space</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t> </t></is></c>
      <c r="B2" t="s"><v>0</v></c>
      <c r="C2" t="str"><f>" "</f><v> </v></c>
    </row>
  </sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
  <si><t>&#160;</t></si>
</sst>"#;
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-whitespace-cells-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();

        let on = TableImportParseOptions { empty_string_as_null: Some(true), ..TableImportParseOptions::default() };
        let off = TableImportParseOptions { empty_string_as_null: Some(false), ..TableImportParseOptions::default() };
        for (options, expected) in [
            (&on, vec![serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null]),
            (&off, vec![serde_json::json!(" "), serde_json::json!("\u{00a0}"), serde_json::json!(" ")]),
        ] {
            let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), options, 10).unwrap();
            let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), options, 10).unwrap();
            let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
            stream_xlsx_rows_to_channel(&path.to_string_lossy(), options, 500, None, HashSet::new(), false, sender)
                .unwrap();
            let mut streamed_rows = Vec::new();
            while let Some(message) = receiver.blocking_recv() {
                if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                    streamed_rows.extend(rows);
                }
            }
            assert_eq!(parsed.rows, vec![expected.clone()], "parse, {options:?}");
            assert_eq!(preview.rows, vec![expected.clone()], "preview, {options:?}");
            assert_eq!(streamed_rows, vec![expected], "stream, {options:?}");
        }
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_text_escape_decoder_preserves_invalid_and_protected_sequences() {
        for (encoded, expected) in [
            ("a_x000D_\nb", "a\r\nb"),
            ("a_x000d__x000A_b", "a\r\nb"),
            ("_x005F_x000D_", "_x000D_"),
            ("_x005f__x000D_", "_\r"),
            ("你好_xD83D__xDE00_", "你好😀"),
            ("_xD83D__x0041__xDE00_", "_xD83D_A_xDE00_"),
            ("_x+001_ _x000G_ _x0好_ _x000D", "_x+001_ _x000G_ _x0好_ _x000D"),
        ] {
            assert_eq!(decode_xlsx_text(encoded), expected);
        }
        assert!(matches!(decode_xlsx_text("a\nb"), Cow::Borrowed(_)));
    }

    #[test]
    fn xlsx_text_escapes_decode_in_preview_parse_and_streaming() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("escaped-text.xlsx");
        let sheet_xml = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:E2"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>2</v></c>
      <c r="B1" t="inlineStr"><is><t>inline</t></is></c>
      <c r="C1" t="inlineStr"><is><t>formula</t></is></c>
      <c r="D1" t="inlineStr"><is><t>literal</t></is></c>
      <c r="E1" t="inlineStr"><is><r><t>lf_x00</t></r><r><t>41_</t></r></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>0</v></c>
      <c r="B2" t="inlineStr"><is><t xml:space="preserve">first_x000D_
second</t></is></c>
      <c r="C2" t="str"><f>"first"&amp;CHAR(13)&amp;"second"</f><v>first_x000D_second</v></c>
      <c r="D2" t="s"><v>1</v></c>
      <c r="E2" t="inlineStr"><is><t xml:space="preserve">first
second</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t xml:space="preserve">first_x000d_
second</t></si>
  <si><r><t>_x005F_x000D_:tag_x00</t></r><r><t>41_&amp;<![CDATA[<literal>]]></t></r><rPh sb="0" eb="1"><t>phonetic</t></rPh></si>
  <si><r><t>shared_x005F_x000D_:tag_x00</t></r><r><t>41_</t></r></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();
        let path = path.to_str().unwrap();
        let options = TableImportParseOptions::default();
        let expected_columns = ["shared_x000D_:tag_x0041_", "inline", "formula", "literal", "lf_x0041_"];
        let expected_rows = serde_json::json!([[
            "first\r\nsecond",
            "first\r\nsecond",
            "first\rsecond",
            "_x000D_:tag_x0041_&<literal>",
            "first\nsecond"
        ]]);

        let parsed = parse_xlsx_file_with_options(path, &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(path, &options, 10).unwrap();
        assert_eq!(parsed.columns, expected_columns);
        assert_eq!(serde_json::json!(parsed.rows), expected_rows);
        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(preview.rows, parsed.rows);

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(path, &options, 500, None, HashSet::new(), false, sender).unwrap();
        let mut streamed_columns = Vec::new();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(columns) => streamed_columns = columns,
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(streamed_columns, parsed.columns);
        assert_eq!(streamed_rows, parsed.rows);

        let mut zip = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
        let mut disk_strings = open_xlsx_shared_strings(&mut zip, 0).unwrap();
        assert!(matches!(disk_strings, XlsxSharedStrings::Disk(_)));
        assert_eq!(disk_strings.get(0).unwrap().as_deref(), Some("first\r\nsecond"));
        assert_eq!(disk_strings.get(1).unwrap().as_deref(), Some("_x000D_:tag_x0041_&<literal>"));
    }

    #[test]
    fn xlsx_rich_text_checks_for_cancellation_inside_phonetic_runs() {
        let xml = "<is><rPh><t>phonetic</t></rPh><t>text</t></is>";
        let mut reader = XmlReader::from_str(xml);
        let mut buffer = Vec::new();
        assert!(matches!(reader.read_event_into(&mut buffer).unwrap(), Event::Start(_)));
        let checks = std::cell::Cell::new(0);
        let error = read_xlsx_rich_text(&mut reader, b"is", &mut buffer, || {
            checks.set(checks.get() + 1);
            checks.get() == 4
        })
        .unwrap_err();
        assert_eq!(error, "Import cancelled");
        assert!(reader.buffer_position() < xml.find("</rPh>").unwrap() as u64);
    }

    #[test]
    fn xlsx_shared_string_lookup_stops_at_requested_empty_item() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("empty-shared-item.xlsx");
        let shared_strings_xml = "<sst><si><t>skip</t></si><si/></broken>";
        std::fs::write(&path, build_preview_test_xlsx("", Some(shared_strings_xml))).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(path).unwrap()).unwrap();
        let strings = read_xlsx_shared_strings(&mut zip, &HashSet::from([1])).unwrap();
        assert_eq!(strings, HashMap::from([(1, String::new())]));
    }

    #[test]
    fn xlsx_full_reader_preserves_calamine_untyped_string_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("untyped-text.xlsx");
        let rows_xml = "<row><c><v>old_x0041_</v></c></row>";
        std::fs::write(&path, build_styled_test_xlsx_with_sheet_data(false, None, rows_xml)).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..Default::default() };
        let parsed = parse_xlsx_file_with_options(path.to_str().unwrap(), &options, 10).unwrap();
        assert_eq!(parsed.rows, vec![vec![serde_json::json!("oldA")]]);
    }

    #[test]
    fn xlsx_preserves_implicit_positions_after_empty_rows_and_cells() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("implicit-positions.xlsx");
        let rows_xml = r#"
            <row r="1"><c t="inlineStr"><is><t>id</t></is></c><c t="inlineStr"><is><t>text</t></is></c><c t="inlineStr"><is><t>code</t></is></c></row>
            <row/>
            <row><c/><c t="inlineStr"><is><t>old_x0041_</t></is></c><c s="7"><v>20</v></c></row>
            <row><c/><c t="inlineStr"><is><t>new_x0042_</t></is></c><c s="7"><v>30</v></c></row>
        "#;
        std::fs::write(&path, build_styled_test_xlsx_with_sheet_data(false, Some("A1:C4"), rows_xml)).unwrap();
        let options = TableImportParseOptions { data_start_row: Some(3), last_data_row: Some(3), ..Default::default() };
        let path = path.to_str().unwrap();
        let parsed = parse_xlsx_file_with_options(path, &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(path, &options, 10).unwrap();
        assert_eq!(parsed.columns, ["id", "text", "code"]);
        assert_eq!(serde_json::json!(parsed.rows), serde_json::json!([[null, "oldA", 20]]));
        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(preview.rows, parsed.rows);

        let text_source_columns = HashSet::from(["code".to_string()]);
        let mapped = parse_xlsx_file_with_options_and_text_columns(path, &options, 10, &text_source_columns).unwrap();
        assert_eq!(serde_json::json!(mapped.rows), serde_json::json!([[null, "oldA", "00020"]]));

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(path, &options, 10, None, text_source_columns, false, sender).unwrap();
        let mut streamed_columns = Vec::new();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(columns) => streamed_columns = columns,
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(streamed_columns, mapped.columns);
        assert_eq!(streamed_rows, mapped.rows);
    }

    /// Excel/LibreOffice keep style-only cells behind when a user inserts a row and leaves it
    /// blank. Such a row has no data and must not be imported as an all-NULL row - it used to
    /// fail on NOT NULL target columns (#8604) - and the preview must agree with the import.
    #[test]
    fn xlsx_style_only_blank_rows_are_skipped_by_preview_parse_and_streaming() {
        let blank_rows = [
            r#"<c r="A3" s="0"/><c r="B3" s="0"/>"#,
            r#"<c r="A3" s="0"></c><c r="B3" s="0"></c>"#,
            r#"<c r="A3"/><c r="B3"/>"#,
        ];
        for blank_row in blank_rows {
            let path = std::env::temp_dir().join(format!("dbx-table-import-blank-rows-{}.xlsx", uuid::Uuid::new_v4()));
            let sheet_xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B4"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>id</t></is></c>
      <c r="B1" t="inlineStr"><is><t>other</t></is></c>
    </row>
    <row r="2">
      <c r="A2"><v>1</v></c>
      <c r="B2" t="inlineStr"><is><t>a</t></is></c>
    </row>
    <row r="3">{blank_row}</row>
    <row r="4">
      <c r="A4"><v>2</v></c>
      <c r="B4" t="inlineStr"><is><t>b</t></is></c>
    </row>
  </sheetData>
</worksheet>"#
            );
            std::fs::write(&path, build_preview_test_xlsx(&sheet_xml, None)).unwrap();
            let options = TableImportParseOptions::default();
            let expected_rows = vec![
                vec![serde_json::json!(1), serde_json::json!("a")],
                vec![serde_json::json!(2), serde_json::json!("b")],
            ];

            let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
            let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
            let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
            stream_xlsx_rows_to_channel(&path.to_string_lossy(), &options, 500, None, HashSet::new(), false, sender)
                .unwrap();
            let mut streamed_columns = Vec::new();
            let mut streamed_rows = Vec::new();
            while let Some(message) = receiver.blocking_recv() {
                match message.unwrap() {
                    XlsxStreamMessage::Header(columns) => streamed_columns = columns,
                    XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                    _ => {}
                }
            }

            assert_eq!(parsed.columns, vec!["id", "other"], "{blank_row}");
            assert_eq!(parsed.rows, expected_rows, "{blank_row}");
            assert_eq!(parsed.total_rows, 2, "{blank_row}");
            assert_eq!(preview.columns, parsed.columns, "{blank_row}");
            assert_eq!(preview.rows, parsed.rows, "{blank_row}");
            assert_eq!(preview.total_rows, 2, "{blank_row}");
            assert_eq!(streamed_columns, parsed.columns, "{blank_row}");
            assert_eq!(streamed_rows, parsed.rows, "{blank_row}");
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn dbx_exported_xlsx_round_trip_preserves_empty_strings_when_configured() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-empty-round-trip-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[XlsxWorksheetData {
            sheet_name: Some("Data".to_string()),
            columns: vec!["empty_text".to_string(), "missing_value".to_string()],
            column_types: vec!["VARCHAR(255)".to_string(), "VARCHAR(255)".to_string()],
            column_comments: vec![],
            rows: vec![vec![serde_json::json!(""), serde_json::Value::Null]],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();
        let options =
            TableImportParseOptions { empty_string_as_null: Some(false), ..TableImportParseOptions::default() };

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_xlsx_rows_to_channel(&path.to_string_lossy(), &options, 500, None, HashSet::new(), false, sender)
            .unwrap();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }

        let expected = vec![vec![serde_json::json!(""), serde_json::Value::Null]];
        assert_eq!(parsed.rows, expected);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(streamed_rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_east_asian_builtin_date_formats_import_as_dates() {
        for (date1904, day) in [(false, 45996.0), (true, 44534.0)] {
            let path = std::env::temp_dir().join(format!("dbx-east-asian-dates-{}.xlsx", uuid::Uuid::new_v4()));
            let sheet = build_styled_test_xlsx(
                date1904,
                &[("A2", 13, day), ("B2", 14, day), ("C2", 15, day), ("D2", 16, 0.5625)],
            );
            std::fs::write(&path, sheet).unwrap();
            let path_text = path.to_string_lossy();
            let options = TableImportParseOptions { title_row: Some(0), ..TableImportParseOptions::default() };
            let expected = serde_json::json!([["2025-12-05", "2025-12-05", "2025-12-05", "13:30:00"]]);

            let (preview, _) = parse_xlsx_preview_file_with_options(&path_text, &options, 10).unwrap();
            assert_eq!(serde_json::json!(preview.rows), expected, "preview, date1904 {date1904}");

            let text_columns = preview.columns.iter().cloned().collect::<HashSet<_>>();
            for text_columns in [HashSet::new(), text_columns] {
                let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
                stream_xlsx_rows_to_channel(&path_text, &options, 500, None, text_columns, false, sender).unwrap();
                let mut streamed = Vec::new();
                while let Some(message) = receiver.blocking_recv() {
                    if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                        streamed.extend(rows);
                    }
                }
                assert_eq!(serde_json::json!(streamed), expected, "stream, date1904 {date1904}");
            }
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn xlsx_builtin_date_ids_yield_to_the_format_code_of_the_workbook() {
        let kind = |id: u16, num_fmts: &str| {
            let xml = format!(
                r#"<styleSheet><numFmts>{num_fmts}</numFmts><cellXfs><xf numFmtId="{id}"/></cellXfs></styleSheet>"#
            );
            parse_xlsx_styles(&xml)[0].temporal_kind
        };
        for id in [27, 28, 29, 30, 31, 36, 50, 51, 54, 57, 58] {
            assert_eq!(kind(id, ""), Some(XlsxTemporalKind::Date), "id {id}");
        }
        for id in [32, 33] {
            assert_eq!(kind(id, ""), Some(XlsxTemporalKind::Time), "id {id}");
        }
        // A date or a time depending on the language, and the plain number formats around them.
        for id in [34, 35, 52, 53, 55, 56, 26, 37, 49, 59] {
            assert_eq!(kind(id, ""), None, "id {id}");
        }
        assert_eq!(kind(50, r#"<numFmt numFmtId="50" formatCode="0.000"/>"#), None);
        assert_eq!(kind(50, r#"<numFmt numFmtId="50" formatCode="h:mm"/>"#), Some(XlsxTemporalKind::Time));
        assert_eq!(kind(14, r#"<numFmt numFmtId="14" formatCode=""/>"#), Some(XlsxTemporalKind::Date));
    }

    const XLSX_CONDITIONAL_TEST_STYLES: &str = r#"<styleSheet><numFmts>
        <numFmt numFmtId="14" formatCode="[&lt;1]0.000;yyyy-mm-dd"/>
        <numFmt numFmtId="50" formatCode="[&gt;=1]yyyy-mm-dd;0.000"/>
        <numFmt numFmtId="164" formatCode="0.0&quot;; units&quot;;0.0;hh:mm;@"/>
    </numFmts><cellXfs><xf numFmtId="14"/><xf numFmtId="50"/><xf numFmtId="164"/></cellXfs></styleSheet>"#;

    #[test]
    fn xlsx_conditional_formats_select_the_same_section_for_preview_and_streaming() {
        let styles = parse_xlsx_styles(XLSX_CONDITIONAL_TEST_STYLES);
        let mut stream_strings = XlsxSharedStrings::Memory(Vec::new());
        for (style, serial, value, text_value) in [
            (0, "45996", serde_json::json!("2025-12-05"), serde_json::json!("2025-12-05")),
            (0, "0.5", serde_json::json!(0.5), serde_json::json!("0.500")),
            (1, "45996", serde_json::json!("2025-12-05"), serde_json::json!("2025-12-05")),
            (1, "0.5", serde_json::json!(0.5), serde_json::json!("0.500")),
            (2, "0", serde_json::json!("00:00:00"), serde_json::json!("00:00:00")),
        ] {
            let cell = XlsxPreviewRawCell {
                style_id: Some(style),
                value: serial.to_owned(),
                has_value: true,
                ..Default::default()
            };
            assert_eq!(xlsx_preview_cell_value(&cell, &HashMap::new(), &styles, false, false), value);
            assert_eq!(
                xlsx_stream_cell_value(&cell, &mut stream_strings, &styles, false, false, None, false).unwrap(),
                value
            );
            assert_eq!(
                xlsx_stream_cell_value(&cell, &mut stream_strings, &styles, false, true, None, false).unwrap(),
                text_value
            );
        }
    }

    #[test]
    fn xlsx_conditional_formats_are_honored_by_full_workbook_parse() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("conditional.xlsx");
        let path_text = path.to_str().unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };
        let text_columns = HashSet::from(["column_1".to_string(), "column_2".to_string()]);
        for (date_1904, day) in [(false, 45996), (true, 44534)] {
            let rows = format!(
                r#"<row r="1"><c r="A1" s="0"><v>{day}</v></c><c r="B1" s="1"><v>0.5</v></c></row>
                <row r="2"><c r="A2" s="0"><v>0.5</v></c><c r="B2" s="1"><v>{day}</v></c></row>"#
            );
            let workbook = build_test_xlsx_with_styles(date_1904, None, &rows, Some(XLSX_CONDITIONAL_TEST_STYLES));
            std::fs::write(&path, workbook).unwrap();

            let parsed = parse_xlsx_file_with_options(path_text, &options, 10).unwrap();
            let (preview, _) = parse_xlsx_preview_file_with_options(path_text, &options, 10).unwrap();
            assert_eq!(serde_json::json!(parsed.rows), serde_json::json!([["2025-12-05", 0.5], [0.5, "2025-12-05"]]));
            assert_eq!(parsed.rows, preview.rows);

            let text = parse_xlsx_file_with_options_and_text_columns(path_text, &options, 10, &text_columns).unwrap();
            assert_eq!(
                serde_json::json!(text.rows),
                serde_json::json!([["2025-12-05", "0.500"], ["0.500", "2025-12-05"]])
            );

            let mut mapped = options.clone();
            mapped.excel_value_maps.insert(
                "column_1".into(),
                BTreeMap::from([
                    ("2025-12-05".into(), "mapped".into()),
                    ("0.500".into(), "not a numeric match".into()),
                ]),
            );
            let (preview, _) = parse_xlsx_preview_file_with_options(path_text, &mapped, 10).unwrap();
            assert_eq!(preview.rows[0][0], "mapped");
            let text = parse_xlsx_file_with_options_and_text_columns(path_text, &mapped, 10, &text_columns).unwrap();
            assert_eq!(serde_json::json!(text.rows), serde_json::json!([["mapped", "0.500"], ["0.500", "2025-12-05"]]));
            let (sender, mut receiver) = tokio::sync::mpsc::channel(32);
            stream_xlsx_rows_to_channel(path_text, &mapped, 1, None, text_columns.clone(), false, sender).unwrap();
            let mut streamed = Vec::new();
            while let Some(message) = receiver.blocking_recv() {
                if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                    streamed.extend(rows);
                }
            }
            assert_eq!(streamed, text.rows);
        }
    }

    #[test]
    fn retains_only_temporal_and_text_target_xlsx_styles() {
        let styles = vec![
            XlsxCellStyle { number_format: Some(Arc::from("0.00")), ..Default::default() },
            XlsxCellStyle { temporal_kind: Some(XlsxTemporalKind::Date), ..Default::default() },
        ];
        let sheet = r#"<worksheet><sheetData><row r="1">
            <c r="A1" s="0"><v>10</v></c>
            <c r="B1" s="0"><v>20</v></c>
            <c r="C1" s="1"><v>45996</v></c>
        </row></sheetData></worksheet>"#;

        let retained =
            parse_xlsx_sheet_cell_styles(Cursor::new(sheet.as_bytes()), &styles, &HashSet::from([2])).unwrap();

        assert_eq!(retained.len(), 2);
        assert!(!retained.contains_key(&(1, 1)));
        assert_eq!(retained.get(&(1, 2)).and_then(|style| style.number_format.as_deref()), Some("0.00"));
        assert_eq!(retained.get(&(1, 3)).and_then(|style| style.temporal_kind), Some(XlsxTemporalKind::Date));
    }

    #[test]
    fn legacy_xls_maps_only_text_in_the_selected_column() {
        let mut cells = Range::new((0, 0), (1, 1));
        cells.set_value((0, 0), Data::String("A".into()));
        cells.set_value((0, 1), Data::String("A".into()));
        cells.set_value((1, 0), Data::Int(1));
        let options = TableImportParseOptions {
            has_header: Some(false),
            excel_value_maps: BTreeMap::from([(
                "column_1".into(),
                BTreeMap::from([("A".into(), "1".into()), ("1".into(), "other".into())]),
            )]),
            ..Default::default()
        };
        let parsed = parse_xlsx_range(
            &cells,
            &options,
            10,
            &XlsxSheetCellStyles::default(),
            &HashSet::new(),
            true,
            xlsx_cell_label_with_temporal_kind,
            xlsx_cell_value_with_temporal_kind,
            xlsx_cell_text_value,
            xlsx_cell_is_numeric,
            xlsx_cell_is_empty,
        )
        .unwrap();
        assert_eq!(serde_json::json!(parsed.rows), serde_json::json!([["1", "A"], [1, null]]));
    }

    #[test]
    fn legacy_xls_rejects_numeric_to_text_without_affecting_numeric_targets() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-formatted-{}.xls", uuid::Uuid::new_v4()));
        std::fs::write(&path, include_bytes!("../../tests/fixtures/issue3683-formatted-numbers.xls")).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };

        let numeric =
            parse_xlsx_file_with_options_and_text_columns(&path.to_string_lossy(), &options, 10, &HashSet::new())
                .unwrap();
        let values = numeric.rows[0].iter().map(|value| value.as_f64()).collect::<Vec<_>>();
        assert_eq!(values, vec![Some(10.0), Some(42.0), Some(0.125), Some(1234.5), Some(99.5)]);

        for column in 1..=4 {
            let source_column = format!("column_{column}");
            let error = parse_xlsx_file_with_options_and_text_columns(
                &path.to_string_lossy(),
                &options,
                10,
                &HashSet::from([source_column.clone()]),
            )
            .unwrap_err();
            assert!(error.contains("Legacy .xls"), "{error}");
            assert!(error.contains(&source_column), "{error}");
            assert!(error.contains("Save the workbook as .xlsx"), "{error}");
        }
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn legacy_xls_preview_reads_sheet_names_without_zip_parser() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-preview-{}.xls", uuid::Uuid::new_v4()));
        std::fs::write(&path, include_bytes!("../../tests/fixtures/issue3683-formatted-numbers.xls")).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };

        let (parsed, non_streaming, sheets) = parse_import_preview_file_with_options(
            &path.to_string_lossy(),
            TableImportSourceFormat::Excel,
            &options,
            10,
        )
        .await
        .unwrap();

        assert!(non_streaming);
        assert_eq!(sheets, vec!["Sheet1"]);
        assert_eq!(parsed.columns, vec!["column_1", "column_2", "column_3", "column_4", "column_5"]);
        assert_eq!(parsed.rows.len(), 1);
        let _ = std::fs::remove_file(path);
    }

    #[cfg(target_os = "linux")]
    fn linux_process_rss_kib(pid: u32) -> Option<u64> {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        status
            .lines()
            .find_map(|line| line.strip_prefix("VmRSS:")?.split_ascii_whitespace().next()?.parse::<u64>().ok())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn xlsx_style_rss_helper() {
        let Ok(sheet_path) = std::env::var("DBX_XLSX_STYLE_RSS_PATH") else {
            return;
        };
        let ready_path = std::env::var("DBX_XLSX_STYLE_RSS_READY").unwrap();
        let go_path = std::env::var("DBX_XLSX_STYLE_RSS_GO").unwrap();
        std::fs::write(&ready_path, b"ready").unwrap();
        while !Path::new(&go_path).exists() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }

        let styles = [XlsxCellStyle { number_format: Some(Arc::from("0.00")), ..Default::default() }];
        let sheet = BufReader::new(File::open(sheet_path).unwrap());
        let retained = parse_xlsx_sheet_cell_styles(sheet, &styles, &HashSet::new()).unwrap();
        assert!(retained.is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn streaming_xlsx_style_scan_keeps_peak_rss_bounded() {
        const ROWS: usize = 120_000;
        const COLUMNS: usize = 8;
        const MAX_RSS_GROWTH_KIB: u64 = 48 * 1024;

        let suffix = uuid::Uuid::new_v4();
        let sheet_path = std::env::temp_dir().join(format!("dbx-xlsx-style-rss-{suffix}.xml"));
        let ready_path = std::env::temp_dir().join(format!("dbx-xlsx-style-rss-{suffix}.ready"));
        let go_path = std::env::temp_dir().join(format!("dbx-xlsx-style-rss-{suffix}.go"));
        let mut sheet = std::io::BufWriter::new(File::create(&sheet_path).unwrap());
        write!(sheet, "<worksheet><sheetData>").unwrap();
        for row in 1..=ROWS {
            write!(sheet, "<row r=\"{row}\">").unwrap();
            for column in 0..COLUMNS {
                let column_name = (b'A' + column as u8) as char;
                write!(sheet, "<c r=\"{column_name}{row}\" s=\"0\"><v>{row}</v></c>").unwrap();
            }
            write!(sheet, "</row>").unwrap();
        }
        write!(sheet, "</sheetData></worksheet>").unwrap();
        sheet.flush().unwrap();

        let helper_test = format!("{}::xlsx_style_rss_helper", module_path!().split_once("::").unwrap().1);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &helper_test, "--nocapture"])
            .env("DBX_XLSX_STYLE_RSS_PATH", &sheet_path)
            .env("DBX_XLSX_STYLE_RSS_READY", &ready_path)
            .env("DBX_XLSX_STYLE_RSS_GO", &go_path)
            .spawn()
            .unwrap();
        for _ in 0..10_000 {
            if ready_path.exists() {
                break;
            }
            assert!(child.try_wait().unwrap().is_none(), "RSS helper exited before becoming ready");
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(ready_path.exists(), "RSS helper did not become ready");
        let baseline_rss = linux_process_rss_kib(child.id()).expect("helper RSS before scan");
        std::fs::write(&go_path, b"go").unwrap();
        let mut peak_rss = baseline_rss;
        let status = loop {
            if let Some(rss) = linux_process_rss_kib(child.id()) {
                peak_rss = peak_rss.max(rss);
            }
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        };

        let _ = std::fs::remove_file(&sheet_path);
        let _ = std::fs::remove_file(&ready_path);
        let _ = std::fs::remove_file(&go_path);
        assert!(status.success());
        assert!(
            peak_rss.saturating_sub(baseline_rss) <= MAX_RSS_GROWTH_KIB,
            "streaming style scan RSS grew by {} KiB (baseline {baseline_rss} KiB, peak {peak_rss} KiB)",
            peak_rss.saturating_sub(baseline_rss)
        );
    }

    #[test]
    fn parses_csv_headers_and_preview_rows() {
        let parsed = parse_csv_bytes(b"id,name,active\n1,Ada,true\n2,,false\n", 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name", "active"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(
            parsed.rows[0],
            vec![
                serde_json::Value::String("1".to_string()),
                serde_json::Value::String("Ada".to_string()),
                serde_json::Value::String("true".to_string()),
            ]
        );
        assert_eq!(
            parsed.rows[1],
            vec![
                serde_json::Value::String("2".to_string()),
                // 默认 NULL 字面量生效后，空字段保留为空字符串，只有字面量才是 NULL
                serde_json::Value::String(String::new()),
                serde_json::Value::String("false".to_string()),
            ]
        );
    }

    #[test]
    fn effective_delimited_config_shares_the_export_null_literal_by_default() {
        let config =
            effective_delimited_config(TableImportSourceFormat::Csv, &TableImportParseOptions::default()).unwrap();
        assert_eq!(config.null_literal.as_deref(), Some(dbx_formats::csv_export::DEFAULT_CSV_NULL_LITERAL));
        assert!(!config.empty_string_as_null, "NULL 字面量生效时不再把空字段当作 NULL");

        // 显式空串 = 关闭字面量，退回「空字段即 NULL」的旧行为
        let legacy =
            TableImportParseOptions { null_literal: Some(String::new()), ..TableImportParseOptions::default() };
        let config = effective_delimited_config(TableImportSourceFormat::Csv, &legacy).unwrap();
        assert_eq!(config.null_literal, None);
        assert!(config.empty_string_as_null);
    }

    #[test]
    fn csv_null_literal_separates_null_from_an_empty_string() {
        // `\N` 是 NULL；`""` 与裸空字段都是空字符串
        let parsed = parse_csv_bytes(b"id,name\n1,\\N\n2,\"\"\n3,\n", 10).unwrap();

        assert_eq!(parsed.total_rows, 3);
        assert_eq!(parsed.rows[0][1], serde_json::Value::Null);
        assert_eq!(parsed.rows[1][1], serde_json::json!(""));
        assert_eq!(parsed.rows[2][1], serde_json::json!(""));
    }

    #[test]
    fn tsv_export_with_null_literal_round_trips_through_the_importer() {
        // 导出端（push_tsv_row + 默认字面量）写出的 TSV，按 TSV 规则导入：
        // NULL 仍是 NULL、空字符串仍是空字符串
        let mut text = String::from("id\tnote\n");
        dbx_formats::csv_export::push_tsv_row(
            &mut text,
            &[serde_json::json!(1), serde_json::Value::Null],
            Some(dbx_formats::csv_export::DEFAULT_CSV_NULL_LITERAL),
        );
        text.push('\n');
        dbx_formats::csv_export::push_tsv_row(
            &mut text,
            &[serde_json::json!(2), serde_json::json!("")],
            Some(dbx_formats::csv_export::DEFAULT_CSV_NULL_LITERAL),
        );

        let parsed = parse_delimited_bytes_with_options(
            text.as_bytes(),
            TableImportSourceFormat::Tsv,
            &TableImportParseOptions::default(),
            10,
        )
        .unwrap();
        assert_eq!(parsed.rows[0][1], serde_json::Value::Null);
        assert_eq!(parsed.rows[1][1], serde_json::json!(""));
    }

    #[test]
    fn csv_null_literal_can_be_replaced_or_disabled() {
        let custom =
            TableImportParseOptions { null_literal: Some("(null)".to_string()), ..TableImportParseOptions::default() };
        let parsed =
            parse_delimited_bytes_with_options(b"id,name\n1,(null)\n2,\n", TableImportSourceFormat::Csv, &custom, 10)
                .unwrap();
        assert_eq!(parsed.rows[0][1], serde_json::Value::Null);
        assert_eq!(parsed.rows[1][1], serde_json::json!(""));

        let legacy =
            TableImportParseOptions { null_literal: Some(String::new()), ..TableImportParseOptions::default() };
        let parsed =
            parse_delimited_bytes_with_options(b"id,name\n1,\n2,Ada\n", TableImportSourceFormat::Csv, &legacy, 10)
                .unwrap();
        assert_eq!(parsed.rows[0][1], serde_json::Value::Null);
        assert_eq!(parsed.rows[1][1], serde_json::json!("Ada"));
    }

    #[test]
    fn csv_null_literal_is_not_reported_as_a_missing_value() {
        // 字面量只按整字段匹配：夹带空格的 `\N ` 不是 NULL，避免误伤真实数据
        let parsed = parse_csv_bytes(b"id,name\n1, \\N \n", 10).unwrap();
        assert_eq!(parsed.rows[0][1], serde_json::json!(" \\N "));
    }

    #[test]
    fn duplicate_csv_headers_map_to_distinct_source_indexes() {
        let parsed = parse_csv_bytes(b"name,name\nAda,Lovelace\n", 10).unwrap();
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "first_name".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name_1".to_string(),
                target_column: "last_name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];

        assert_eq!(parsed.columns, vec!["name", "name_1"]);
        let batch = build_import_insert_batch_from_rows(
            &parsed.rows,
            &parsed.columns,
            &mappings,
            &[],
            "people",
            "public",
            &DatabaseType::Postgres,
        )
        .unwrap()
        .unwrap();

        assert_eq!(
            batch.sql,
            "INSERT INTO \"public\".\"people\" (\"first_name\", \"last_name\") VALUES\n('Ada', 'Lovelace')"
        );
    }

    #[test]
    fn auto_detects_and_parses_gbk_csv() {
        let (bytes, _, had_errors) = encoding_rs::GBK.encode("id,name\n1,中文\n2,上海\n");
        assert!(!had_errors);

        let parsed = parse_delimited_bytes_with_options(
            bytes.as_ref(),
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            10,
        )
        .unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Gbk));
        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("中文")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!("2"), serde_json::json!("上海")]);
    }

    #[test]
    fn parses_windows_1252_csv_when_selected_explicitly() {
        // The byte for "Å" before the newline is invalid UTF-8 and GBK.
        let (bytes, _, had_errors) = encoding_rs::WINDOWS_1252.encode("id,city\n1,Å\n2,Ålesund\n");
        assert!(!had_errors);

        assert!(auto_detect_text_encoding_from_bytes(bytes.as_ref()).is_err());

        let parsed = parse_delimited_bytes_with_options(
            bytes.as_ref(),
            TableImportSourceFormat::Csv,
            &TableImportParseOptions { encoding: Some(TableImportTextEncoding::Windows1252), ..Default::default() },
            10,
        )
        .unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Windows1252));
        assert_eq!(parsed.columns, vec!["id", "city"]);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("Å")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!("2"), serde_json::json!("Ålesund")]);
    }

    #[test]
    fn file_encoding_detection_validates_utf8_and_gbk_in_one_monotonic_scan() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-encoding-{}.csv", uuid::Uuid::new_v4()));
        let bytes = b"id,name\n1,\xD6\xD0\n";
        std::fs::write(&path, bytes).unwrap();
        let mut progress = Vec::new();

        let (encoding, bom_len) =
            auto_detect_text_encoding_from_file_with_progress(&path.to_string_lossy(), |bytes_read| {
                progress.push(bytes_read)
            })
            .unwrap();

        assert_eq!(encoding, TableImportTextEncoding::Gbk);
        assert_eq!(bom_len, 0);
        assert_eq!(progress.last().copied(), Some(bytes.len() as u64));
        assert!(progress.windows(2).all(|window| window[0] <= window[1]));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn windows_1252_file_requires_explicit_encoding_for_preview_and_import() {
        // The byte for "Å" before the newline is invalid UTF-8 and GBK.
        let (bytes, _, had_errors) = encoding_rs::WINDOWS_1252.encode("id,city\n1,Å\n2,Ålesund\n");
        assert!(!had_errors);
        let path = std::env::temp_dir().join(format!("dbx-table-import-encoding-1252-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, bytes.as_ref()).unwrap();
        let mut progress = Vec::new();

        let error = auto_detect_text_encoding_from_file_with_progress(&path.to_string_lossy(), |bytes_read| {
            progress.push(bytes_read)
        })
        .unwrap_err();
        assert!(error.contains("Windows-1252"), "{error}");
        let options =
            TableImportParseOptions { encoding: Some(TableImportTextEncoding::Windows1252), ..Default::default() };
        let preview = parse_delimited_preview_file_with_options(
            &path.to_string_lossy(),
            TableImportSourceFormat::Csv,
            &options,
            10,
        )
        .unwrap();
        let imported =
            parse_delimited_file_with_options(&path.to_string_lossy(), TableImportSourceFormat::Csv, &options, 10)
                .unwrap();
        assert_eq!(preview.effective_encoding, Some(TableImportTextEncoding::Windows1252));
        assert_eq!(preview.rows, imported.rows);
        assert_eq!(imported.rows[1], vec![serde_json::json!("2"), serde_json::json!("Ålesund")]);
        assert_eq!(progress.last().copied(), Some(bytes.len() as u64));
        assert!(progress.windows(2).all(|window| window[0] <= window[1]));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn explicit_encoding_validation_rejects_invalid_tail_before_import() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-invalid-tail-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"id\n1\n\xFF").unwrap();

        let error = validate_text_encoding_from_file_with_progress(
            &path.to_string_lossy(),
            TableImportTextEncoding::Utf8,
            0,
            |_| {},
        )
        .unwrap_err();

        assert!(error.contains("Invalid byte sequence for UTF-8"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn bom_encoding_detection_reports_the_file_as_fully_detected() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-bom-progress-{}.csv", uuid::Uuid::new_v4()));
        let bytes = b"\xEF\xBB\xBFid,name\n1,Ada\n";
        std::fs::write(&path, bytes).unwrap();
        let mut progress = Vec::new();

        let (encoding, bom_len) =
            auto_detect_text_encoding_from_file_with_progress(&path.to_string_lossy(), |bytes_read| {
                progress.push(bytes_read)
            })
            .unwrap();

        assert_eq!(encoding, TableImportTextEncoding::Utf8);
        assert_eq!(bom_len, 3);
        assert_eq!(progress, vec![bytes.len() as u64]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn explicit_utf8_rejects_gbk_csv_without_replacing_data() {
        let (bytes, _, had_errors) = encoding_rs::GBK.encode("id,name\n1,中文\n");
        assert!(!had_errors);
        let options = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Utf8),
            ..TableImportParseOptions::default()
        };

        let error =
            parse_delimited_bytes_with_options(bytes.as_ref(), TableImportSourceFormat::Csv, &options, 10).unwrap_err();

        assert!(error.contains("Invalid byte sequence for UTF-8 encoding"), "{error}");
    }

    #[test]
    fn gbk_option_decodes_gb18030_four_byte_characters() {
        let (bytes, _, had_errors) = encoding_rs::GB18030.encode("id,name\n1,😀\n");
        assert!(!had_errors);

        let parsed = parse_delimited_bytes_with_options(
            bytes.as_ref(),
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            10,
        )
        .unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Gbk));
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("😀")]);
    }

    #[test]
    fn auto_detects_utf16le_bom_csv() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "id,name\n1,中文\n".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }

        let parsed = parse_delimited_bytes_with_options(
            &bytes,
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            10,
        )
        .unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Utf16Le));
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("中文")]);
    }

    #[test]
    fn auto_detects_utf16be_bom_csv() {
        let mut bytes = vec![0xFE, 0xFF];
        for unit in "id,name\n1,中文\n".encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }

        let parsed = parse_delimited_bytes_with_options(
            &bytes,
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            10,
        )
        .unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Utf16Be));
        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("中文")]);
    }

    #[test]
    fn explicit_utf16le_parses_csv_without_bom() {
        let bytes = "id,name\n1,中文\n".encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>();
        let options = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Utf16Le),
            ..TableImportParseOptions::default()
        };

        let parsed = parse_delimited_bytes_with_options(&bytes, TableImportSourceFormat::Csv, &options, 10).unwrap();

        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Utf16Le));
        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("中文")]);
    }

    #[test]
    fn gbk_decoder_preserves_multibyte_character_across_read_chunks() {
        let ascii_prefix = "a".repeat(IMPORT_ENCODING_READ_CHUNK_BYTES - "name\n".len() - 1);
        let csv = format!("name\n{ascii_prefix}中\n");
        let (bytes, _, had_errors) = encoding_rs::GBK.encode(&csv);
        assert!(!had_errors);
        let options = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Gbk),
            ..TableImportParseOptions::default()
        };

        let parsed =
            parse_delimited_bytes_with_options(bytes.as_ref(), TableImportSourceFormat::Csv, &options, 10).unwrap();

        assert_eq!(parsed.rows[0][0], serde_json::json!(format!("{ascii_prefix}中")));
    }

    #[tokio::test]
    async fn preview_reads_real_gbk_file_and_reports_detected_encoding() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-gbk-{}.csv", uuid::Uuid::new_v4()));
        let (bytes, _, had_errors) = encoding_rs::GBK.encode("编号,城市\n1,北京\n2,上海\n");
        assert!(!had_errors);
        std::fs::write(&path, bytes.as_ref()).unwrap();

        let preview = preview_table_import_file_with_request(TableImportPreviewRequest {
            file_path: path.to_string_lossy().to_string(),
            connection_id: None,
            database: None,
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            preview_limit: Some(10),
        })
        .await
        .unwrap();
        let _ = std::fs::remove_file(path);

        assert_eq!(preview.effective_encoding, Some(TableImportTextEncoding::Gbk));
        assert_eq!(preview.columns, vec!["编号", "城市"]);
        assert_eq!(preview.total_rows, 2);
        assert!(!preview.total_rows_exact);
        assert_eq!(preview.rows[0], vec![serde_json::json!("1"), serde_json::json!("北京")]);
    }

    #[test]
    fn bounded_csv_preview_does_not_parse_the_tail() {
        let reader = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .from_reader(&b"id,name\n1,Ada\n\"unterminated"[..]);
        let config =
            effective_delimited_config(TableImportSourceFormat::Csv, &TableImportParseOptions::default()).unwrap();

        let preview = parse_csv_reader_bounded(reader, &config, 1, TableImportTextEncoding::Utf8).unwrap();

        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(preview.rows, vec![vec![serde_json::json!("1"), serde_json::json!("Ada")]]);
        assert_eq!(preview.total_rows, 1);
    }

    #[test]
    fn streams_delimited_rows_in_batches_and_preserves_selected_range() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.csv", uuid::Uuid::new_v4()));
        let bytes = b"report,ignored\nid,name\nnotes,ignored\n1,Ada\n2,Grace\n3,Linus\nsummary,3\n";
        std::fs::write(&path, bytes).unwrap();
        let options = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Utf8),
            title_row: Some(2),
            data_start_row: Some(4),
            last_data_row: Some(6),
            ..TableImportParseOptions::default()
        };
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_delimited_rows_to_channel(
            &path.to_string_lossy(),
            TableImportSourceFormat::Csv,
            &options,
            2,
            ROW_BATCH_TARGET_BYTES,
            sender,
        )
        .unwrap();

        let messages =
            std::iter::from_fn(|| receiver.blocking_recv()).map(|message| message.unwrap()).collect::<Vec<_>>();
        assert!(
            matches!(messages.first(), Some(DelimitedStreamMessage::Header(columns)) if columns == &vec!["id".to_string(), "name".to_string()])
        );
        assert!(matches!(messages.last(), Some(DelimitedStreamMessage::Done)));
        let batches = messages
            .iter()
            .filter_map(|message| match message {
                DelimitedStreamMessage::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(batches.len(), 2);
        assert_eq!(
            batches[0],
            &vec![
                vec![serde_json::json!("1"), serde_json::json!("Ada")],
                vec![serde_json::json!("2"), serde_json::json!("Grace")],
            ]
        );
        assert_eq!(batches[1], &vec![vec![serde_json::json!("3"), serde_json::json!("Linus")]]);
        let bytes_read = messages
            .iter()
            .filter_map(|message| match message {
                DelimitedStreamMessage::Rows { bytes_read, .. } => Some(*bytes_read),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert!(bytes_read.windows(2).all(|window| window[0] <= window[1]));
        assert!(bytes_read.last().copied().unwrap_or_default() <= bytes.len() as u64);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn oceanbase_oracle_delimited_batches_share_oracle_byte_target() {
        for db_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let default = default_import_batch_size(&db_type, None);
            assert_eq!(delimited_batch_target_bytes(&db_type, default), ROW_BATCH_TARGET_BYTES);
            assert_eq!(effective_import_batch_size(&db_type, 50), 50);
        }
        assert_eq!(delimited_batch_target_bytes(&DatabaseType::Sqlite, DEFAULT_BATCH_SIZE), usize::MAX);
    }

    #[test]
    fn oracle_delimited_batches_bound_wide_rows_without_losing_records() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wide.csv");
        let payload = "x".repeat(ROW_BATCH_TARGET_BYTES / 2);
        std::fs::write(&path, format!("id,payload\n1,{payload}\n2,{payload}\n3,end\n")).unwrap();
        let batch_size = default_import_batch_size(&DatabaseType::Oracle, None);
        let (sender, mut receiver) = tokio::sync::mpsc::channel(5);
        stream_delimited_rows_to_channel(
            path.to_str().unwrap(),
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            batch_size,
            delimited_batch_target_bytes(&DatabaseType::Oracle, batch_size),
            sender,
        )
        .unwrap();
        let batches = std::iter::from_fn(|| receiver.blocking_recv())
            .filter_map(|message| match message.unwrap() {
                DelimitedStreamMessage::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].len(), 2);
        assert_eq!(batches[0][0][0], "1");
        assert_eq!(batches[0][1][0], "2");
        assert_eq!(batches[0][1][1], payload);
        assert_eq!(batches[1], vec![vec![serde_json::json!("3"), serde_json::json!("end")]]);
    }

    #[test]
    fn wide_csv_batches_flush_early_and_keep_row_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wide.csv");
        let wide = "宽".repeat(1024);
        std::fs::write(&path, format!("id,name\n1,{wide}\n2,Ada\n3,Grace\n")).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(8);
        stream_delimited_rows_to_channel(
            path.to_str().unwrap(),
            TableImportSourceFormat::Csv,
            &TableImportParseOptions::default(),
            10_000,
            2048,
            sender,
        )
        .unwrap();
        let batches = std::iter::from_fn(|| receiver.blocking_recv())
            .filter_map(|message| match message.unwrap() {
                DelimitedStreamMessage::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0], vec![vec![serde_json::json!("1"), serde_json::json!(wide)]]);
        assert_eq!(
            batches[1],
            vec![
                vec![serde_json::json!("2"), serde_json::json!("Ada")],
                vec![serde_json::json!("3"), serde_json::json!("Grace")]
            ]
        );
    }

    #[test]
    fn streaming_csv_uses_the_same_unique_duplicate_headers_as_preview() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-duplicate-stream-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"name,name\nAda,Lovelace\n").unwrap();
        let options = TableImportParseOptions::default();
        let preview = parse_csv_bytes(b"name,name\nAda,Lovelace\n", 10).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_delimited_rows_to_channel(
            &path.to_string_lossy(),
            TableImportSourceFormat::Csv,
            &options,
            500,
            ROW_BATCH_TARGET_BYTES,
            sender,
        )
        .unwrap();

        let messages =
            std::iter::from_fn(|| receiver.blocking_recv()).map(|message| message.unwrap()).collect::<Vec<_>>();
        assert!(
            matches!(messages.first(), Some(DelimitedStreamMessage::Header(columns)) if columns == &preview.columns)
        );
        assert!(messages.iter().any(|message| {
            matches!(message, DelimitedStreamMessage::Rows { rows, .. } if rows == &vec![vec![serde_json::json!("Ada"), serde_json::json!("Lovelace")]])
        }));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn legacy_xls_uses_a_stricter_non_streaming_file_limit() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-limit-{}.xls", uuid::Uuid::new_v4()));
        let file = File::create(&path).unwrap();
        file.set_len(MAX_LEGACY_XLS_IMPORT_BYTES + 1).unwrap();
        drop(file);

        let error =
            ensure_non_streaming_file_size(&path.to_string_lossy(), TableImportSourceFormat::Excel).unwrap_err();

        assert!(error.contains(&MAX_LEGACY_XLS_IMPORT_BYTES.to_string()));
        ensure_non_streaming_file_size(&path.to_string_lossy(), TableImportSourceFormat::Json).unwrap();
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_tsv_with_tab_delimiter() {
        let parsed = parse_delimited_bytes(b"id\tname\n1\tAda\n", b'\t', 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.total_rows, 1);
        assert_eq!(
            parsed.rows[0],
            vec![serde_json::Value::String("1".to_string()), serde_json::Value::String("Ada".to_string()),]
        );
    }

    #[test]
    fn comma_decimal_separator_matches_preview_and_streamed_rows() {
        let huge = format!("{},25", "9".repeat(400));
        let bytes = format!("amount;note\n12,50;part,number\n-0,25;\\N\n1,2e3;\n1.234,50;plain\n{huge};large\n");
        let path = std::env::temp_dir().join(format!("dbx-comma-decimal-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, &bytes).unwrap();
        let options = TableImportParseOptions {
            delimiter: Some(";".into()),
            decimal_separator: Some(",".into()),
            encoding: Some(TableImportTextEncoding::Utf8),
            ..TableImportParseOptions::default()
        };
        let preview =
            parse_delimited_bytes_with_options(bytes.as_bytes(), TableImportSourceFormat::Delimited, &options, 10)
                .unwrap();
        assert_eq!(
            preview.rows,
            vec![
                vec![serde_json::json!("12.50"), serde_json::json!("part,number")],
                vec![serde_json::json!("-0.25"), serde_json::Value::Null],
                vec![serde_json::json!("1.2e3"), serde_json::json!("")],
                vec![serde_json::json!("1.234,50"), serde_json::json!("plain")],
                vec![serde_json::json!(huge.replace(',', ".")), serde_json::json!("large")],
            ]
        );

        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);
        stream_delimited_rows_to_channel(
            &path.to_string_lossy(),
            TableImportSourceFormat::Delimited,
            &options,
            2,
            ROW_BATCH_TARGET_BYTES,
            sender,
        )
        .unwrap();
        let rows = std::iter::from_fn(|| receiver.blocking_recv())
            .map(|message| message.unwrap())
            .filter_map(|message| match message {
                DelimitedStreamMessage::Rows { rows, .. } => Some(rows),
                _ => None,
            })
            .flatten()
            .collect::<Vec<_>>();
        assert_eq!(rows, preview.rows);

        let default = parse_delimited_bytes_with_options(
            bytes.as_bytes(),
            TableImportSourceFormat::Delimited,
            &TableImportParseOptions { delimiter: Some(";".into()), ..TableImportParseOptions::default() },
            10,
        )
        .unwrap();
        assert_eq!(default.rows[0][0], serde_json::json!("12,50"));

        for (format, bytes) in [
            (TableImportSourceFormat::Csv, &b"amount,note\n\"12,50\",plain\n"[..]),
            (TableImportSourceFormat::Tsv, &b"amount\tnote\n12,50\tplain\n"[..]),
        ] {
            let parsed = parse_delimited_bytes_with_options(
                bytes,
                format,
                &TableImportParseOptions { decimal_separator: Some(",".into()), ..TableImportParseOptions::default() },
                10,
            )
            .unwrap();
            assert_eq!(parsed.rows[0], vec![serde_json::json!("12.50"), serde_json::json!("plain")]);
        }
        let invalid = effective_delimited_config(
            TableImportSourceFormat::Csv,
            &TableImportParseOptions { decimal_separator: Some(";".into()), ..TableImportParseOptions::default() },
        )
        .unwrap_err();
        assert!(invalid.contains("Decimal separator"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_delimited_text_without_header_and_trims_values() {
        let options = TableImportParseOptions {
            delimiter: Some("|".to_string()),
            has_header: Some(false),
            trim_values: Some(true),
            empty_string_as_null: Some(true),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_delimited_bytes_with_options(
            b" 1 | Ada \n 2 |   \n",
            TableImportSourceFormat::Delimited,
            &options,
            10,
        )
        .unwrap();

        assert_eq!(parsed.columns, vec!["column_1", "column_2"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("Ada")]);
        // 默认 NULL 字面量生效时，显式打开的「空字符串作为 NULL」不再接管空字段：
        // 否则字面量刚把 NULL 和空串分开，这里又会把空串重新写成 NULL。
        assert_eq!(parsed.rows[1], vec![serde_json::json!("2"), serde_json::json!("")]);
    }

    #[test]
    fn parses_delimited_text_with_custom_title_and_data_rows() {
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(4),
            last_data_row: Some(5),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_delimited_bytes_with_options(
            b"report,ignored\nid,name\nnotes,ignored\n1,Ada\n2,Grace\nsummary,2\n",
            TableImportSourceFormat::Csv,
            &options,
            10,
        )
        .unwrap();

        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("1"), serde_json::json!("Ada")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!("2"), serde_json::json!("Grace")]);
    }

    #[test]
    fn rejects_title_row_inside_data_range() {
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(1),
            last_data_row: Some(3),
            ..TableImportParseOptions::default()
        };

        assert!(effective_import_row_range(&options).unwrap_err().contains("before the data start row"));
    }

    #[test]
    fn parses_json_array_objects_with_union_columns() {
        let parsed = parse_json_bytes(br#"[{"id":1,"name":"Ada"},{"id":2,"active":true}]"#, 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name", "active"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("Ada"), serde_json::Value::Null,]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!(2), serde_json::Value::Null, serde_json::json!(true),]);
    }

    #[test]
    fn parses_json_with_utf8_bom() {
        let parsed = parse_json_bytes(b"\xEF\xBB\xBF[{\"id\":1,\"name\":\"Ada\"}]", 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.total_rows, 1);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("Ada")]);
    }

    #[test]
    fn json_shape_option_rejects_wrong_row_shape() {
        let options = TableImportParseOptions {
            json_shape: Some(TableImportJsonShape::Objects),
            ..TableImportParseOptions::default()
        };
        let error = parse_json_bytes_with_options(br#"[["id","name"],[1,"Ada"]]"#, &options, 10).unwrap_err();

        assert!(error.contains("configured for object rows"));
    }

    fn json_streaming_fixture(tag: &str, body: &[u8]) -> String {
        let path = std::env::temp_dir().join(format!("dbx-table-import-json-{tag}-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, body).unwrap();
        path.to_string_lossy().to_string()
    }

    /// 流式解析必须与内存版给出完全一致的列清单、行数与行内容。
    #[test]
    fn streaming_json_file_parse_matches_the_in_memory_parser() {
        let fixtures: [String; 7] = [
            r#"[{"id":1,"name":"Ada"},{"id":2,"active":true}]"#.to_string(),
            r#"[["id","name"],[1,"Ada"],[2]]"#.to_string(),
            r#"{"id":1,"nested":{"a":[1,2]},"list":[true,null]}"#.to_string(),
            "[{\"id\":1,\"name\":\"Ada\"}]".to_string(),
            r#"[{"名称":"中文"},{"名称":"emoji 😀"}]"#.to_string(),
            r#"[{"n":1.5},{"n":-2},{"n":9007199254740993}]"#.to_string(),
            r#"[{"id":1},{"id":2},{"id":3},{"id":4},{"id":5}]"#.to_string(),
        ];
        for (index, text) in fixtures.iter().enumerate() {
            let mut body = text.as_bytes().to_vec();
            if index == 3 {
                body.splice(0..0, [0xEF, 0xBB, 0xBF]);
            }
            let path = json_streaming_fixture("match", &body);
            // 预览行数小于总行数时，两条路径都必须按“全体行推列、只保留前 N 行”处理。
            let expected = parse_json_bytes_with_options(&body, &TableImportParseOptions::default(), 2).unwrap();
            let parsed = parse_json_file_streaming(&path, &TableImportParseOptions::default(), 2).unwrap();

            assert_eq!(parsed.columns, expected.columns, "columns for {text}");
            assert_eq!(parsed.total_rows, expected.total_rows, "rows for {text}");
            assert_eq!(parsed.rows, expected.rows, "preview for {text}");
            assert_eq!(parsed.effective_encoding, None);
            let _ = std::fs::remove_file(path);
        }
    }

    /// 流式路径的错误文案与内存版逐条对齐，避免同一种文件给出两种提示。
    #[test]
    fn streaming_json_file_parse_reports_the_same_errors_as_the_in_memory_parser() {
        let cases: [(&[u8], &str); 6] = [
            (b"[]", JSON_IMPORT_NO_ROWS),
            (b"{}", JSON_IMPORT_NO_COLUMNS),
            (b"[[],[]]", JSON_IMPORT_NO_COLUMNS),
            (b"[1,2]", JSON_IMPORT_MIXED_ROW_SHAPES),
            (br#"[{"id":1},[1]]"#, JSON_IMPORT_MIXED_ROW_SHAPES),
            (b"null", JSON_IMPORT_MUST_BE_OBJECT_OR_ARRAY),
        ];
        for (body, needle) in cases {
            let path = json_streaming_fixture("error", body);
            let expected = parse_json_bytes_with_options(body, &TableImportParseOptions::default(), 10).unwrap_err();
            let error = parse_json_file_streaming(&path, &TableImportParseOptions::default(), 10).unwrap_err();

            assert!(expected.contains(needle), "{expected} for {}", String::from_utf8_lossy(body));
            assert_eq!(error, expected, "for {}", String::from_utf8_lossy(body));
            let _ = std::fs::remove_file(path);
        }
    }

    /// 语法错误（截断、多余内容）在流式路径上同样报错，且提示与内存版一致。
    #[test]
    fn streaming_json_file_parse_rejects_malformed_input() {
        for body in [&b"[{\"id\":1}]{}"[..], b"[{\"id\":1}", b"", b"[{\"id\":1},]"] {
            let path = json_streaming_fixture("invalid", body);
            let expected = parse_json_bytes_with_options(body, &TableImportParseOptions::default(), 10).unwrap_err();
            let error = parse_json_file_streaming(&path, &TableImportParseOptions::default(), 10).unwrap_err();

            assert_eq!(error, expected, "for {}", String::from_utf8_lossy(body));
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn streaming_json_file_parse_honors_the_configured_row_shape() {
        let options = TableImportParseOptions {
            json_shape: Some(TableImportJsonShape::Arrays),
            ..TableImportParseOptions::default()
        };
        let path = json_streaming_fixture("shape", br#"[{"id":1}]"#);
        let error = parse_json_file_streaming(&path, &options, 10).unwrap_err();

        assert_eq!(error, JSON_IMPORT_ARRAY_ROWS_REQUIRED);
        let _ = std::fs::remove_file(path);
    }

    /// 导入行来源按批产出，不把整个 JSON 文件的行同时留在内存里。
    #[tokio::test]
    async fn streaming_json_import_splits_wide_rows_without_losing_late_columns() {
        let text = "x".repeat(ROW_BATCH_TARGET_BYTES);
        let body = format!(r#"[{{"a":["{text}"]}},{{"b":2}}]"#);
        let path = json_streaming_fixture("wide", body.as_bytes());
        let mut stream = JsonImportRowStream::open(&path, &TableImportParseOptions::default(), 10).await.unwrap();
        assert_eq!(stream.columns, ["a", "b"]);
        let first = stream.receiver.recv().await.unwrap().unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0][0][0].as_str(), Some(text.as_str()));
        assert!(first[0][1].is_null());
        assert_eq!(
            stream.receiver.recv().await.unwrap().unwrap(),
            vec![vec![serde_json::Value::Null, serde_json::json!(2)]]
        );
        assert!(stream.receiver.recv().await.is_none());
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn streaming_json_import_source_batches_rows() {
        let body = br#"[{"id":1,"name":"Ada"},{"id":2},{"id":3,"name":"Grace"},{"id":4,"name":"Linus"}]"#;
        let path = json_streaming_fixture("stream", body);
        let expected = parse_json_bytes_with_options(body, &TableImportParseOptions::default(), 10).unwrap();

        let mut stream = JsonImportRowStream::open(&path, &TableImportParseOptions::default(), 2).await.unwrap();
        assert_eq!(stream.columns, expected.columns);
        assert_eq!(stream.total_rows, expected.total_rows);

        let mut rows = Vec::new();
        let mut batch_sizes = Vec::new();
        while let Some(batch) = stream.receiver.recv().await.transpose().unwrap() {
            batch_sizes.push(batch.len());
            rows.extend(batch);
        }
        assert_eq!(batch_sizes, vec![2, 2]);
        assert_eq!(rows, expected.rows);
        let _ = std::fs::remove_file(path);
    }

    fn sql_import_options(dialect: DatabaseType) -> TableImportParseOptions {
        TableImportParseOptions { sql_dialect: Some(dialect), ..TableImportParseOptions::default() }
    }

    #[test]
    fn parses_sql_insert_with_column_list_and_comments() {
        let script = b"-- dump header comment\n\
                       /*!40101 SET NAMES utf8mb4 */;\n\
                       CREATE TABLE users (id INT, name TEXT);\n\
                       /* block comment; with semicolon */\n\
                       INSERT INTO `users` (`id`, `name`) VALUES (1, 'Ada'), (2, 'Bob');\n\
                       INSERT INTO users (id, name) VALUES (3, 'Cathy');";
        let options = sql_import_options(DatabaseType::Mysql);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.total_rows, 3);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("Ada")]);
        assert_eq!(parsed.rows[2], vec![serde_json::json!(3), serde_json::json!("Cathy")]);
    }

    #[test]
    fn parses_sql_insert_without_column_list_using_generated_columns() {
        let script = b"INSERT INTO users VALUES (1, 'it''s'), (2, 'back\\'slash');";
        let options = sql_import_options(DatabaseType::Mysql);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();

        assert_eq!(parsed.columns, vec!["column_1", "column_2"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("it's")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!(2), serde_json::json!("back'slash")]);
    }

    #[test]
    fn parses_sql_insert_value_kinds() {
        let script = b"INSERT INTO t (a, b, c, d, e, f) VALUES \
                       (NULL, TRUE, FALSE, -1.5, 3, '2026-01-01 10:00:00');";
        let parsed = parse_sql_bytes(script, 10).unwrap();

        assert_eq!(parsed.total_rows, 1);
        assert_eq!(
            parsed.rows[0],
            vec![
                serde_json::Value::Null,
                serde_json::json!(true),
                serde_json::json!(false),
                serde_json::json!(-1.5),
                serde_json::json!(3),
                serde_json::json!("2026-01-01 10:00:00"),
            ]
        );
    }

    #[test]
    fn sql_import_preserves_current_timestamp_functions() {
        let options = sql_import_options(DatabaseType::Mysql);
        let script = b"INSERT INTO sai_user (id, created_at, updated_at) VALUES (1, NOW(), SYSDATE());";
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();

        assert_eq!(
            parsed.rows[0],
            vec![
                serde_json::json!(1),
                serde_json::json!({ "$dbxSqlImportExpression": "currentTimestamp" }),
                serde_json::json!({ "$dbxSqlImportExpression": "currentTimestamp" }),
            ]
        );
    }

    #[test]
    fn sql_import_emits_current_timestamp_without_quoting_the_marker() {
        let options = sql_import_options(DatabaseType::Mysql);
        let parsed =
            parse_sql_bytes_with_options(b"INSERT INTO sai_user (id, created_at) VALUES (1, NOW());", &options, 10)
                .unwrap();
        let mappings = parsed
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let target_types =
            vec![("id".to_string(), "bigint".to_string()), ("created_at".to_string(), "datetime".to_string())];

        let batches =
            build_import_insert_batches(&parsed, &mappings, &target_types, "sai_user", "", &DatabaseType::Mysql, 500)
                .unwrap();

        assert_eq!(batches.len(), 1);
        let generated_sql = batches[0].sql.replace('\n', " ");
        assert!(
            generated_sql.contains("VALUES (1, CURRENT_TIMESTAMP)"),
            "generated SQL should preserve the server-side time expression: {}",
            batches[0].sql
        );
        assert!(!batches[0].sql.contains(SQL_IMPORT_EXPRESSION_KEY));
    }

    #[test]
    fn sql_import_rejects_replace() {
        let error = parse_sql_bytes(b"REPLACE INTO users (id) VALUES (1);", 10).unwrap_err();
        assert!(error.contains("REPLACE"));
    }

    #[test]
    fn sql_import_rejects_expressions() {
        let error = parse_sql_bytes(b"INSERT INTO t (a) VALUES (UUID());", 10).unwrap_err();
        assert!(error.contains("not supported"));
    }

    #[test]
    fn sql_import_expands_literal_temporal_functions() {
        let options = sql_import_options(DatabaseType::Oracle);
        let script = b"INSERT INTO t (a, b, c) VALUES \
            (TO_DATE('2021-09-08 09:06:25', 'YYYY-MM-DD HH24:MI:SS'), \
             TO_TIMESTAMP('2021-09-08 09:06:25', 'YYYY-MM-DD HH24:MI:SS'), \
             TIMESTAMP '2021-09-08 09:06:25');";
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();

        assert_eq!(parsed.rows[0][0], serde_json::json!("2021-09-08 09:06:25"));
        assert_eq!(parsed.rows[0][1], serde_json::json!("2021-09-08 09:06:25"));
        assert_eq!(parsed.rows[0][2], serde_json::json!("2021-09-08 09:06:25"));
    }

    #[test]
    fn sql_import_expands_typed_date_literal() {
        let script = b"INSERT INTO t (a) VALUES (DATE '2021-09-08');";
        let parsed = parse_sql_bytes(script, 10).unwrap();
        assert_eq!(parsed.rows[0][0], serde_json::json!("2021-09-08"));
    }

    #[test]
    fn sql_import_expands_temporal_function_generic_dialect() {
        // 未指定目标方言（Generic）时也按函数名展开。
        let script = b"INSERT INTO t (a) VALUES (TO_DATE('2021-09-08 09:06:25', 'YYYY-MM-DD HH24:MI:SS'));";
        let parsed = parse_sql_bytes(script, 10).unwrap();
        assert_eq!(parsed.rows[0][0], serde_json::json!("2021-09-08 09:06:25"));
    }

    #[test]
    fn sql_import_rejects_temporal_function_with_non_literal_args() {
        let options = sql_import_options(DatabaseType::Oracle);
        // 列引用作为参数：无法无损展开，应拒绝而非静默改写。
        let error =
            parse_sql_bytes_with_options(b"INSERT INTO t (a) VALUES (TO_DATE(col, 'YYYY-MM-DD'));", &options, 10)
                .unwrap_err();
        assert!(error.contains("not supported"));
    }

    #[test]
    fn sql_import_rejects_unlisted_function_still() {
        // 非白名单函数（如 RAND()）仍按表达式拒绝。
        let options = sql_import_options(DatabaseType::Mysql);
        let error = parse_sql_bytes_with_options(b"INSERT INTO t (a) VALUES (RAND());", &options, 10).unwrap_err();
        assert!(error.contains("not supported"));
    }

    #[test]
    fn sql_import_rejects_binary_literals() {
        let error = parse_sql_bytes(b"INSERT INTO t (a) VALUES (X'1A2B');", 10).unwrap_err();
        assert!(error.contains("binary/hex"));
    }

    fn sql_import_identity_mappings(columns: &[String]) -> Vec<TableImportColumnMapping> {
        columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect()
    }

    fn write_sql_import_script(content: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("dbx-table-import-hex-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn sql_import_writes_mysql_hex_literals_back_unchanged() {
        // 第三列是恰好以 0x 开头的普通文本，不能被当成二进制。
        let script = b"INSERT INTO t (id, bytes, note) VALUES \
            (1, X'ACED0005', '0x41'), (2, 0xabc, 'x'), (3, X'', ''), (4, NULL, NULL);";
        for db_type in [DatabaseType::Mysql, DatabaseType::Goldendb, DatabaseType::StarRocks] {
            let parsed = parse_sql_bytes_with_options(script, &sql_import_options(db_type), 10).unwrap();
            // 目标列类型未知、为文本或为 BIT 时也必须原样写回，由服务器解释。
            for bytes_type in ["longblob", "varchar(20)", "bit(32)", ""] {
                let target_types = [("id", "int"), ("bytes", bytes_type), ("note", "varchar(20)")]
                    .into_iter()
                    .filter(|(_, data_type)| !data_type.is_empty())
                    .map(|(name, data_type)| (name.to_string(), data_type.to_string()))
                    .collect::<Vec<_>>();
                let mappings = sql_import_identity_mappings(&parsed.columns);
                let batches =
                    build_import_insert_batches(&parsed, &mappings, &target_types, "t", "", &db_type, 500).unwrap();
                let sql = batches.iter().map(|batch| batch.sql.as_str()).collect::<Vec<_>>().join("\n");
                for expected in ["(1, X'ACED0005', '0x41')", "(2, X'0abc', 'x')", "(3, X'', '')", "(4, NULL, NULL)"] {
                    assert!(sql.contains(expected), "{db_type:?}/{bytes_type}: missing {expected} in {sql}");
                }
            }
        }
    }

    #[test]
    fn sql_import_rejects_hex_literals_for_targets_without_binary_support() {
        // Doris 与 ManticoreSearch 沿用 MySQL 词法，但没有可以建表的二进制列类型。
        for db_type in [
            DatabaseType::Doris,
            DatabaseType::ManticoreSearch,
            DatabaseType::Postgres,
            DatabaseType::Sqlite,
            DatabaseType::SqlServer,
            DatabaseType::Oracle,
        ] {
            let options = sql_import_options(db_type);
            let error = parse_sql_bytes_with_options(b"INSERT INTO t (a) VALUES (X'1A2B');", &options, 10).unwrap_err();
            assert!(error.contains("binary/hex"), "{db_type:?}: {error}");
        }
        let options = sql_import_options(DatabaseType::Mysql);
        let error = parse_sql_bytes_with_options(b"INSERT INTO t (a) VALUES (X'zz');", &options, 10).unwrap_err();
        assert!(error.contains("invalid hex literal"), "{error}");
    }

    #[test]
    fn sql_import_never_emits_unvalidated_hex_markers() {
        // 标记会经过前端往返，伪造的内容只能作为普通文本写入。
        let columns = vec!["a".to_string()];
        let plan = compile_import_plan(&columns, &sql_import_identity_mappings(&columns), &[])
            .unwrap()
            .with_sql_hex_literals(true);
        for forged in ["41'); DROP TABLE t; -- ", "414", "AC…"] {
            let rows = vec![vec![serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: forged })]];
            let values = import_value_rows_sql(&rows, &plan, &DatabaseType::Mysql, false, None, 0);
            assert!(!values[0].contains("X'"), "{}", values[0]);
            assert!(values[0].starts_with("('{"), "{}", values[0]);
        }
    }

    #[test]
    fn sql_import_hex_marker_shaped_json_remains_json() {
        let parsed = parse_json_bytes(br#"[{"payload":{"$dbxSqlImportHexLiteral":"4142"}}]"#, 10).unwrap();
        let mappings = sql_import_identity_mappings(&parsed.columns);
        let target_types = [("payload".to_string(), "TEXT".to_string())];
        let batches =
            build_import_insert_batches(&parsed, &mappings, &target_types, "t", "", &DatabaseType::Mysql, 10).unwrap();
        assert!(batches[0].sql.contains(r#"'{"$dbxSqlImportHexLiteral":"4142"}'"#), "{}", batches[0].sql);

        let plan = build_import_create_table_plan(&parsed, &mappings, "t", "", &DatabaseType::Mysql).unwrap();
        assert_eq!(plan.columns[0].data_type, "JSON");
    }

    #[tokio::test]
    async fn sql_import_distinguishes_qualified_table_names_in_preview_and_import() {
        let cases = [
            (
                DatabaseType::Mysql,
                "INSERT INTO one.t VALUES (X'41'); INSERT INTO two.t VALUES (X'42');",
                "one.t",
                "two.t",
            ),
            (
                DatabaseType::Mysql,
                "USE one; INSERT INTO t VALUES (X'41'); USE two; INSERT INTO t VALUES (X'42');",
                "one.t",
                "two.t",
            ),
            (
                DatabaseType::SqlServer,
                "USE [one]; INSERT INTO dbo.t VALUES (1); USE [two]; INSERT INTO dbo.t VALUES (2);",
                "one.dbo.t",
                "two.dbo.t",
            ),
        ];
        for (database_type, script, first, second) in cases {
            let options = sql_import_options(database_type);
            let expected = format!("SQL import supports one table per file; found '{first}' and '{second}'");
            let error = parse_sql_bytes_with_options(script.as_bytes(), &options, 10).unwrap_err();
            assert_eq!(error, expected);

            let path = write_sql_import_script(script.as_bytes());
            let file_path = path.to_string_lossy();
            let error = parse_sql_streaming_preview(&file_path, &options, 10).await.unwrap_err();
            assert_eq!(error, expected);
            let mut stream = SqlImportRowStream::open(&file_path, &options, None).await.unwrap();
            let error = stream.next_batch(10).await.unwrap_err();
            assert_eq!(error, expected);
            let _ = std::fs::remove_file(path);
        }

        let same = b"USE `one`; INSERT INTO t VALUES (X'41'); INSERT INTO `one`.t VALUES (X'42');";
        let parsed = parse_sql_bytes_with_options(same, &sql_import_options(DatabaseType::Mysql), 10).unwrap();
        assert_eq!(parsed.total_rows, 2);
    }

    #[tokio::test]
    async fn sql_import_probe_carries_use_context_across_chunks() {
        let mut script = String::from("USE one; INSERT INTO t VALUES (UUID());\n");
        while script.len() < 3 * crate::sql_file_import::SQL_FILE_READ_CHUNK_BYTES {
            script.push_str("INSERT INTO t VALUES (1);\n");
        }
        script.push_str("USE two; INSERT INTO t VALUES (2);");
        let options = sql_import_options(DatabaseType::Mysql);
        let expected = "SQL import supports one table per file; found 'one.t' and 'two.t'";
        let error = parse_sql_bytes_with_options(script.as_bytes(), &options, 10).unwrap_err();
        assert_eq!(error, expected);

        let path = write_sql_import_script(script.as_bytes());
        let file_path = path.to_string_lossy();
        let error = parse_sql_streaming_preview(&file_path, &options, 10).await.unwrap_err();
        assert_eq!(error, expected);
        let mut stream = SqlImportRowStream::open(&file_path, &options, None).await.unwrap();
        let error = stream.next_batch(10).await.unwrap_err();
        assert!(error.contains("expressions"), "{error}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn sql_import_creates_binary_columns_for_hex_literals() {
        // 转储常把空 BLOB 写成 ''，不能因为先读到文本就建成 TEXT 列。
        let script = b"INSERT INTO t (id, bytes) VALUES (1, ''), (2, X'ACED');";
        for (db_type, expected) in [
            (DatabaseType::Mysql, "LONGBLOB"),
            (DatabaseType::Goldendb, "LONGBLOB"),
            (DatabaseType::StarRocks, "VARBINARY"),
        ] {
            let parsed = parse_sql_bytes_with_options(script, &sql_import_options(db_type), 10).unwrap();
            let mappings = sql_import_identity_mappings(&parsed.columns);
            let plan = build_import_create_table_plan(&parsed, &mappings, "t", "", &db_type).unwrap();
            assert_eq!(plan.columns[0].data_type, "BIGINT");
            assert_eq!(plan.columns[1].data_type, expected);
        }
    }

    #[test]
    fn sql_import_reports_other_tables_before_unsupported_content() {
        let expected = "SQL import supports one table per file; found 'ACT_GE_BYTEARRAY' and 'ACT_GE_PROPERTY'";
        let other = "INSERT INTO `db`.`ACT_GE_PROPERTY` (`NAME_`) VALUES ('x');";
        for (db_type, rejected) in [
            (DatabaseType::Mysql, "INSERT IGNORE INTO `ACT_GE_BYTEARRAY` (`ID_`) VALUES (1);"),
            (DatabaseType::Mysql, "REPLACE INTO ACT_GE_BYTEARRAY (`ID_`) VALUES (1);"),
            (DatabaseType::Mysql, "INSERT INTO `ACT_GE_BYTEARRAY` (`ID_`) VALUES (UUID());"),
            (DatabaseType::Mysql, "/* c */ INSERT INTO `db`.`ACT_GE_BYTEARRAY` (`ID_`) VALUES (1 2 3);"),
            (DatabaseType::Sqlite, "INSERT OR REPLACE INTO `ACT_GE_BYTEARRAY` (`ID_`) VALUES (1);"),
            (DatabaseType::Sqlite, "INSERT INTO `ACT_GE_BYTEARRAY` (`ID_`) VALUES (X'AC');"),
        ] {
            let script = format!("{rejected}\nSET NAMES utf8;\n{rejected}\n{other}");
            let options = sql_import_options(db_type);
            let error = parse_sql_bytes_with_options(script.as_bytes(), &options, 10).unwrap_err();
            assert_eq!(error, expected, "{rejected}");

            // 只有一张表时，原始原因才是用户需要看到的信息。
            let single = format!("{rejected}\n{}", rejected.replace("ACT_GE", "act_ge"));
            let error = parse_sql_bytes_with_options(single.as_bytes(), &options, 10).unwrap_err();
            assert!(!error.contains("one table per file"), "{rejected}: {error}");
        }
    }

    #[test]
    fn sql_import_table_probe_reads_names_from_long_statements() {
        // 截断点落在多字节字符与未闭合字符串中间时，表名仍要能取到。
        let statement =
            format!("INSERT INTO `订单` (`备注`) VALUES ('{}');", "中".repeat(SQL_IMPORT_TABLE_PROBE_BYTES));
        for padding in 0..3 {
            let statement = format!("INSERT {}{}", " ".repeat(padding), &statement["INSERT ".len()..]);
            assert_eq!(
                sql_import_insert_table_name(&statement, &MySqlDialect {}, SqlImportDialectFamily::MySql),
                Some(vec!["订单".to_string()])
            );
        }
        let cases: [(&str, SqlImportDialectFamily, Option<&[&str]>); 6] = [
            (
                "INSERT INTO [dbo].[Order Items] VALUES (1)",
                SqlImportDialectFamily::SqlServer,
                Some(&["dbo", "Order Items"]),
            ),
            ("INSERT INTO [one]..[Items] VALUES (1)", SqlImportDialectFamily::SqlServer, Some(&["one", "", "Items"])),
            ("INSERT INTO Users VALUES (1)", SqlImportDialectFamily::Postgres, Some(&["users"])),
            ("INSERT INTO \"Users\" VALUES (1)", SqlImportDialectFamily::Postgres, Some(&["Users"])),
            ("CREATE TABLE t (id INT)", SqlImportDialectFamily::MySql, None),
            ("INSERT", SqlImportDialectFamily::MySql, None),
        ];
        for (statement, family, expected) in cases {
            let dialect = sql_import_parser_dialect(family);
            let parsed = sql_import_insert_table_name(statement, dialect.as_ref(), family);
            assert_eq!(
                parsed,
                expected.map(|parts| parts.iter().map(|part| part.to_string()).collect()),
                "{statement}"
            );
        }
    }

    #[tokio::test]
    async fn streaming_sql_preview_finds_other_tables_beyond_the_rejected_chunk() {
        // 被拒绝的语句与第二张表相隔多个解码分块。
        let mut script = String::from("INSERT INTO a (id) VALUES (UUID());\n");
        while script.len() < 3 * crate::sql_file_import::SQL_FILE_READ_CHUNK_BYTES {
            script.push_str("INSERT INTO a (id) VALUES (1);\n");
        }
        let options = sql_import_options(DatabaseType::Mysql);

        let path = write_sql_import_script(script.as_bytes());
        let error = parse_sql_streaming_preview(&path.to_string_lossy(), &options, 10).await.unwrap_err();
        assert!(error.contains("expressions"), "{error}");
        let _ = std::fs::remove_file(path);

        script.push_str("INSERT INTO b (id) VALUES (1);\n");
        let path = write_sql_import_script(script.as_bytes());
        let error = parse_sql_streaming_preview(&path.to_string_lossy(), &options, 10).await.unwrap_err();
        assert_eq!(error, "SQL import supports one table per file; found 'a' and 'b'");
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn streaming_sql_preview_rejects_binary_values_the_target_cannot_store() {
        // mysqldump 默认写出的 `_binary '..'` 由解码器改写成 X'..'，流式路径必须同样拒绝。
        let single = "INSERT INTO a (id, bytes) VALUES (1, X'ACED'), (2, _binary 'abc');\n";
        for db_type in [DatabaseType::Doris, DatabaseType::ManticoreSearch] {
            let options = sql_import_options(db_type);
            for (script, expected) in [
                (single.to_string(), "binary/hex literals"),
                (single.replace("X'ACED'", "NULL"), "binary/hex literals"),
                // 整库导出仍要能转交「执行 SQL 文件」。
                (format!("{single}INSERT INTO b (id) VALUES (1);"), "one table per file; found 'a' and 'b'"),
            ] {
                let path = write_sql_import_script(script.as_bytes());
                let error = parse_sql_streaming_preview(&path.to_string_lossy(), &options, 10).await.unwrap_err();
                assert!(error.contains(expected), "{db_type:?}: {error}");
                let _ = std::fs::remove_file(path);
            }
        }
    }

    #[tokio::test]
    async fn sql_preview_shortens_long_hex_values_but_import_reads_them_in_full() {
        let hex = "AC".repeat(SQL_IMPORT_PREVIEW_HEX_DIGITS);
        // 第二行是 mysqldump 默认写出的原始字节。
        let mut script = format!("INSERT INTO t (id, bytes) VALUES (1, X'{hex}'), (2, _binary '").into_bytes();
        script.extend_from_slice(b"\xAC\xED\\0\x05');");
        let path = write_sql_import_script(&script);
        let file_path = path.to_string_lossy().into_owned();
        let options = sql_import_options(DatabaseType::Mysql);

        let preview = preview_table_import_file_with_request(TableImportPreviewRequest {
            file_path: file_path.clone(),
            source_format: Some(TableImportSourceFormat::Sql),
            preview_limit: None,
            connection_id: None,
            database: None,
            source_ref: None,
            parse_options: options.clone(),
        })
        .await
        .unwrap();
        let shortened = format!("{}…", &hex[..SQL_IMPORT_PREVIEW_HEX_DIGITS]);
        assert_eq!(preview.rows[0][1], serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: shortened }));
        assert_eq!(preview.rows[1][1], serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: "ACED0005" }));

        let mut stream = SqlImportRowStream::open(&file_path, &options, None).await.unwrap();
        let rows = stream.next_batch(10).await.unwrap().unwrap();
        assert_eq!(rows[0][1], serde_json::json!({ SQL_IMPORT_HEX_LITERAL_KEY: hex }));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn sql_import_supports_bit_literals() {
        let script = b"INSERT INTO t_calendar (id, workday) VALUES (1, b'1'), (2, b'0'), (3, B'1'), (4, b'101');";
        let options = sql_import_options(DatabaseType::Mysql);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();
        assert_eq!(parsed.columns, vec!["id", "workday"]);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("1")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!(2), serde_json::json!("0")]);
        assert_eq!(parsed.rows[2], vec![serde_json::json!(3), serde_json::json!("1")]);
        assert_eq!(parsed.rows[3], vec![serde_json::json!(4), serde_json::json!("101")]);

        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "workday".to_string(),
                target_column: "workday".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let target_types = vec![("id".to_string(), "int".to_string()), ("workday".to_string(), "bit(8)".to_string())];
        let batches =
            build_import_insert_batches(&parsed, &mappings, &target_types, "t_calendar", "", &DatabaseType::Mysql, 500)
                .unwrap();
        assert_eq!(batches.len(), 1);
        assert_eq!(
            batches[0].sql,
            "INSERT INTO `t_calendar` (`id`, `workday`) VALUES\n(1, b'1'),\n(2, b'0'),\n(3, b'1'),\n(4, b'101')"
        );
    }

    #[test]
    fn sql_import_rejects_non_bit_byte_literals() {
        let error = parse_sql_bytes(b"INSERT INTO t (a) VALUES (B'xyz');", 10).unwrap_err();
        assert!(error.contains("binary/hex"));
    }

    #[test]
    fn sql_import_rejects_insert_select() {
        let error = parse_sql_bytes(b"INSERT INTO t (a) SELECT a FROM other;", 10).unwrap_err();
        assert!(error.contains("VALUES"));
    }

    #[test]
    fn sql_import_postgres_treats_backslash_as_literal() {
        // PostgreSQL 普通字符串中的反斜杠是字面量，不解释为转义。
        let script = b"INSERT INTO t (a) VALUES ('a\\nb');";
        let options = sql_import_options(DatabaseType::Postgres);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();
        assert_eq!(parsed.rows[0], vec![serde_json::json!("a\\nb")]);
    }

    #[test]
    fn sql_import_mysql_decodes_backslash_escapes() {
        // MySQL 普通字符串中的反斜杠转义（\n → 换行）。
        let script = b"INSERT INTO t (a) VALUES ('a\\nb');";
        let options = sql_import_options(DatabaseType::Mysql);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();
        assert_eq!(parsed.rows[0], vec![serde_json::json!("a\nb")]);
    }

    #[test]
    fn sql_import_postgres_distinguishes_quoted_identifiers() {
        // 加引号的 "Foo" 与未加引号的 foo 在 PostgreSQL 中是不同标识符。
        let script = b"INSERT INTO t (\"Foo\", foo) VALUES (1, 2);";
        let options = sql_import_options(DatabaseType::Postgres);
        let parsed = parse_sql_bytes_with_options(script, &options, 10).unwrap();
        assert_eq!(parsed.columns, vec!["Foo", "foo"]);
    }

    #[test]
    fn sql_import_postgres_rejects_mismatched_quoted_column_lists() {
        // "Foo" 与 foo 不同，不能合并为同一张表的列清单。
        let script = b"INSERT INTO t (\"Foo\") VALUES (1); INSERT INTO t (foo) VALUES (2);";
        let options = sql_import_options(DatabaseType::Postgres);
        let error = parse_sql_bytes_with_options(script, &options, 10).unwrap_err();
        assert!(error.contains("different column lists"));
    }

    #[test]
    fn sql_import_rejects_multiple_tables() {
        let script = b"INSERT INTO a VALUES (1); INSERT INTO b VALUES (2);";
        let error = parse_sql_bytes(script, 10).unwrap_err();

        assert!(error.contains("one table per file"));
    }

    #[test]
    fn sql_import_rejects_row_arity_mismatch() {
        let script = b"INSERT INTO t (a, b) VALUES (1, 2), (3);";
        let error = parse_sql_bytes(script, 10).unwrap_err();

        assert!(error.contains("expects 2 columns"));
    }

    #[test]
    fn sql_import_rejects_file_without_insert_statements() {
        let error = parse_sql_bytes(b"CREATE TABLE t (id INT); SET NAMES utf8;", 10).unwrap_err();

        assert!(error.contains("No INSERT statements found"));
    }

    #[test]
    fn sql_import_caps_preview_rows_but_counts_total() {
        let script = b"INSERT INTO t (id) VALUES (1), (2), (3), (4), (5);";
        let parsed = parse_sql_bytes(script, 2).unwrap();

        assert_eq!(parsed.total_rows, 5);
        assert_eq!(parsed.rows.len(), 2);
    }

    #[test]
    fn sql_import_decodes_gbk_script() {
        // INSERT INTO t (name) VALUES ('中文'); encoded as GBK
        let mut script = b"INSERT INTO t (name) VALUES ('".to_vec();
        script.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]);
        script.extend_from_slice(b"');");
        let options = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Gbk),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_sql_bytes_with_options(&script, &options, 10).unwrap();

        assert_eq!(parsed.rows[0], vec![serde_json::json!("中文")]);
        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Gbk));
    }

    #[test]
    fn parses_sql_insert_with_semicolon_and_quote_inside_comments() {
        // 注释里的分号与引号不能作为语句边界；字符串里的分号同理
        let script = b"-- note: don't split; here\n\
                       INSERT INTO t (a) VALUES ('a;b'), ('it -- not a comment');";
        let parsed = parse_sql_bytes(script, 10).unwrap();

        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!("a;b")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!("it -- not a comment")]);
    }

    /// 流式行流必须与整份解析产出完全一致的列、行与总行数，
    /// 否则超过 100 MB 的脚本会得到与旧路径不同的结果。
    #[tokio::test]
    async fn streaming_sql_rows_match_whole_file_parsing() {
        let script = "-- dump header\n\
                      /*!40101 SET NAMES utf8mb4 */;\n\
                      CREATE TABLE users (id INT, name TEXT);\n\
                      INSERT INTO `users` (`id`, `name`) VALUES (1, 'Ada'), (2, 'Bob');\n\
                      INSERT INTO users (id, name) VALUES (3, 'Cathy');\n\
                      INSERT INTO users (id, name) VALUES (4, 'a;b');\n";
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, script).unwrap();
        let file_path = path.to_string_lossy().to_string();
        let options = sql_import_options(DatabaseType::Mysql);

        let expected = parse_sql_bytes_with_options(script.as_bytes(), &options, usize::MAX).unwrap();
        let mut stream = SqlImportRowStream::open(&file_path, &options, None).await.unwrap();
        let mut rows = Vec::new();
        while let Some(batch) = stream.next_batch(2).await.unwrap() {
            assert!(batch.len() <= 2, "batch size must respect the requested limit");
            rows.extend(batch);
        }

        assert_eq!(stream.columns(), Some(expected.columns.clone()));
        assert_eq!(rows, expected.rows);
        assert_eq!(stream.total_rows(), expected.total_rows);
        let _ = std::fs::remove_file(path);
    }

    /// 脚本远大于一次解码分块（256 KiB），语句必须跨分块正确拼接。
    #[tokio::test]
    async fn streaming_sql_rows_span_decode_chunks() {
        let mut script = String::new();
        for index in 0..30000 {
            script.push_str(&format!("INSERT INTO t (id, name) VALUES ({index}, 'row-{index}');\n"));
        }
        assert!(
            script.len() > 4 * crate::sql_file_import::SQL_FILE_READ_CHUNK_BYTES,
            "script must span multiple decoder chunks to exercise cross-chunk statement assembly"
        );
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, &script).unwrap();
        let file_path = path.to_string_lossy().to_string();
        let options = sql_import_options(DatabaseType::Mysql);

        let expected = parse_sql_bytes_with_options(script.as_bytes(), &options, usize::MAX).unwrap();
        let mut stream = SqlImportRowStream::open(&file_path, &options, None).await.unwrap();
        let mut rows = Vec::new();
        while let Some(batch) = stream.next_batch(500).await.unwrap() {
            rows.extend(batch);
        }

        assert_eq!(rows.len(), 30000);
        assert_eq!(rows, expected.rows);
        assert_eq!(stream.columns(), Some(vec!["id".to_string(), "name".to_string()]));
        assert_eq!(stream.total_rows(), 30000);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn streaming_sql_preview_keeps_row_count_exact() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, "INSERT INTO t (id) VALUES (1), (2), (3), (4), (5);").unwrap();
        let file_path = path.to_string_lossy().to_string();

        let parsed = parse_sql_streaming_preview(&file_path, &TableImportParseOptions::default(), 2).await.unwrap();

        assert_eq!(parsed.total_rows, 5);
        assert_eq!(parsed.rows.len(), 2);
        assert_eq!(parsed.columns, vec!["id"]);
        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Utf8));
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn streaming_sql_preview_reports_missing_insert_statements() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, "CREATE TABLE t (id INT); SET NAMES utf8;").unwrap();

        let error = parse_sql_streaming_preview(&path.to_string_lossy(), &TableImportParseOptions::default(), 10)
            .await
            .unwrap_err();

        assert!(error.contains("No INSERT statements found"));
        let _ = std::fs::remove_file(path);
    }

    /// 流式路径必须同时支持显式编码与自动探测 GBK，否则旧路径能导入的脚本会解码成乱码。
    #[tokio::test]
    async fn streaming_sql_preview_decodes_gbk_with_and_without_explicit_encoding() {
        let mut script = b"INSERT INTO t (name) VALUES ('".to_vec();
        script.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]);
        script.extend_from_slice(b"');");
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.sql", uuid::Uuid::new_v4()));
        std::fs::write(&path, &script).unwrap();
        let file_path = path.to_string_lossy().to_string();

        let explicit = TableImportParseOptions {
            encoding: Some(TableImportTextEncoding::Gbk),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_sql_streaming_preview(&file_path, &explicit, 10).await.unwrap();
        assert_eq!(parsed.rows[0], vec![serde_json::json!("中文")]);
        assert_eq!(parsed.effective_encoding, Some(TableImportTextEncoding::Gbk));

        let detected = parse_sql_streaming_preview(&file_path, &TableImportParseOptions::default(), 10).await.unwrap();
        assert_eq!(detected.rows[0], vec![serde_json::json!("中文")]);
        assert_eq!(detected.effective_encoding, Some(TableImportTextEncoding::Gbk));
        let _ = std::fs::remove_file(path);
    }

    /// `.sql`、JSON 与 `.xlsx`/`.xlsm` 都已经改成流式解析，不应再受 100 MB 非流式上限约束。
    #[test]
    fn streaming_imports_are_not_size_capped() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-limit-{}.sql", uuid::Uuid::new_v4()));
        let file = File::create(&path).unwrap();
        file.set_len(MAX_NON_STREAMING_IMPORT_BYTES + 1).unwrap();
        drop(file);

        ensure_non_streaming_file_size(&path.to_string_lossy(), TableImportSourceFormat::Sql).unwrap();
        ensure_non_streaming_file_size(&path.to_string_lossy(), TableImportSourceFormat::Json).unwrap();
        let xlsx_path = std::env::temp_dir().join(format!("dbx-table-import-limit-{}.xlsx", uuid::Uuid::new_v4()));
        let xlsx_file = File::create(&xlsx_path).unwrap();
        xlsx_file.set_len(MAX_NON_STREAMING_IMPORT_BYTES + 1).unwrap();
        drop(xlsx_file);
        ensure_non_streaming_file_size(&xlsx_path.to_string_lossy(), TableImportSourceFormat::Excel).unwrap();
        ensure_non_streaming_file_size(&xlsx_path.to_string_lossy(), TableImportSourceFormat::Json).unwrap();
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(xlsx_path);
    }

    /// `.xlsm` 与 `.xlsx` 走同一条流式解析路径，因此同样不受非流式上限约束；
    /// 其他被显式标记为 Excel 的路径仍然由 calamine 整份读入，必须保留上限。
    #[test]
    fn macro_enabled_workbooks_stream_but_materialized_excel_paths_stay_capped() {
        let xlsm_path = std::env::temp_dir().join(format!("dbx-table-import-limit-{}.xlsm", uuid::Uuid::new_v4()));
        let xlsm_file = File::create(&xlsm_path).unwrap();
        xlsm_file.set_len(MAX_NON_STREAMING_IMPORT_BYTES + 1).unwrap();
        drop(xlsm_file);
        ensure_non_streaming_file_size(&xlsm_path.to_string_lossy(), TableImportSourceFormat::Excel).unwrap();

        let mislabeled_path = std::env::temp_dir().join(format!("dbx-table-import-limit-{}.txt", uuid::Uuid::new_v4()));
        let mislabeled_file = File::create(&mislabeled_path).unwrap();
        mislabeled_file.set_len(MAX_NON_STREAMING_IMPORT_BYTES + 1).unwrap();
        drop(mislabeled_file);
        let error = ensure_non_streaming_file_size(&mislabeled_path.to_string_lossy(), TableImportSourceFormat::Excel)
            .unwrap_err();
        assert!(error.contains("File too large for excel import"), "{error}");

        let _ = std::fs::remove_file(xlsm_path);
        let _ = std::fs::remove_file(mislabeled_path);
    }

    /// 流式 `.sql` 在读完整份脚本之前，`total_rows` 只是已解析的部分行数。
    /// 失败与取消事件必须沿用「总数未知」这个标志，否则界面会把 19000 行导入
    /// 显示成 `19000 / 2771` 这种自相矛盾的进度。
    #[test]
    fn streaming_import_error_and_cancel_report_total_rows_as_inexact() {
        let request = TableImportRequest {
            import_id: "import-stream".to_string(),
            connection_id: "connection-1".to_string(),
            database: "db".to_string(),
            schema: "public".to_string(),
            table: "users".to_string(),
            file_path: "stream.sql".to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Sql),
            parse_options: TableImportParseOptions::default(),
            mappings: vec![],
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 500,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };
        let started_at = Instant::now();
        let mut events = vec![import_cancelled_progress(&request.import_id, 19_000, 2_771, false, started_at)];
        {
            let mut callback = |progress: TableImportProgress| events.push(progress);
            emit_import_error_with_total_rows_exact(&mut callback, &request, 19_000, 2_771, false, started_at, "boom");
            // 非流式来源的总数在写入前就已知，沿用原来的精确语义。
            emit_import_error(&mut callback, &request, 19_000, 2_771, started_at, "boom");
        }

        assert_eq!(events.len(), 3);
        assert_eq!(events[0].status, TableImportStatus::Cancelled);
        assert_eq!(events[1].status, TableImportStatus::Error);
        assert_eq!(events[2].status, TableImportStatus::Error);
        assert_eq!(events[0].rows_imported, 19_000);
        assert_eq!(events[1].rows_imported, 19_000);
        assert!(!events[0].total_rows_exact, "cancelled streaming import must not claim an exact total");
        assert!(!events[1].total_rows_exact, "failed streaming import must not claim an exact total");
        assert!(events[2].total_rows_exact, "non-streaming sources keep reporting exact totals");
        assert!(events[1].error.as_deref().unwrap_or_default().contains("boom"));
    }

    #[test]
    fn parses_selected_excel_sheet() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[
            XlsxWorksheetData {
                sheet_name: Some("First".to_string()),
                columns: vec!["id".to_string()],
                column_types: vec![],
                column_comments: vec![],
                rows: vec![vec![serde_json::json!(1)]],
                numeric_column_right_align: false,
                auto_filter: None,
                header_comment_rows: false,
            },
            XlsxWorksheetData {
                sheet_name: Some("Second".to_string()),
                columns: vec!["name".to_string()],
                column_types: vec![],
                column_comments: vec![],
                rows: vec![vec![serde_json::json!("Ada")]],
                numeric_column_right_align: false,
                auto_filter: None,
                header_comment_rows: false,
            },
        ])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();

        let options =
            TableImportParseOptions { sheet_name: Some("Second".to_string()), ..TableImportParseOptions::default() };
        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(xlsx_sheet_names(&path.to_string_lossy()).unwrap(), vec!["First", "Second"]);
        assert_eq!(parsed.columns, vec!["name"]);
        assert_eq!(parsed.rows, vec![vec![serde_json::json!("Ada")]]);
        assert_eq!(
            mapping_indexes(
                &parsed,
                &[TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "display_name".to_string(),
                    target_data_type: None,
                    generator: None,
                }],
            )
            .unwrap(),
            vec![(Some(0), "display_name".to_string())]
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn fast_excel_preview_reads_only_requested_rows_and_reuses_sheet_metadata() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-preview-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[
            XlsxWorksheetData {
                sheet_name: Some("First".to_string()),
                columns: vec!["id".to_string()],
                column_types: vec![],
                column_comments: vec![],
                rows: vec![vec![serde_json::json!(1)]],
                numeric_column_right_align: false,
                auto_filter: None,
                header_comment_rows: false,
            },
            XlsxWorksheetData {
                sheet_name: Some("Second".to_string()),
                columns: vec!["name".to_string()],
                column_types: vec![],
                column_comments: vec![],
                rows: vec![vec![serde_json::json!("Ada")], vec![serde_json::json!("Grace")]],
                numeric_column_right_align: false,
                auto_filter: None,
                header_comment_rows: false,
            },
        ])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();
        let options =
            TableImportParseOptions { sheet_name: Some("Second".to_string()), ..TableImportParseOptions::default() };

        let (preview, sheets) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 1).unwrap();

        assert_eq!(sheets, vec!["First", "Second"]);
        assert_eq!(preview.columns, vec!["name"]);
        assert_eq!(preview.rows, vec![vec![serde_json::json!("Ada")]]);
        assert_eq!(preview.total_rows, 1);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_shared_strings_use_disk_index_above_memory_limit() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-shared-index-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A2"/>
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>name</t></si><si><r><t>Ada</t></r><rPh sb="0" eb="3"><t>ignored</t></rPh></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();

        let mut strings = open_xlsx_shared_strings(&mut zip, 0).unwrap();
        assert!(strings.disk_files().is_some(), "disk-backed shared strings");
        assert_eq!(strings.get(0).unwrap().as_deref(), Some("name"));
        assert_eq!(strings.get(1).unwrap().as_deref(), Some("Ada"));
        drop(strings);
        drop(zip);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn xlsx_shared_strings_validation_reports_progress_and_cancels_before_header() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-shared-cancel-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A2"/>
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>
</worksheet>"#;
        let shared_items =
            (0..8192).map(|index| format!("<si><t>{index:04}-{}</t></si>", "x".repeat(512))).collect::<String>();
        let shared_strings_xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="8193" uniqueCount="8193">
  <si><t>name</t></si>{shared_items}
</sst>"#
        );
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(&shared_strings_xml))).unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_check = cancelled.clone();
        let cancelled_on_progress = cancelled.clone();
        let cancel_requested_at = Arc::new(std::sync::Mutex::new(None::<Instant>));
        let cancel_requested_on_progress = cancel_requested_at.clone();
        let mut progress = Vec::new();

        let error = validate_xlsx_worksheet_for_import(
            path.to_string_lossy().to_string(),
            TableImportParseOptions::default(),
            None,
            HashSet::new(),
            "shared-strings-cancel",
            &move |_| {
                let cancelled = cancelled_for_check.clone();
                Box::pin(async move { cancelled.load(Ordering::Acquire) })
            },
            |bytes_read| {
                progress.push(bytes_read);
                let mut requested_at = cancel_requested_on_progress.lock().unwrap();
                if requested_at.is_none() {
                    *requested_at = Some(Instant::now());
                }
                cancelled_on_progress.store(true, Ordering::Release);
            },
        )
        .await
        .unwrap_err();
        let cancel_latency = cancel_requested_at
            .lock()
            .unwrap()
            .as_ref()
            .expect("cancellation must be requested during shared strings preprocessing")
            .elapsed();

        assert_eq!(error, "Import cancelled");
        assert!(!progress.is_empty(), "shared strings preprocessing must report progress before the header");
        assert!(progress.windows(2).all(|window| window[0] <= window[1]));
        assert!(cancel_latency < Duration::from_secs(1), "cancellation took {cancel_latency:?} after the request");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_two_pass_progress_is_monotonic_and_reserves_half_for_each_pass() {
        assert_eq!(xlsx_import_pass_progress(0, 101, false), 0);
        assert_eq!(xlsx_import_pass_progress(101, 101, false), 50);
        assert_eq!(xlsx_import_pass_progress(0, 101, true), 50);
        assert_eq!(xlsx_import_pass_progress(101, 101, true), 101);
    }

    #[test]
    fn xlsx_disk_shared_strings_do_not_leave_named_spill_files() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-shared-anonymous-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A1"/>
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">
  <si><t>sensitive-value</t></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();
        let before = xlsx_named_spill_files();

        let strings = open_xlsx_shared_strings(&mut zip, 0).unwrap();
        let named_spill_files: Vec<_> = xlsx_named_spill_files().difference(&before).cloned().collect();

        drop(strings);
        drop(zip);
        let _ = std::fs::remove_file(path);
        let remaining_spill_files: Vec<_> = xlsx_named_spill_files().difference(&before).cloned().collect();
        assert!(
            named_spill_files.is_empty(),
            "disk-backed shared strings created named spill files: {named_spill_files:?}"
        );
        assert!(
            remaining_spill_files.is_empty(),
            "disk-backed shared strings left named spill files: {remaining_spill_files:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn xlsx_disk_shared_strings_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let path = std::env::temp_dir().join(format!("dbx-table-import-shared-perms-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A2"/>
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>name</t></si><si><t>Ada</t></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();

        let strings = open_xlsx_shared_strings(&mut zip, 0).unwrap();
        let (data_file, index_file) = strings.disk_files().expect("disk-backed shared strings");

        // Both spill files must be readable and writable only by the owner so other local
        // users cannot read sensitive shared-string content while an import is in flight.
        for spill_file in [data_file, index_file] {
            let mode = spill_file.metadata().unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "unexpected shared-string spill-file mode: {mode:o}");
        }

        drop(strings);
        drop(zip);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn xlsx_disk_shared_strings_are_cleaned_up_after_parse_failure() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-shared-fail-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A1"/>
  <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>
</worksheet>"#;
        // Malformed XML: the reader spills the first string to disk, then errors on the
        // broken markup, so the temp files must still be removed on the error path.
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>name</t></si><si><t>Ada</t></si> <<< broken"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();
        let mut zip = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();

        let before = xlsx_named_spill_files();
        let result = open_xlsx_shared_strings(&mut zip, 0);
        assert!(result.is_err(), "expected malformed shared strings to fail parsing");
        let leaked: Vec<_> = xlsx_named_spill_files().difference(&before).cloned().collect();
        assert!(leaked.is_empty(), "spill files leaked after parse failure: {leaked:?}");

        drop(zip);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn streaming_excel_rows_avoid_materializing_the_full_range() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[XlsxWorksheetData {
            sheet_name: Some("Rows".to_string()),
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
            ],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &TableImportParseOptions::default(),
            1,
            None,
            HashSet::new(),
            false,
            sender,
        )
        .unwrap();

        let mut messages = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            messages.push(message.unwrap());
        }
        assert!(
            matches!(messages.first(), Some(XlsxStreamMessage::Header(columns)) if columns == &vec!["id".to_string(), "name".to_string()])
        );
        let streamed_rows = messages
            .into_iter()
            .filter_map(|message| match message {
                XlsxStreamMessage::Rows(rows) => Some(rows),
                _ => None,
            })
            .flatten()
            .collect::<Vec<_>>();
        assert_eq!(streamed_rows.len(), 2);
        assert_eq!(streamed_rows[0], vec![serde_json::json!(1), serde_json::json!("Ada")]);
        assert_eq!(streamed_rows[1], vec![serde_json::json!(2), serde_json::json!("Grace")]);
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn xlsx_value_maps_write_integer_codes_and_reject_invalid_rules_before_truncate() {
        let dir = tempfile::tempdir().unwrap();
        let state =
            AppState::new(crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap());
        let database = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE items (code INTEGER, label TEXT); INSERT INTO items VALUES (999, 'old')",
        )
        .await
        .unwrap();
        let pool_key = "map:session:import";
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key.into(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id":"map","name":"mapping","db_type":"sqlite","host":"","port":0,
            "username":"","password":"","database":database.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert("map".into(), config);

        let path = dir.path().join("data.xlsx");
        let sheet = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <dimension ref="A1:B3"/><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>gender</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>男</t></is></c><c r="B2" t="inlineStr"><is><t>男</t></is></c></row>
            <row r="3"><c r="A3" t="inlineStr"><is><t>女</t></is></c><c r="B3" t="inlineStr"><is><t>unknown</t></is></c></row>
          </sheetData></worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet, None)).unwrap();
        let mut request: TableImportRequest = serde_json::from_value(serde_json::json!({
            "importId":"map-invalid","connectionId":"map","database":"","schema":"","table":"items",
            "filePath":path.to_string_lossy(),"sourceFormat":"excel","mode":"truncate","batchSize":1,
            "parseOptions":{"excelValueMaps":{"gender":{"男":"1","女":""}}},
            "mappings":[{"sourceColumn":"gender","targetColumn":"code"},{"sourceColumn":"name","targetColumn":"label"}]
        }))
        .unwrap();
        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(error.contains("non-empty values"), "{error}");
        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT code,label FROM items").await.unwrap().rows;
        assert_eq!(serde_json::json!(rows), serde_json::json!([[999, "old"]]));

        request.import_id = "map-valid".into();
        request.parse_options.excel_value_maps.get_mut("gender").unwrap().insert("女".into(), "2".into());
        let summary = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary.rows_imported, 2);
        let rows =
            crate::db::sqlite::execute_query(&sqlite, "SELECT code,label FROM items ORDER BY code").await.unwrap().rows;
        assert_eq!(serde_json::json!(rows), serde_json::json!([[1, "男"], [2, "unknown"]]));

        // Preview sees only column B. A later row starts in A and would shift the mapped values.
        let sparse = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="B1" t="inlineStr"><is><t>男</t></is></c></row>
            <row r="2"><c r="A2" t="inlineStr"><is><t>女</t></is></c></row>
        </sheetData></worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sparse, None)).unwrap();
        request.import_id = "map-sparse".into();
        request.parse_options = TableImportParseOptions { title_row: Some(0), ..Default::default() };
        let (preview, _) = parse_xlsx_preview_file_with_options(&request.file_path, &request.parse_options, 1).unwrap();
        assert_eq!(preview.columns, ["column_1"]);
        request.prepared_source = Some(TableImportPreparedSource {
            fingerprint: import_source_fingerprint(
                &request.file_path,
                TableImportSourceFormat::Excel,
                &request.parse_options,
            )
            .unwrap(),
            columns: preview.columns,
            rows: preview.rows,
            total_rows: preview.total_rows,
            total_rows_exact: false,
            effective_encoding: None,
        });
        request.mappings.truncate(1);
        request.mappings[0].source_column = "column_1".into();
        request
            .parse_options
            .excel_value_maps
            .insert("column_1".into(), BTreeMap::from([("男".into(), "1".into()), ("女".into(), "2".into())]));
        let prepared = validated_prepared_import_source(&request, TableImportSourceFormat::Excel).unwrap();
        assert_eq!(prepared.columns, ["column_1"]);
        assert!(prepared.rows.is_empty());
        request.parse_options.sheet_index = Some(1);
        assert!(validated_prepared_import_source(&request, TableImportSourceFormat::Excel).is_none());
        request.parse_options.sheet_index = None;
        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(error.contains("columns confirmed by the preview"), "{error}");
        let remaining =
            crate::db::sqlite::execute_query(&sqlite, "SELECT code,label FROM items ORDER BY code").await.unwrap().rows;
        assert_eq!(remaining, rows);
    }

    #[tokio::test]
    async fn truncate_xlsx_with_malformed_tail_preserves_existing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "xlsx-truncate-tail";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (999, 'old')",
        )
        .await
        .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "XLSX truncate tail test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);

        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B4"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row>
    <row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t>Ada</t></is></c></row>
    <row r="3"><c r="A3"><v>2</v></c><c r="B3" t="inlineStr"><is><t>Grace</t></is></c></row>
    <row r="4"><c r="A4"><v>3</v></c><c r="B4" t="inlineStr"><is><t>Linus</t></is></c></row>
  </broken>
</worksheet>"#;
        let xlsx_path = dir.path().join("malformed-tail.xlsx");
        std::fs::write(&xlsx_path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let request = TableImportRequest {
            import_id: "malformed-tail".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: xlsx_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Excel),
            parse_options: TableImportParseOptions::default(),
            mappings: vec![
                TableImportColumnMapping {
                    source_column: "id".to_string(),
                    target_column: "id".to_string(),
                    target_data_type: None,
                    generator: None,
                },
                TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "name".to_string(),
                    target_data_type: None,
                    generator: None,
                },
            ],
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 1,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(!error.is_empty());

        let rows =
            crate::db::sqlite::execute_query(&sqlite, "SELECT id, name FROM items ORDER BY id").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(999), serde_json::json!("old")]]);
    }

    #[tokio::test]
    async fn cancelling_xlsx_after_validation_prevents_non_transactional_truncate() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "cancel-xlsx-after-validation";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (999, 'old')",
        )
        .await
        .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "Cancel XLSX validation test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);

        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row>
    <row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t>Ada</t></is></c></row>
  </sheetData>
</worksheet>"#;
        let xlsx_path = dir.path().join("cancel-after-validation.xlsx");
        std::fs::write(&xlsx_path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let request = TableImportRequest {
            import_id: "cancel-xlsx-after-validation".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: xlsx_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Excel),
            parse_options: TableImportParseOptions::default(),
            mappings: vec![
                TableImportColumnMapping {
                    source_column: "id".to_string(),
                    target_column: "id".to_string(),
                    target_data_type: None,
                    generator: None,
                },
                TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "name".to_string(),
                    target_data_type: None,
                    generator: None,
                },
            ],
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 1,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Mysql,
            &pool_key,
            |_| Box::pin(async { true }),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error, "Import cancelled");

        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT id, name FROM items").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(999), serde_json::json!("old")]]);
    }

    #[tokio::test]
    async fn cancelling_before_first_truncate_batch_preserves_existing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "cancel-truncate-first-batch";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (999, 'old')",
        )
        .await
        .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "Cancel truncate first batch test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let csv_path = dir.path().join("rows.csv");
        std::fs::write(&csv_path, b"id,name\n1,Ada\n2,Grace\n").unwrap();
        let request = TableImportRequest {
            import_id: "cancel-before-first-batch".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: csv_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            mappings: vec![
                TableImportColumnMapping {
                    source_column: "id".to_string(),
                    target_column: "id".to_string(),
                    target_data_type: None,
                    generator: None,
                },
                TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "name".to_string(),
                    target_data_type: None,
                    generator: None,
                },
            ],
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 1,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { true }),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(error, "Import cancelled");

        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT id, name FROM items").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(999), serde_json::json!("old")]]);
    }

    #[test]
    fn streaming_excel_rows_preserve_offset_ranges_and_temporal_styles() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-offset-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(false, &[("C3", 1, 45996.0), ("D3", 2, 45996.0)])).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(vec!["column_1".to_string(), "column_2".to_string()]),
            HashSet::new(),
            false,
            sender,
        )
        .unwrap();

        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }
        assert_eq!(
            streamed_rows,
            vec![vec![serde_json::json!("2025-12-05"), serde_json::json!("2025-12-05 00:00:00")]]
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn streaming_excel_rows_preserve_numeric_display_text_for_text_targets() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-format-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(false, &[("A1", 5, 10.0)])).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &options,
            500,
            Some(vec!["column_1".to_string()]),
            HashSet::from(["column_1".to_string()]),
            false,
            sender,
        )
        .unwrap();

        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }
        assert_eq!(streamed_rows, vec![vec![serde_json::json!("10.0")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn streaming_excel_rows_preserve_custom_title_and_data_range() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-range-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[XlsxWorksheetData {
            sheet_name: Some("Rows".to_string()),
            columns: vec!["report".to_string(), "ignored".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![
                vec![serde_json::json!("id"), serde_json::json!("name")],
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
                vec![serde_json::json!("summary"), serde_json::json!(2)],
            ],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(3),
            last_data_row: Some(4),
            ..TableImportParseOptions::default()
        };
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_xlsx_rows_to_channel(&path.to_string_lossy(), &options, 500, None, HashSet::new(), false, sender)
            .unwrap();

        let mut columns = Vec::new();
        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            match message.unwrap() {
                XlsxStreamMessage::Header(header) => columns = header,
                XlsxStreamMessage::Rows(rows) => streamed_rows.extend(rows),
                _ => {}
            }
        }
        assert_eq!(columns, vec!["id", "name"]);
        assert_eq!(
            streamed_rows,
            vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
            ]
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn streaming_excel_rows_reject_data_beyond_preview_columns() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-wide-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B2"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c></row>
    <row r="2"><c r="A2"><v>7</v></c><c r="B2" t="inlineStr"><is><t>unexpected</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let (sender, _receiver) = tokio::sync::mpsc::channel(16);

        let error = stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &TableImportParseOptions::default(),
            500,
            Some(vec!["id".to_string()]),
            HashSet::new(),
            false,
            sender,
        )
        .unwrap_err();

        assert!(error.contains("beyond the 1 columns confirmed by the preview"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn streaming_excel_rows_accept_sparse_empty_cells() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-stream-sparse-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:C2"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1"/><c r="C1" t="inlineStr"><is><t>name</t></is></c></row>
    <row r="2"><c r="A2"><v>7</v></c><c r="B2"/><c r="C2" t="inlineStr"><is><t>Ada</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let (sender, mut receiver) = tokio::sync::mpsc::channel(16);

        stream_xlsx_rows_to_channel(
            &path.to_string_lossy(),
            &TableImportParseOptions::default(),
            500,
            None,
            HashSet::new(),
            false,
            sender,
        )
        .unwrap();

        let mut streamed_rows = Vec::new();
        while let Some(message) = receiver.blocking_recv() {
            if let XlsxStreamMessage::Rows(rows) = message.unwrap() {
                streamed_rows.extend(rows);
            }
        }
        assert_eq!(streamed_rows, vec![vec![serde_json::json!(7), serde_json::Value::Null, serde_json::json!("Ada")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn fast_excel_preview_matches_calamine_when_row_and_cell_references_are_omitted() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-preview-implicit-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B2"/>
  <sheetData>
    <row><c t="inlineStr"><is><t>id</t></is></c><c t="inlineStr"><is><t>name</t></is></c></row>
    <row><c><v>7</v></c><c t="inlineStr"><is><t>Ada</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();

        let parsed =
            parse_xlsx_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10).unwrap();
        let (preview, _) =
            parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10)
                .unwrap();

        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(preview.rows, vec![vec![serde_json::json!(7), serde_json::json!("Ada")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn fast_excel_preview_advances_past_empty_cells_with_implicit_references() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-preview-empty-cell-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:C2"/>
  <sheetData>
    <row><c t="inlineStr"><is><t>id</t></is></c><c/><c t="inlineStr"><is><t>name</t></is></c></row>
    <row><c><v>7</v></c><c/><c t="inlineStr"><is><t>Ada</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();

        let parsed =
            parse_xlsx_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10).unwrap();
        let (preview, _) =
            parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10)
                .unwrap();

        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(preview.columns, vec!["id", "column_2", "name"]);
        assert_eq!(preview.rows, vec![vec![serde_json::json!(7), serde_json::Value::Null, serde_json::json!("Ada")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn fast_excel_preview_excludes_phonetic_runs_from_shared_and_inline_strings() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-preview-phonetic-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:B2"/>
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>inline</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><r><t>大阪</t></r><rPh sb="0" eb="2"><t>おおさか</t></rPh></is></c></row>
  </sheetData>
</worksheet>"#;
        let shared_strings_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>shared</t></si>
  <si><r><t>東京</t></r><rPh sb="0" eb="2"><t>とうきょう</t></rPh></si>
</sst>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, Some(shared_strings_xml))).unwrap();

        let parsed =
            parse_xlsx_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10).unwrap();
        let (preview, _) =
            parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10)
                .unwrap();

        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(preview.rows, vec![vec![serde_json::json!("東京"), serde_json::json!("大阪")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn fast_excel_preview_ignores_stale_and_overwide_dimensions() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-preview-dimension-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:XFD1048576"/>
  <sheetData>
    <row r="100"><c r="A100" t="inlineStr"><is><t>id</t></is></c><c r="B100" t="inlineStr"><is><t>name</t></is></c></row>
    <row r="101"><c r="A101"><v>8</v></c><c r="B101" t="inlineStr"><is><t>Grace</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();

        let options = TableImportParseOptions {
            title_row: Some(100),
            data_start_row: Some(101),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(preview.columns, parsed.columns);
        assert_eq!(preview.rows, parsed.rows);
        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(preview.rows, vec![vec![serde_json::json!(8), serde_json::json!("Grace")]]);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn formats_unclassified_excel_datetimes_conservatively() {
        let date_cell = Data::DateTime(ExcelDateTime::new(45996.0, calamine::ExcelDateTimeType::DateTime, false));
        let time_cell = Data::DateTime(ExcelDateTime::new(0.5, calamine::ExcelDateTimeType::DateTime, false));
        let duration_cell = Data::DateTime(ExcelDateTime::new(2.5, calamine::ExcelDateTimeType::TimeDelta, false));

        let date_value = xlsx_cell_value(&date_cell);
        let time_value = xlsx_cell_value(&time_cell);

        assert_eq!(date_value, serde_json::json!("2025-12-05 00:00:00"));
        assert_eq!(time_value, serde_json::json!("0.5"));
        assert_eq!(xlsx_cell_value(&duration_cell), serde_json::json!("60:00:00"));
        assert_eq!(infer_value_type(&date_value), Some(ImportInferredType::Timestamp));
        assert_eq!(infer_value_type(&time_value), Some(ImportInferredType::Decimal));
        assert_eq!(
            infer_value_type(&serde_json::json!("=\"2026-06-24 02:00:07\"")),
            Some(ImportInferredType::Timestamp)
        );
    }

    #[test]
    fn renders_common_excel_numeric_display_formats() {
        let display = |value, format_code: &str| {
            xlsx_numeric_display_text(
                value,
                Some(&XlsxCellStyle { number_format: Some(Arc::from(format_code)), ..Default::default() }),
            )
        };

        assert_eq!(display(42.0, "00000"), "00042");
        assert_eq!(display(1234.5, "#,##0.00"), "1,234.50");
        assert_eq!(display(1234.0, "0.00E+00"), "1.23E+03");
        assert_eq!(display(0.125, "0.0%"), "12.5%");
        assert_eq!(display(1234.5, "[$€-407]#,##0.00"), "€1.234,50");
        assert_eq!(display(1234.5, "[$-407]#,##0.00"), "1.234,50");
        assert_eq!(display(1234.5, "[$-409]#,##0.00"), "1,234.50");
        assert_eq!(display(12.5, "["), "12.5");
    }

    fn postgres_import_batches(
        rows: Vec<Vec<serde_json::Value>>,
        target_types: &[(&str, &str)],
    ) -> Vec<ImportSqlBatch> {
        import_batches_for(rows, target_types, &DatabaseType::Postgres)
    }

    fn import_batches_for(
        rows: Vec<Vec<serde_json::Value>>,
        target_types: &[(&str, &str)],
        db_type: &DatabaseType,
    ) -> Vec<ImportSqlBatch> {
        let data = ParsedImportFile {
            columns: target_types.iter().map(|(column, _)| column.to_string()).collect(),
            rows,
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = target_types
            .iter()
            .map(|(column, _)| TableImportColumnMapping {
                source_column: column.to_string(),
                target_column: column.to_string(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let target_column_types = target_types
            .iter()
            .map(|(column, data_type)| (column.to_string(), data_type.to_string()))
            .collect::<Vec<_>>();
        build_import_insert_batches(&data, &mappings, &target_column_types, "issue_6491", "", db_type, 500).unwrap()
    }

    #[test]
    fn postgres_import_converts_valid_thousands_separators_for_numeric_targets() {
        for (value, data_type, expected) in [
            ("1,234.56", "numeric(18,2)", "'1234.56'"),
            ("-1,234.56", "numeric(18,2)", "'-1234.56'"),
            ("+1,234.56", "numeric(18,2)", "'1234.56'"),
            ("1,234.00", "numeric(18,2)", "'1234.00'"),
            ("1,234,567.89", "decimal(12,2)", "'1234567.89'"),
            ("1,234", "bigint", "'1234'"),
            ("12,345", "integer", "'12345'"),
            ("1,234,567,890", "bigint", "'1234567890'"),
            ("1,234.5", "double precision", "'1234.5'"),
            ("1,234.5", "real", "'1234.5'"),
        ] {
            let batches = postgres_import_batches(vec![vec![serde_json::json!(value)]], &[("amount", data_type)]);
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO \"issue_6491\" (\"amount\") VALUES\n({expected})"),
                "{value} -> {data_type}"
            );
        }
    }

    #[test]
    fn mysql_import_converts_valid_thousands_separators_for_numeric_targets() {
        // #11993: MySQL/TiDB imports previously kept "123,456" as text, so a
        // numeric target column rejected the row.
        for (value, data_type, expected) in [
            ("123,456", "bigint", "123456"),
            ("1,234.56", "decimal(18,2)", "1234.56"),
            ("-1,234.56", "decimal(18,2)", "-1234.56"),
            ("1,234,567,890", "bigint", "1234567890"),
            ("1,234.5", "double", "1234.5"),
        ] {
            let batches = import_batches_for(
                vec![vec![serde_json::json!(value)]],
                &[("amount", data_type)],
                &DatabaseType::Mysql,
            );
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO `issue_6491` (`amount`) VALUES\n({expected})"),
                "{value} -> {data_type}"
            );
        }
    }

    #[test]
    fn sqlite_affinity_preserves_empty_text_and_explicit_nulls_on_import() {
        for db in [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1] {
            let rows = vec![
                vec![serde_json::json!(""), serde_json::json!("")],
                vec![serde_json::Value::Null, serde_json::Value::Null],
            ];
            let batches = import_batches_for(rows, &[("n", "INTEGER"), ("d", "DATE")], &db);
            assert!(batches[0].sql.ends_with("('', ''),\n(NULL, NULL)"), "{db:?}: {}", batches[0].sql);
        }
    }

    #[test]
    fn csv_empty_fields_import_as_null_for_numeric_and_temporal_targets() {
        // #17222: with the dialog defaults (empty fields stay empty strings, only `\N` is
        // NULL) an empty cell reached a PostgreSQL BIGINT column as `''` and the whole
        // import failed with `invalid input syntax for type bigint: ""`.
        let options = TableImportParseOptions {
            has_header: Some(true),
            empty_string_as_null: Some(false),
            null_literal: None,
            ..Default::default()
        };
        let parsed = parse_delimited_bytes_with_options(
            "name,born,debut,note\nA,190,2026-01-02,\nB,,,x\nC,174,,\\N\n".as_bytes(),
            TableImportSourceFormat::Csv,
            &options,
            10,
        )
        .unwrap();
        assert_eq!(parsed.rows[1][1], serde_json::json!(""), "the parser keeps the empty field as an empty string");

        for (db_type, expected) in [
            (
                DatabaseType::Postgres,
                "INSERT INTO \"issue_6491\" (\"name\", \"born\", \"debut\", \"note\") VALUES\n\
                 ('A', '190', '2026-01-02', ''),\n('B', NULL, NULL, 'x'),\n('C', '174', NULL, NULL)",
            ),
            (
                DatabaseType::Mysql,
                "INSERT INTO `issue_6491` (`name`, `born`, `debut`, `note`) VALUES\n\
                 ('A', 190, '2026-01-02', ''),\n('B', NULL, NULL, 'x'),\n('C', 174, NULL, NULL)",
            ),
        ] {
            let batches = import_batches_for(
                parsed.rows.clone(),
                &[("name", "text"), ("born", "bigint"), ("debut", "date"), ("note", "text")],
                &db_type,
            );
            assert_eq!(batches[0].sql, expected, "{db_type:?}");
        }

        // PostgreSQL COPY and SQL Server bulk rows go through the same normalization.
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2, 3],
            vec!["name", "born", "debut", "note"].into_iter().map(str::to_string).collect(),
            vec![
                Some("text".to_string()),
                Some("bigint".to_string()),
                Some("timestamp without time zone".to_string()),
                Some("text".to_string()),
            ],
        );
        assert_eq!(
            build_postgres_copy_text_row(&parsed.rows[1], &plan, None, 1).unwrap(),
            b"B\t\\N\t\\N\tx\n".to_vec()
        );
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2, 3],
            vec!["name", "born", "debut", "note"].into_iter().map(str::to_string).collect(),
            vec![
                Some("nvarchar(max)".to_string()),
                Some("money".to_string()),
                Some("datetime2(7)".to_string()),
                Some("nvarchar(max)".to_string()),
            ],
        );
        assert_eq!(
            sqlserver_bulk_text_row(&parsed.rows[0], &plan, None, 0, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap(),
            vec![
                Some("A".to_string()),
                Some("190".to_string()),
                Some("2026-01-02 00:00:00".to_string()),
                Some(String::new())
            ]
        );
        assert_eq!(
            sqlserver_bulk_text_row(&parsed.rows[1], &plan, None, 1, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap(),
            vec![Some("B".to_string()), None, None, Some("x".to_string())]
        );

        for data_type in [
            "integer",
            "int4",
            "int unsigned",
            "double precision",
            "NUMBER(10,2)",
            "BINARY_DOUBLE",
            "smallmoney",
            "Int64",
            "UInt8",
            "Float64",
            "Decimal128(4)",
            "Nullable(Int64)",
            "LowCardinality(Nullable(Date32))",
            "DateTime64(3)",
            "datetime2(7)",
            "smalldatetime",
            "datetimeoffset",
            "timestamptz",
            "TIMESTAMP(6) WITH TIME ZONE",
            "time without time zone",
            "INTERVAL DAY TO SECOND",
            "year",
        ] {
            assert!(is_numeric_or_temporal_import_target_type(data_type), "{data_type}");
        }
        for data_type in
            ["text", "varchar(20)", "Nullable(String)", "bytea", "boolean", "uuid", "json", "interval_text", "integers"]
        {
            assert!(!is_numeric_or_temporal_import_target_type(data_type), "{data_type}");
        }
        assert_eq!(
            normalize_import_value(&serde_json::json!(""), None, &DatabaseType::Postgres, false, None),
            serde_json::json!("")
        );
    }

    #[test]
    fn whitespace_only_fields_import_as_null_for_numeric_and_temporal_targets() {
        // Excel cells "cleared" with a space arrive as `" "` and the create-table inference
        // sample (first 100 rows) may never see one, so the column stays numeric; strict
        // MySQL/MariaDB then rejects the row with `ERROR 1366: Incorrect integer value: ' '`.
        // Whitespace-only text therefore follows the same NULL rule as `""` (#17222).
        for value in [" ", "\u{00a0}", " \t\r\n"] {
            let batches = import_batches_for(
                vec![vec![serde_json::json!(value), serde_json::json!(value)]],
                &[("n", "int"), ("d", "date")],
                &DatabaseType::Mysql,
            );
            assert_eq!(batches[0].sql, "INSERT INTO `issue_6491` (`n`, `d`) VALUES\n(NULL, NULL)");

            let batches =
                import_batches_for(vec![vec![serde_json::json!(value)]], &[("n", "bigint")], &DatabaseType::Postgres);
            assert_eq!(batches[0].sql, "INSERT INTO \"issue_6491\" (\"n\") VALUES\n(NULL)");
        }

        // Text targets keep the whitespace byte-for-byte...
        let batches = import_batches_for(vec![vec![serde_json::json!(" ")]], &[("note", "text")], &DatabaseType::Mysql);
        assert_eq!(batches[0].sql, "INSERT INTO `issue_6491` (`note`) VALUES\n(' ')");

        // ...and SQLite affinity keeps the source's whitespace even in typed columns.
        for db in [DatabaseType::Sqlite, DatabaseType::Rqlite, DatabaseType::Turso, DatabaseType::CloudflareD1] {
            let batches = import_batches_for(vec![vec![serde_json::json!(" ")]], &[("n", "INTEGER")], &db);
            assert!(batches[0].sql.ends_with("(' ')"), "{db:?}: {}", batches[0].sql);
        }
    }

    #[test]
    fn mysql_import_preserves_thousands_separators_for_text_targets() {
        // A text column must keep the literal characters the user wrote.
        for data_type in ["varchar(64)", "text"] {
            let batches = import_batches_for(
                vec![vec![serde_json::json!("123,456")]],
                &[("amount", data_type)],
                &DatabaseType::Mysql,
            );
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO `issue_6491` (`amount`) VALUES\n('123,456')"),
                "{data_type}"
            );
        }
    }

    #[test]
    fn mysql_import_keeps_malformed_grouping_untouched() {
        for value in ["1,23,4", "12,34.56", "1,,234", ",123", "123,", "1,234,", "1,234.5.6", "abc,123", "1,234abc"] {
            let batches = import_batches_for(
                vec![vec![serde_json::json!(value)]],
                &[("amount", "decimal(18,2)")],
                &DatabaseType::Mysql,
            );
            assert_eq!(batches[0].sql, format!("INSERT INTO `issue_6491` (`amount`) VALUES\n('{value}')"), "{value}");
        }
    }

    #[test]
    fn postgres_import_preserves_thousands_separators_for_text_targets() {
        for data_type in ["varchar(64)", "text"] {
            let batches = postgres_import_batches(vec![vec![serde_json::json!("1,234.56")]], &[("amount", data_type)]);
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO \"issue_6491\" (\"amount\") VALUES\n('1,234.56')"),
                "{data_type}"
            );
        }
    }

    #[test]
    fn postgres_import_keeps_malformed_grouping_untouched() {
        for value in ["1,23,4", "12,34.56", "1,,234", ",123", "123,", "1,234,", "1,234.5.6", "abc,123", "1,234abc"] {
            let batches = postgres_import_batches(vec![vec![serde_json::json!(value)]], &[("amount", "numeric(18,2)")]);
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO \"issue_6491\" (\"amount\") VALUES\n('{value}')"),
                "{value}"
            );
        }
    }

    #[test]
    fn postgres_import_keeps_plain_numeric_and_empty_values_unchanged() {
        for (value, data_type, expected) in [
            (serde_json::json!("1234.56"), "numeric(18,2)", "'1234.56'"),
            (serde_json::json!("0"), "numeric(18,2)", "'0'"),
            (serde_json::json!("1234.56"), "bigint", "'1234.56'"),
            (serde_json::json!(1234.56), "numeric(18,2)", "1234.56"),
        ] {
            let label = value.to_string();
            let batches = postgres_import_batches(vec![vec![value]], &[("amount", data_type)]);
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO \"issue_6491\" (\"amount\") VALUES\n({expected})"),
                "{label} -> {data_type}"
            );
        }
    }

    #[test]
    fn postgres_copy_import_uses_canonical_numeric_text() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["amount".to_string()],
            vec![Some("numeric(18,2)".to_string())],
        );
        let (_, data) =
            build_postgres_copy_text_batch(&[vec![serde_json::json!("1,234.56")]], &plan, "issue_6491", "", None)
                .unwrap();
        assert_eq!(data, b"1234.56\n");
    }

    #[test]
    fn excel_text_cell_with_thousands_separator_imports_to_postgres_numeric() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-6491-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A3"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>amount</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>1,234.56</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>-1,234</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let options = TableImportParseOptions::default();

        let data = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        assert_eq!(data.rows, vec![vec![serde_json::json!("1,234.56")], vec![serde_json::json!("-1,234")]]);
        let mappings = vec![TableImportColumnMapping {
            source_column: "amount".to_string(),
            target_column: "amount".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("amount".to_string(), "numeric(18,2)".to_string())],
            "issue_6491",
            "",
            &DatabaseType::Postgres,
            500,
        )
        .unwrap();

        assert_eq!(batches[0].sql, "INSERT INTO \"issue_6491\" (\"amount\") VALUES\n('1234.56'),\n('-1234')");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn excel_text_cell_with_thousands_separator_imports_to_mysql_numeric() {
        // #11993: the same spreadsheet into a MySQL/TiDB numeric column used to be
        // inserted as the literal string "123,456".
        let path = std::env::temp_dir().join(format!("dbx-table-import-11993-{}.xlsx", uuid::Uuid::new_v4()));
        let sheet_xml = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:A3"/>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>amount</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>123,456</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>1,234.56</t></is></c></row>
  </sheetData>
</worksheet>"#;
        std::fs::write(&path, build_preview_test_xlsx(sheet_xml, None)).unwrap();
        let options = TableImportParseOptions::default();

        let data = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        assert_eq!(data.rows, vec![vec![serde_json::json!("123,456")], vec![serde_json::json!("1,234.56")]]);
        let mappings = vec![TableImportColumnMapping {
            source_column: "amount".to_string(),
            target_column: "amount".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("amount".to_string(), "decimal(18,2)".to_string())],
            "issue_11993",
            "",
            &DatabaseType::Mysql,
            500,
        )
        .unwrap();

        assert_eq!(batches[0].sql, "INSERT INTO `issue_11993` (`amount`) VALUES\n(123456),\n(1234.56)");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn csv_thousands_separator_uses_same_numeric_normalization() {
        let parsed = parse_csv_bytes(b"amount\n\"1,234.56\"\n\"12,345\"\n", 10).unwrap();
        let mappings = vec![TableImportColumnMapping {
            source_column: "amount".to_string(),
            target_column: "amount".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let batches = build_import_insert_batches(
            &parsed,
            &mappings,
            &[("amount".to_string(), "numeric(18,2)".to_string())],
            "issue_6491",
            "",
            &DatabaseType::Postgres,
            500,
        )
        .unwrap();

        assert_eq!(batches[0].sql, "INSERT INTO \"issue_6491\" (\"amount\") VALUES\n('1234.56'),\n('12345')");
        let text_batches = build_import_insert_batches(
            &parsed,
            &mappings,
            &[("amount".to_string(), "varchar(32)".to_string())],
            "issue_6491",
            "",
            &DatabaseType::Postgres,
            500,
        )
        .unwrap();
        assert_eq!(text_batches[0].sql, "INSERT INTO \"issue_6491\" (\"amount\") VALUES\n('1,234.56'),\n('12,345')");
    }

    #[test]
    fn csv_import_unwraps_the_force_text_wrapper_written_by_csv_export() {
        // Export wraps temporal cells as `="..."` so spreadsheets stop re-typing
        // them; re-importing that file has to produce the plain timestamp again.
        let parsed = parse_csv_bytes(b"insert_time,id\n\"=\"\"2026-06-24 02:00:07\"\"\",695350\n", 10).unwrap();

        assert_eq!(parsed.rows[0][0], serde_json::Value::String("2026-06-24 02:00:07".to_string()));
        assert_eq!(parsed.rows[0][1], serde_json::Value::String("695350".to_string()));

        let mappings = vec![
            TableImportColumnMapping {
                source_column: "insert_time".to_string(),
                target_column: "insert_time".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let batches = build_import_insert_batches(
            &parsed,
            &mappings,
            &[("insert_time".to_string(), "datetime".to_string()), ("id".to_string(), "bigint".to_string())],
            "issue_8803",
            "",
            &DatabaseType::Mysql,
            500,
        )
        .unwrap();

        assert_eq!(
            batches[0].sql,
            "INSERT INTO `issue_8803` (`insert_time`, `id`) VALUES\n('2026-06-24 02:00:07', 695350)"
        );
    }

    #[test]
    fn delimited_import_decodes_dbx_formula_guards_only_on_request() {
        let values = ["-9007199254740993", "-1.5", "=1+1", "+4912345", "-x", "'-1", "''", "'plain", "it's"];
        let row: Vec<_> = values.iter().map(|value| serde_json::json!(value)).collect();
        let encoded = crate::csv_export::format_csv(&values.map(String::from), std::slice::from_ref(&row));

        let original = parse_csv_bytes(encoded.as_bytes(), 10).unwrap();
        assert_eq!(original.columns[0], "'-9007199254740993");
        assert_eq!(original.rows[0][2], serde_json::json!("'=1+1"));
        assert_eq!(original.rows[0][5], serde_json::json!("'-1"));

        let options = TableImportParseOptions { decode_formula_guard: Some(true), ..Default::default() };
        let decoded =
            parse_delimited_bytes_with_options(encoded.as_bytes(), TableImportSourceFormat::Csv, &options, 10).unwrap();
        assert_eq!(decoded.columns, values.map(String::from));
        assert_eq!(decoded.rows, vec![row]);
    }

    #[test]
    fn csv_import_keeps_values_that_only_look_like_the_force_text_wrapper() {
        // Formula-looking data that dbx did not write must survive untouched,
        // otherwise importing a third-party CSV silently rewrites its cells.
        let parsed = parse_csv_bytes(
            b"expr\n\"=\"\"a\"\"&\"\"b\"\"\"\n=SUM(A1:A2)\n\"=\"\"unterminated\"\n\"just \"\"quoted\"\" text\"\n",
            10,
        )
        .unwrap();

        assert_eq!(parsed.rows[0][0], serde_json::Value::String("=\"a\"&\"b\"".to_string()));
        assert_eq!(parsed.rows[1][0], serde_json::Value::String("=SUM(A1:A2)".to_string()));
        assert_eq!(parsed.rows[2][0], serde_json::Value::String("=\"unterminated".to_string()));
        assert_eq!(parsed.rows[3][0], serde_json::Value::String("just \"quoted\" text".to_string()));
    }

    #[test]
    fn formats_only_excel_columns_mapped_to_text_targets() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-display-formats-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx(
                false,
                &[
                    ("A1", 7, 42.0),
                    ("B1", 8, 1234.5),
                    ("C1", 9, 1234.0),
                    ("D1", 10, 0.125),
                    ("E1", 11, 1234.5),
                    ("F1", 12, 1234.5),
                    ("G1", 6, 10.0),
                ],
            ),
        )
        .unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };
        let text_source_columns = (1..=6).map(|index| format!("column_{index}")).collect::<HashSet<_>>();

        let parsed =
            parse_xlsx_file_with_options_and_text_columns(&path.to_string_lossy(), &options, 10, &text_source_columns)
                .unwrap();

        assert_eq!(
            parsed.rows[0],
            vec![
                serde_json::json!("00042"),
                serde_json::json!("1,234.50"),
                serde_json::json!("1.23E+03"),
                serde_json::json!("12.5%"),
                serde_json::json!("€1.234,50"),
                serde_json::json!("1,234.50"),
                serde_json::json!(10),
            ]
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn recognizes_supported_textual_import_target_types() {
        for data_type in [
            "FixedString(32)",
            "Nullable(FixedString(32))",
            "LowCardinality(String)",
            "sysname",
            "LONG",
            "LONG VARCHAR",
        ] {
            assert!(is_textual_import_target_type(data_type), "{data_type}");
        }
        for data_type in ["LONG RAW", "BIGINT", "Nullable(Float64)"] {
            assert!(!is_textual_import_target_type(data_type), "{data_type}");
        }
    }

    #[test]
    fn mysql_varchar_import_uses_excel_numeric_display_text() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-number-format-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx(false, &[("A1", 0, 10_401_029_008.0), ("A2", 5, 10.0), ("A3", 6, 10.0)]),
        )
        .unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };
        let numeric_data = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let data = parse_xlsx_file_with_options_and_text_columns(
            &path.to_string_lossy(),
            &options,
            10,
            &HashSet::from(["column_1".to_string()]),
        )
        .unwrap();

        assert_eq!(
            data.rows,
            vec![
                vec![serde_json::json!("10401029008")],
                vec![serde_json::json!("10.0")],
                vec![serde_json::json!("10.00")],
            ]
        );
        assert!(numeric_data.rows.iter().all(|row| row[0].as_f64().is_some()));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn borrowed_excel_cells_preserve_owned_cell_conversion_semantics() {
        let shared_string = DataRef::SharedString("Ada");
        let number = DataRef::Float(42.5);
        let integer = DataRef::Float(42.0);
        let date = DataRef::DateTime(ExcelDateTime::new(45996.0, calamine::ExcelDateTimeType::DateTime, false));

        assert_eq!(xlsx_cell_ref_label_with_temporal_kind(&shared_string, None), "Ada");
        assert_eq!(xlsx_cell_ref_value_with_temporal_kind(&shared_string, None, true), serde_json::json!("Ada"));
        assert_eq!(xlsx_cell_ref_value_with_temporal_kind(&number, None, true), serde_json::json!(42.5));
        assert_eq!(xlsx_cell_ref_value_with_temporal_kind(&integer, None, true), serde_json::json!(42));
        assert_eq!(
            xlsx_cell_ref_value_with_temporal_kind(&date, Some(XlsxTemporalKind::Date), true),
            serde_json::json!("2025-12-05")
        );
    }

    #[test]
    fn excel_zero_fraction_numbers_infer_integer_columns() {
        let path =
            std::env::temp_dir().join(format!("dbx-table-import-integer-inference-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[XlsxWorksheetData {
            sheet_name: Some("Numbers".to_string()),
            columns: vec!["id".to_string(), "amount".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!(1.5)],
                vec![serde_json::json!(2), serde_json::json!(2.25)],
            ],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();

        let parsed =
            parse_xlsx_file_with_options(&path.to_string_lossy(), &TableImportParseOptions::default(), 10).unwrap();
        let mappings = parsed
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let plan = build_import_create_table_plan(&parsed, &mappings, "numbers", "app", &DatabaseType::Mysql).unwrap();

        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!(1.5)]);
        assert_eq!(plan.columns[0].data_type, "BIGINT");
        assert_eq!(plan.columns[1].data_type, "DOUBLE");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_excel_temporal_styles_before_type_inference() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-temporal-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            build_styled_test_xlsx(false, &[("A1", 1, 45996.0), ("B1", 2, 45996.0), ("C1", 3, 0.5), ("D1", 4, 1.5)]),
        )
        .unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(parsed.columns, vec!["column_1", "column_2", "column_3", "column_4"]);
        assert_eq!(
            parsed.rows,
            vec![vec![
                serde_json::json!("2025-12-05"),
                serde_json::json!("2025-12-05 00:00:00"),
                serde_json::json!("12:00:00"),
                serde_json::json!("36:00:00"),
            ]]
        );
        assert_eq!(infer_value_type(&parsed.rows[0][0]), Some(ImportInferredType::Date));
        assert_eq!(infer_value_type(&parsed.rows[0][1]), Some(ImportInferredType::Timestamp));
        assert_eq!(infer_value_type(&parsed.rows[0][2]), Some(ImportInferredType::Text));
        assert_eq!(infer_value_type(&parsed.rows[0][3]), Some(ImportInferredType::Text));
        assert_eq!(preview.rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_excel_temporal_styles_with_1904_date_system() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-temporal-1904-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(true, &[("A1", 1, 1.0)])).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(parsed.rows, vec![vec![serde_json::json!("1904-01-02")]]);
        assert_eq!(infer_value_type(&parsed.rows[0][0]), Some(ImportInferredType::Date));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_excel_temporal_styles_from_non_a1_used_range() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-temporal-offset-{}.xlsx", uuid::Uuid::new_v4()));
        std::fs::write(&path, build_styled_test_xlsx(false, &[("C3", 1, 45996.0), ("D3", 2, 45996.0)])).unwrap();
        let options = TableImportParseOptions { has_header: Some(false), ..TableImportParseOptions::default() };

        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(parsed.columns, vec!["column_1", "column_2"]);
        assert_eq!(parsed.rows, vec![vec![serde_json::json!("2025-12-05"), serde_json::json!("2025-12-05 00:00:00")]]);
        assert_eq!(infer_value_type(&parsed.rows[0][0]), Some(ImportInferredType::Date));
        assert_eq!(infer_value_type(&parsed.rows[0][1]), Some(ImportInferredType::Timestamp));
        assert_eq!(preview.rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn parses_excel_with_custom_title_and_data_rows() {
        let path = std::env::temp_dir().join(format!("dbx-table-import-rows-{}.xlsx", uuid::Uuid::new_v4()));
        let workbook = build_xlsx_workbook_multi(&[XlsxWorksheetData {
            sheet_name: Some("Rows".to_string()),
            columns: vec!["report".to_string(), "ignored".to_string()],
            column_types: vec![],
            column_comments: vec![],
            rows: vec![
                vec![serde_json::json!("id"), serde_json::json!("name")],
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
                vec![serde_json::json!("summary"), serde_json::json!(2)],
            ],
            numeric_column_right_align: false,
            auto_filter: None,
            header_comment_rows: false,
        }])
        .unwrap();
        std::fs::write(&path, workbook).unwrap();
        let options = TableImportParseOptions {
            title_row: Some(2),
            data_start_row: Some(3),
            last_data_row: Some(4),
            ..TableImportParseOptions::default()
        };
        let parsed = parse_xlsx_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();
        let (preview, _) = parse_xlsx_preview_file_with_options(&path.to_string_lossy(), &options, 10).unwrap();

        assert_eq!(parsed.columns, vec!["id", "name"]);
        assert_eq!(parsed.total_rows, 2);
        assert_eq!(parsed.rows[0], vec![serde_json::json!(1), serde_json::json!("Ada")]);
        assert_eq!(parsed.rows[1], vec![serde_json::json!(2), serde_json::json!("Grace")]);
        assert_eq!(preview.rows, parsed.rows);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn builds_create_table_plan_from_import_sample() {
        let data = ParsedImportFile {
            columns: vec![
                "id".to_string(),
                "code".to_string(),
                "amount".to_string(),
                "created_at".to_string(),
                "active".to_string(),
                "payload".to_string(),
            ],
            rows: vec![
                vec![
                    serde_json::json!("1"),
                    serde_json::json!("00123"),
                    serde_json::json!("12.5"),
                    serde_json::json!("2026-07-06 12:30:45"),
                    serde_json::json!("true"),
                    serde_json::json!({ "source": "csv" }),
                ],
                vec![
                    serde_json::json!("2"),
                    serde_json::json!("00456"),
                    serde_json::json!("13.75"),
                    serde_json::json!("2026-07-07 08:15:00"),
                    serde_json::json!("false"),
                    serde_json::json!({ "source": "json" }),
                ],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = data
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();

        let plan =
            build_import_create_table_plan(&data, &mappings, "orders", "public", &DatabaseType::Postgres).unwrap();

        assert_eq!(
            plan.sql,
            "CREATE TABLE \"public\".\"orders\" (\n  \"id\" BIGINT,\n  \"code\" TEXT,\n  \"amount\" DOUBLE PRECISION,\n  \"created_at\" TIMESTAMP,\n  \"active\" TEXT,\n  \"payload\" JSONB\n)"
        );
        assert_eq!(
            plan.columns,
            vec![
                ImportCreateTableColumn { name: "id".to_string(), data_type: "BIGINT".to_string() },
                ImportCreateTableColumn { name: "code".to_string(), data_type: "TEXT".to_string() },
                ImportCreateTableColumn { name: "amount".to_string(), data_type: "DOUBLE PRECISION".to_string() },
                ImportCreateTableColumn { name: "created_at".to_string(), data_type: "TIMESTAMP".to_string() },
                ImportCreateTableColumn { name: "active".to_string(), data_type: "TEXT".to_string() },
                ImportCreateTableColumn { name: "payload".to_string(), data_type: "JSONB".to_string() },
            ]
        );
    }

    #[test]
    fn create_table_plan_requires_target_table_name() {
        let data = ParsedImportFile {
            columns: vec!["id".to_string()],
            rows: vec![vec![serde_json::json!(1)]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![TableImportColumnMapping {
            source_column: "id".to_string(),
            target_column: "id".to_string(),
            target_data_type: None,
            generator: None,
        }];

        let error = build_import_create_table_plan(&data, &mappings, " ", "", &DatabaseType::Mysql).unwrap_err();

        assert_eq!(error, "Target table name is required");
    }

    #[test]
    fn create_table_plan_uses_database_specific_text_type() {
        let data = ParsedImportFile {
            columns: vec!["notes".to_string()],
            rows: vec![vec![serde_json::json!("long text")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![TableImportColumnMapping {
            source_column: "notes".to_string(),
            target_column: "notes".to_string(),
            target_data_type: None,
            generator: None,
        }];

        let plan = build_import_create_table_plan(&data, &mappings, "events", "dbo", &DatabaseType::SqlServer).unwrap();

        assert_eq!(plan.sql, "CREATE TABLE [dbo].[events] (\n  [notes] NVARCHAR(MAX)\n)");
    }

    #[test]
    fn hana_create_table_plan_uses_nclob_for_inferred_text() {
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "notes".to_string()],
            rows: vec![vec![serde_json::json!(1), serde_json::json!("long text")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = data
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();

        let plan = build_import_create_table_plan(&data, &mappings, "events", "RACE", &DatabaseType::SapHana).unwrap();

        assert_eq!(plan.sql, "CREATE TABLE \"RACE\".\"events\" (\n  \"id\" BIGINT,\n  \"notes\" NCLOB\n)");
    }

    #[test]
    fn db2_create_table_plan_uses_clob_for_inferred_text() {
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "notes".to_string()],
            rows: vec![vec![serde_json::json!(1), serde_json::json!("long text")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = data
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();

        let plan = build_import_create_table_plan(&data, &mappings, "events", "APP", &DatabaseType::Db2).unwrap();

        assert_eq!(plan.sql, "CREATE TABLE \"APP\".\"events\" (\n  \"id\" BIGINT,\n  \"notes\" CLOB\n)");
    }

    #[test]
    fn oscar_create_table_plan_uses_clob_and_native_oscar_types() {
        let data = ParsedImportFile {
            columns: vec![
                "id".to_string(),
                "active".to_string(),
                "amount".to_string(),
                "created_on".to_string(),
                "created_at".to_string(),
                "notes".to_string(),
            ],
            rows: vec![vec![
                serde_json::json!(1),
                serde_json::json!(true),
                serde_json::json!("12.5"),
                serde_json::json!("2026-07-07"),
                serde_json::json!("2026-07-07 08:15:00"),
                serde_json::json!("long text"),
            ]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = data
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();

        let plan = build_import_create_table_plan(&data, &mappings, "events", "SYSDBA", &DatabaseType::Oscar).unwrap();

        assert_eq!(
            plan.sql,
            "CREATE TABLE \"SYSDBA\".\"events\" (\n  \"id\" BIGINT,\n  \"active\" BOOLEAN,\n  \"amount\" DOUBLE,\n  \"created_on\" DATE,\n  \"created_at\" TIMESTAMP,\n  \"notes\" CLOB\n)"
        );
    }

    #[test]
    fn create_table_plan_uses_sqlserver_float_for_inferred_decimals() {
        let data = ParsedImportFile {
            columns: vec![
                "id".to_string(),
                "active".to_string(),
                "amount".to_string(),
                "created_at".to_string(),
                "notes".to_string(),
            ],
            rows: vec![vec![
                serde_json::json!(1001),
                serde_json::json!(true),
                serde_json::json!("12.5"),
                serde_json::json!("2026-07-07 08:15:00"),
                serde_json::json!("invoice"),
            ]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = data
            .columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();

        let plan =
            build_import_create_table_plan(&data, &mappings, "invoices", "dbo", &DatabaseType::SqlServer).unwrap();

        assert_eq!(
            plan.sql,
            "CREATE TABLE [dbo].[invoices] (\n  [id] BIGINT,\n  [active] BIT,\n  [amount] FLOAT,\n  [created_at] DATETIME2,\n  [notes] NVARCHAR(MAX)\n)"
        );
        assert_eq!(decimal_data_type(&DatabaseType::Mysql), "DOUBLE");
        assert_eq!(decimal_data_type(&DatabaseType::Postgres), "DOUBLE PRECISION");
        assert_eq!(decimal_data_type(&DatabaseType::Sqlite), "REAL");
        assert_eq!(decimal_data_type(&DatabaseType::Oracle), "BINARY_DOUBLE");
    }

    #[test]
    fn create_table_plan_uses_user_defined_column_type() {
        let data = ParsedImportFile {
            columns: vec!["code".to_string(), "amount".to_string()],
            rows: vec![vec![serde_json::json!("1001"), serde_json::json!("12.5")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "code".to_string(),
                target_column: "code".to_string(),
                target_data_type: Some("VARCHAR(32)".to_string()),
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "amount".to_string(),
                target_column: "amount".to_string(),
                target_data_type: Some("DECIMAL(10,2)".to_string()),
                generator: None,
            },
        ];

        let plan = build_import_create_table_plan(&data, &mappings, "invoice", "", &DatabaseType::Mysql).unwrap();

        assert_eq!(plan.sql, "CREATE TABLE `invoice` (\n  `code` VARCHAR(32),\n  `amount` DECIMAL(10,2)\n)");
        assert_eq!(
            plan.columns,
            vec![
                ImportCreateTableColumn { name: "code".to_string(), data_type: "VARCHAR(32)".to_string() },
                ImportCreateTableColumn { name: "amount".to_string(), data_type: "DECIMAL(10,2)".to_string() },
            ]
        );
    }

    #[test]
    fn create_table_plan_defaults_length_for_bare_varchar_on_mysql_family() {
        let data = ParsedImportFile {
            columns: vec!["name".to_string()],
            rows: vec![vec![serde_json::json!("Ada")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![TableImportColumnMapping {
            source_column: "name".to_string(),
            target_column: "name".to_string(),
            target_data_type: Some("VARCHAR".to_string()),
            generator: None,
        }];

        for db_type in [
            DatabaseType::Mysql,
            DatabaseType::Doris,
            DatabaseType::StarRocks,
            DatabaseType::Goldendb,
            DatabaseType::Sundb,
        ] {
            let plan = build_import_create_table_plan(&data, &mappings, "users", "", &db_type).unwrap();
            assert_eq!(plan.columns[0].data_type, "VARCHAR(255)", "{db_type:?} should default a length");
        }

        // PostgreSQL allows a bare, unparameterized VARCHAR (unlimited length),
        // so it must be left untouched.
        let plan =
            build_import_create_table_plan(&data, &mappings, "users", "public", &DatabaseType::Postgres).unwrap();
        assert_eq!(plan.columns[0].data_type, "VARCHAR");
    }

    #[test]
    fn jdbc_import_identifier_quote_recognises_mysql_family_connections() {
        let jdbc = |fields: serde_json::Value| -> ConnectionConfig {
            let mut config = serde_json::json!({
                "id": "jdbc-import",
                "name": "jdbc import",
                "db_type": "jdbc",
                "host": "",
                "port": 0,
                "username": "",
                "password": ""
            });
            config.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            serde_json::from_value(config).unwrap()
        };

        // #13575: a gateway wrapper driver whose URL does not name MySQL, identified only by the
        // product the driver reported on connect.
        let wrapped = jdbc(serde_json::json!({
            "connection_string": "jdbc:gateway://10.0.0.1:3306/app",
            "database_info": { "productName": "MySQL", "driverName": "MySQL Connector/J" }
        }));
        assert_eq!(jdbc_import_identifier_quote(&wrapped), Some("`"));
        assert_eq!(
            jdbc_import_identifier_quote(&jdbc(serde_json::json!({ "connection_string": "jdbc:mariadb://db/app" }))),
            Some("`")
        );
        assert_eq!(
            jdbc_import_identifier_quote(&jdbc(serde_json::json!({ "connection_string": "jdbc:postgresql://db/app" }))),
            None
        );
        assert_eq!(
            jdbc_import_identifier_quote(&jdbc(serde_json::json!({
                "connection_string": "jdbc:phoenix:zk1",
                "jdbc_driver_paths": ["/drivers/phoenix-mysql-shim.jar"]
            }))),
            None
        );
        let mut native_mysql = wrapped.clone();
        native_mysql.db_type = DatabaseType::Mysql;
        assert_eq!(jdbc_import_identifier_quote(&native_mysql), None);
    }

    #[test]
    fn jdbc_import_write_sql_uses_the_mysql_identifier_quote() {
        // #13575: a generic JDBC connection to MySQL wrote ANSI double-quoted identifiers,
        // which MySQL rejects without `ANSI_QUOTES`.
        let columns = vec!["id".to_string(), "col_name".to_string()];
        let mappings = columns
            .iter()
            .map(|column| TableImportColumnMapping {
                source_column: column.clone(),
                target_column: column.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let target_column_types =
            vec![("id".to_string(), "INT".to_string()), ("col_name".to_string(), "VARCHAR(100)".to_string())];
        let rows = vec![vec![serde_json::json!("1"), serde_json::json!("Ada")]];
        let insert_sql = |identifier_quote: Option<&str>| {
            build_import_execution_batches(
                &rows,
                None,
                &columns,
                &mappings,
                &target_column_types,
                "table_b",
                "",
                &DatabaseType::Jdbc,
                false,
                identifier_quote,
                TableImportConflictPolicy::Error,
                &[],
                None,
                None,
                0,
            )
            .unwrap()
            .into_iter()
            .map(|batch| batch.sql)
            .collect::<Vec<_>>()
        };

        assert_eq!(insert_sql(Some("`")), vec!["INSERT INTO `table_b` (`id`, `col_name`) VALUES\n('1', 'Ada')"]);
        let data = ParsedImportFile {
            columns: columns.clone(),
            rows: rows.clone(),
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let typed_mappings = mappings
            .iter()
            .map(|mapping| TableImportColumnMapping {
                target_data_type: Some("VARCHAR(100)".to_string()),
                ..mapping.clone()
            })
            .collect::<Vec<_>>();
        let plan = build_import_create_table_plan_with_identifier_quote(
            &data,
            &typed_mappings,
            "table_b",
            "",
            &DatabaseType::Jdbc,
            Some("`"),
        )
        .unwrap();
        assert_eq!(plan.sql, "CREATE TABLE `table_b` (\n  `id` VARCHAR(100),\n  `col_name` VARCHAR(100)\n)");

        // Other generic JDBC targets keep the previous SQL.
        assert_eq!(insert_sql(None), vec!["INSERT INTO \"table_b\" (\"id\", \"col_name\") VALUES\n('1', 'Ada')"]);
    }

    #[test]
    fn create_table_plan_rejects_unsafe_user_defined_column_type() {
        let data = ParsedImportFile {
            columns: vec!["name".to_string()],
            rows: vec![vec![serde_json::json!("Ada")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![TableImportColumnMapping {
            source_column: "name".to_string(),
            target_column: "name".to_string(),
            target_data_type: Some("TEXT, injected INT".to_string()),
            generator: None,
        }];

        let error = build_import_create_table_plan(&data, &mappings, "users", "", &DatabaseType::Mysql).unwrap_err();

        assert!(error.contains("Unsupported target data type syntax"));
    }

    #[test]
    fn builds_import_insert_batches_from_mapped_columns() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "user_id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "display_name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "name".to_string(), "ignored".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada"), serde_json::json!("x")],
                vec![serde_json::json!(2), serde_json::json!("O'Hara"), serde_json::json!("y")],
                vec![serde_json::json!(3), serde_json::Value::Null, serde_json::json!("z")],
            ],
            total_rows: 3,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches =
            build_import_insert_batches(&data, &mappings, &[], "users", "public", &DatabaseType::Postgres, 2).unwrap();

        assert_eq!(batches, vec![
            ImportSqlBatch {
                sql: "INSERT INTO \"public\".\"users\" (\"user_id\", \"display_name\") VALUES\n(1, 'Ada'),\n(2, 'O''Hara')".to_string(),
                row_count: 2,
            },
            ImportSqlBatch {
                sql: "INSERT INTO \"public\".\"users\" (\"user_id\", \"display_name\") VALUES\n(3, NULL)".to_string(),
                row_count: 1,
            },
        ]);
    }

    #[test]
    fn hana_import_uses_schema_qualified_single_row_insert() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "ID".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "NAME".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "name".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("ID".to_string(), "BIGINT".to_string()), ("NAME".to_string(), "NCLOB".to_string())],
            "USERS",
            "RACE",
            &DatabaseType::SapHana,
            500,
        )
        .unwrap();

        assert_eq!(
            batches,
            vec![
                ImportSqlBatch {
                    sql: "INSERT INTO \"RACE\".\"USERS\" (\"ID\", \"NAME\") VALUES\n(1, 'Ada')".to_string(),
                    row_count: 1,
                },
                ImportSqlBatch {
                    sql: "INSERT INTO \"RACE\".\"USERS\" (\"ID\", \"NAME\") VALUES\n(2, 'Grace')".to_string(),
                    row_count: 1,
                },
            ]
        );
    }

    #[test]
    fn hana_prepared_import_uses_unqualified_table_without_schema() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2],
            vec!["ID".to_string(), "NAME".to_string(), "AMOUNT".to_string()],
            vec![Some("INTEGER".to_string()), Some("NVARCHAR(100)".to_string()), Some("DECIMAL(12,2)".to_string())],
        );
        let statements = hana_parameterized_import_statements(
            &[
                vec![serde_json::json!(1), serde_json::json!("Ada"), serde_json::json!("12.50")],
                vec![serde_json::json!(2), serde_json::json!("Grace"), serde_json::json!("13.75")],
            ],
            &plan,
            "USERS",
            "",
            None,
        )
        .unwrap();
        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0].sql, "INSERT INTO \"USERS\" (\"ID\", \"NAME\", \"AMOUNT\") VALUES (?, ?, ?)");
        assert_eq!(statements[0].parameters[0], serde_json::json!(1));
        assert_eq!(statements[0].parameters[1], serde_json::json!("Ada"));
    }

    #[test]
    fn hana_prepared_import_binds_temporal_and_long_text_columns() {
        let types = ["DATE", "TIMESTAMP(7)", "NCLOB", "text", "CLOB", "TIME", "SECONDDATE"];
        let plan = CompiledImportPlan::from_source_indexes(
            vec![1, 0, 2, 2, 2, 3, 4],
            (0..types.len()).map(|i| format!("C{i}")).collect(),
            types.iter().map(|t| Some(t.to_string())).collect(),
        );
        let long_text = "中文,\n\"单引号'".repeat(2000);
        let rows = vec![
            vec![
                serde_json::json!("2026-12-22T12:34:56.1234567"),
                serde_json::json!("22/12/2026"),
                serde_json::json!(long_text),
                serde_json::json!("12:34:56"),
                serde_json::json!("2026-12-22 12:34:56"),
            ],
            vec![serde_json::json!(""), serde_json::Value::Null, serde_json::json!("")],
        ];
        let batch = hana_parameterized_import_statements(&rows, &plan, "T", "APP", Some("DD/MM/YYYY")).unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0].sql, batch[1].sql);
        assert!(batch[0].sql.ends_with("VALUES (TO_DATE(?), TO_TIMESTAMP(?), ?, ?, ?, TO_TIME(?), TO_SECONDDATE(?))"));
        assert_eq!(batch[0].parameters[0], "2026-12-22");
        assert_eq!(batch[0].parameters[1], "2026-12-22 12:34:56.123456700");
        for value in &batch[0].parameters[2..5] {
            assert_eq!(value, &long_text);
        }
        assert_eq!(batch[0].parameters[5], "12:34:56");
        assert_eq!(batch[0].parameters[6], "2026-12-22 12:34:56");
        assert_eq!(serde_json::json!(batch[1].parameters), serde_json::json!([null, null, "", "", "", null, null]));
    }

    #[test]
    fn hana_prepared_import_falls_back_for_unsupported_values_and_types() {
        let mut plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["PAYLOAD".to_string()],
            vec![Some("NCLOB".to_string())],
        );
        let rows = vec![vec![serde_json::json!("ok")], vec![serde_json::json!({"nested": true})]];
        assert!(hana_parameterized_import_statements(&rows, &plan, "T", "APP", None).is_none());
        for data_type in [Some("BLOB".to_string()), None] {
            plan.column_types[0] = data_type;
            assert!(hana_parameterized_import_statements(&[vec![serde_json::Value::Null]], &plan, "T", "APP", None)
                .is_none());
        }
        plan.column_types[0] = Some("TIMESTAMP".to_string());
        plan.column_sources[0] = ImportColumnSource::Generator(TableImportGenerator::CurrentTimestamp);
        assert!(hana_parameterized_import_statements(&rows[..1], &plan, "T", "APP", None).is_none());
    }

    #[test]
    fn db2_import_uses_schema_qualified_multi_row_insert() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "ID".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "NAME".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "name".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("ID".to_string(), "BIGINT".to_string()), ("NAME".to_string(), "VARCHAR(128)".to_string())],
            "USERS",
            "APP",
            &DatabaseType::Db2,
            500,
        )
        .unwrap();

        assert_eq!(
            batches,
            vec![ImportSqlBatch {
                sql: "INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES\n(1, 'Ada'),\n(2, 'Grace')".to_string(),
                row_count: 2,
            }]
        );
    }

    #[test]
    fn oscar_import_uses_schema_qualified_single_row_inserts_with_literal_backslashes() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "ID".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "active".to_string(),
                target_column: "ACTIVE".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "path".to_string(),
                target_column: "PATH".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "active".to_string(), "path".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!(true), serde_json::json!(r"C:\tmp\o'clock")],
                vec![serde_json::json!(2), serde_json::json!(false), serde_json::json!("Grace")],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[
                ("ID".to_string(), "BIGINT".to_string()),
                ("ACTIVE".to_string(), "BOOLEAN".to_string()),
                ("PATH".to_string(), "CLOB".to_string()),
            ],
            "USERS",
            "SYSDBA",
            &DatabaseType::Oscar,
            500,
        )
        .unwrap();

        assert_eq!(
            batches,
            vec![
                ImportSqlBatch {
                    sql: "INSERT INTO \"SYSDBA\".\"USERS\" (\"ID\", \"ACTIVE\", \"PATH\") VALUES\n(1, TRUE, 'C:\\tmp\\o''clock')"
                        .to_string(),
                    row_count: 1,
                },
                ImportSqlBatch {
                    sql: "INSERT INTO \"SYSDBA\".\"USERS\" (\"ID\", \"ACTIVE\", \"PATH\") VALUES\n(2, FALSE, 'Grace')"
                        .to_string(),
                    row_count: 1,
                },
            ]
        );
    }

    #[test]
    fn transwarp_import_batches_preserve_values_across_multiple_statements() {
        let mappings = vec!["id", "label", "payload"]
            .into_iter()
            .map(|name| TableImportColumnMapping {
                source_column: name.to_string(),
                target_column: name.to_string(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let data = ParsedImportFile {
            columns: vec!["id".into(), "label".into(), "payload".into()],
            rows: (0..205)
                .map(|index| {
                    vec![
                        serde_json::json!(index),
                        if index == 101 { serde_json::Value::Null } else { serde_json::json!("dbx\u{4e2d}\u{6587}'s") },
                        serde_json::json!(r#"{"key":[1,2]}"#),
                    ]
                })
                .collect(),
            total_rows: 205,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let batches =
            build_import_insert_batches(&data, &mappings, &[], "events", "analytics", &DatabaseType::Transwarp, 500)
                .unwrap();
        assert_eq!(batches.iter().map(|batch| batch.row_count).collect::<Vec<_>>(), vec![100, 100, 5]);
        assert!(batches.iter().all(|batch| batch
            .sql
            .starts_with("INSERT INTO `analytics`.`events` (`id`, `label`, `payload`)\nSELECT ")));
        assert!(batches[0].sql.contains("dbx\u{4e2d}\u{6587}''s"));
        assert!(batches[1].sql.contains("SELECT 101, NULL"));
        assert!(batches[2].sql.contains("SELECT 204,"));
    }

    #[test]
    fn starrocks_csv_json_array_import_uses_typed_json_expression() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["organization_path".to_string()],
            vec![Some("array<json>".to_string())],
        );
        let rows = vec![vec![serde_json::json!(r#"[{"lvl1_org_code":"50001963","nested":{"enabled":true}}]"#)]];

        assert_eq!(
            import_value_rows_sql(&rows, &plan, &DatabaseType::StarRocks, false, None, 0),
            vec![r#"(CAST(PARSE_JSON('[{"lvl1_org_code":"50001963","nested":{"enabled":true}}]') AS ARRAY<JSON>))"#]
        );
    }

    #[test]
    fn opengauss_b_import_uses_target_quote_for_insert_and_upsert() {
        assert_eq!(
            import_truncate_sql("order.items", "My Schema", &DatabaseType::OpenGauss, Some("`")),
            "TRUNCATE TABLE `My Schema`.`order.items`"
        );
        assert_eq!(
            import_truncate_sql("order.items", "My Schema", &DatabaseType::Jdbc, Some("`")),
            truncate_sql("order.items", "My Schema", &DatabaseType::Jdbc)
        );
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1],
            vec!["Key".into(), "a`b".into()],
            vec![Some("integer".into()), Some("text".into())],
        );
        let rows = vec![vec![serde_json::json!(1), serde_json::json!(r#""public""#)]];
        let build = |policy| {
            build_import_insert_batches_with_plan_and_identifier_quote(
                &rows,
                &plan,
                "order.items",
                "My Schema",
                &DatabaseType::OpenGauss,
                false,
                Some("`"),
                policy,
                &["Key".into()],
                None,
                None,
                0,
            )
            .unwrap()
            .remove(0)
            .sql
        };
        let insert = "INSERT INTO `My Schema`.`order.items` (`Key`, `a``b`) VALUES\n(1, '\"public\"')";
        assert_eq!(build(TableImportConflictPolicy::Error), insert);
        assert_eq!(
            build(TableImportConflictPolicy::UpdateExisting),
            format!("{insert}\nON DUPLICATE KEY UPDATE `a``b` = VALUES(`a``b`)")
        );
        assert_eq!(build(TableImportConflictPolicy::Skip), format!("{insert}\nON DUPLICATE KEY UPDATE `Key` = `Key`"));
        // Even if called directly with DatabaseType::Postgres + backtick quote (openGauss B profile),
        // conflict clauses must route to ON DUPLICATE KEY UPDATE rather than ON CONFLICT.
        for (policy, expected_suffix) in [
            (TableImportConflictPolicy::UpdateExisting, "ON DUPLICATE KEY UPDATE `a``b` = VALUES(`a``b`)"),
            (TableImportConflictPolicy::Skip, "ON DUPLICATE KEY UPDATE `Key` = `Key`"),
        ] {
            let sql = build_import_insert_batches_with_plan_and_identifier_quote(
                &rows,
                &plan,
                "order.items",
                "My Schema",
                &DatabaseType::Postgres,
                false,
                Some("`"),
                policy,
                &["Key".into()],
                None,
                None,
                0,
            )
            .unwrap()
            .remove(0)
            .sql;
            assert_eq!(sql, format!("{insert}\n{expected_suffix}"));
            assert!(!sql.contains("ON CONFLICT"), "{sql}");
        }
    }

    #[tokio::test]
    async fn postgres_opengauss_profile_b_mode_truncate_two_batch_import_avoids_copy_and_uses_backticks() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            let trimmed = sql.trim();
            if trimmed.contains("datcompatibility") {
                Ok(vec![vec!["B".into()]])
            } else if trimmed.starts_with("COPY ") {
                Err(("42601", "COPY fast path must not run on openGauss B profile"))
            } else if trimmed.contains("information_schema.columns") || trimmed.contains("pg_catalog.pg_attribute") {
                Ok(vec![])
            } else {
                Ok(vec![vec!["1".into()]])
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-import-og-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let csv_path = dir.join("orders.csv");
        std::fs::write(&csv_path, "Id,Name\n1,Alice\n2,Bob\n").unwrap();

        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "pg-og-import",
            "name": "PG openGauss profile",
            "db_type": "postgres",
            "driver_profile": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "a_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            std::time::Duration::from_secs(5),
        )
        .await
        .unwrap();
        let pool_key = "pg-og-import:b_db";
        state.configs.write().await.insert(config.id.clone(), config);
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key.into(), PoolKind::Postgres(pool));
            })
            .await;

        let preview = preview_table_import_create_sql(
            &state,
            serde_json::from_value(serde_json::json!({
                "connectionId": "pg-og-import",
                "database": "b_db",
                "schema": "public",
                "table": "Order.Items",
                "sourceColumns": ["Id"],
                "mappings": [{ "sourceColumn": "Id", "targetColumn": "Id", "targetDataType": "integer" }]
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        assert!(preview.starts_with("CREATE TABLE `public`.`Order.Items` ("), "{preview}");
        assert!(preview.contains("`Id`"), "{preview}");

        let request: TableImportRequest = serde_json::from_value(serde_json::json!({
            "importId": "import-og-two-batch",
            "connectionId": "pg-og-import",
            "database": "b_db",
            "schema": "public",
            "table": "Order.Items",
            "filePath": csv_path.to_string_lossy(),
            "sourceFormat": "csv",
            "delimiter": ",",
            "hasHeader": true,
            "encoding": "UTF-8",
            "mode": "truncate",
            "batchSize": 1,
            "mappings": [
                { "sourceColumn": "Id", "targetColumn": "Id", "targetType": "integer" },
                { "sourceColumn": "Name", "targetColumn": "Name", "targetType": "text" }
            ]
        }))
        .unwrap();

        let summary = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Postgres,
            pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(summary.rows_imported, 2);

        drop(state);
        let queries = server.await.unwrap();
        assert!(!queries.iter().any(|sql| sql.trim_start().starts_with("COPY ")), "{queries:?}");
        assert!(queries.iter().any(|sql| sql.contains("TRUNCATE TABLE `public`.`Order.Items`")), "{queries:?}");
        let inserts: Vec<&String> =
            queries.iter().filter(|sql| sql.contains("INSERT INTO `public`.`Order.Items` (`Id`, `Name`)")).collect();
        assert_eq!(inserts.len(), 2, "expected two backtick-quoted INSERT batches: {queries:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn postgres_opengauss_profile_b_mode_truncate_rolls_back_on_first_batch_failure() {
        let (port, server) = crate::transfer::tests::spawn_mock_pg_wire_server(|sql| {
            let trimmed = sql.trim();
            if trimmed.contains("datcompatibility") {
                Ok(vec![vec!["B".into()]])
            } else if trimmed.starts_with("COPY ") {
                Err(("42601", "COPY fast path must not run on openGauss B profile"))
            } else if trimmed.contains("INSERT INTO `public`.`Order.Items`") {
                Err(("22P02", "invalid input syntax for type integer"))
            } else {
                Ok(vec![])
            }
        })
        .await;

        let dir = std::env::temp_dir().join(format!("dbx-import-og-rollback-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let csv_path = dir.join("bad_first_row.csv");
        std::fs::write(&csv_path, "Id,Name\nnot-a-number,Alice\n2,Bob\n").unwrap();

        let storage = crate::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "pg-og-rollback",
            "name": "PG openGauss rollback",
            "db_type": "postgres",
            "driver_profile": "opengauss",
            "host": "127.0.0.1",
            "port": port,
            "username": "postgres",
            "password": "",
            "database": "b_db"
        }))
        .unwrap();
        let pool = crate::db::postgres::connect(
            &format!("postgres://postgres@127.0.0.1:{port}/b_db?sslmode=disable"),
            std::time::Duration::from_secs(5),
        )
        .await
        .unwrap();
        let pool_key = "pg-og-rollback:b_db";
        state.configs.write().await.insert(config.id.clone(), config);
        state
            .update_connection_pools(|pools| {
                pools.insert(pool_key.into(), PoolKind::Postgres(pool));
            })
            .await;

        let request: TableImportRequest = serde_json::from_value(serde_json::json!({
            "importId": "import-og-rollback",
            "connectionId": "pg-og-rollback",
            "database": "b_db",
            "schema": "public",
            "table": "Order.Items",
            "filePath": csv_path.to_string_lossy(),
            "sourceFormat": "csv",
            "delimiter": ",",
            "hasHeader": true,
            "encoding": "UTF-8",
            "mode": "truncate",
            "batchSize": 1,
            "mappings": [
                { "sourceColumn": "Id", "targetColumn": "Id", "targetType": "text" },
                { "sourceColumn": "Name", "targetColumn": "Name", "targetType": "text" }
            ]
        }))
        .unwrap();

        let err = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Postgres,
            pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .expect_err("first batch failure should abort truncate import");
        assert!(err.contains("failed after 0 imported rows"), "{err}");

        drop(state);
        let queries = server.await.unwrap();
        let begin_pos = queries.iter().position(|sql| {
            let trimmed = sql.trim();
            trimmed.eq_ignore_ascii_case("BEGIN") || trimmed.eq_ignore_ascii_case("START TRANSACTION")
        });
        let truncate_pos = queries.iter().position(|sql| sql.contains("TRUNCATE TABLE `public`.`Order.Items`"));
        let insert_pos = queries.iter().position(|sql| sql.contains("INSERT INTO `public`.`Order.Items`"));
        let rollback_pos = queries.iter().position(|sql| sql.trim().eq_ignore_ascii_case("ROLLBACK"));
        assert!(
            matches!((begin_pos, truncate_pos, insert_pos, rollback_pos), (Some(b), Some(t), Some(i), Some(r)) if b < t && t < i && i < r),
            "expected BEGIN -> TRUNCATE -> failing INSERT -> ROLLBACK transactional truncation: {queries:?}"
        );
        assert!(
            !queries.iter().any(|sql| sql.trim().eq_ignore_ascii_case("COMMIT")),
            "failed first batch must never commit truncation: {queries:?}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn opengauss_and_profiled_postgres_import_encodes_bytea_hex_with_decode() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1],
            vec!["Id".into(), "Payload".into()],
            vec![Some("integer".into()), Some("bytea".into())],
        );
        let rows = vec![vec![serde_json::json!(1), serde_json::json!("0x0102")]];
        for (db_type, quote, expected_table, expected_cols) in [
            (DatabaseType::Postgres, Some("`"), "`public`.`BinTable`", "`Id`, `Payload`"),
            (DatabaseType::Postgres, Some("\""), "\"public\".\"BinTable\"", "\"Id\", \"Payload\""),
            (DatabaseType::OpenGauss, Some("`"), "`public`.`BinTable`", "`Id`, `Payload`"),
        ] {
            let batches = build_import_insert_batches_with_plan_and_identifier_quote(
                &rows,
                &plan,
                "BinTable",
                "public",
                &db_type,
                false,
                quote,
                TableImportConflictPolicy::Error,
                &[],
                None,
                None,
                0,
            )
            .unwrap();
            assert_eq!(
                batches[0].sql,
                format!("INSERT INTO {expected_table} ({expected_cols}) VALUES\n(1, decode('0102', 'hex'))")
            );
        }
    }

    #[test]
    fn import_conflict_policy_keeps_default_and_skip_sql_unchanged() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1],
            vec!["id".to_string(), "name".to_string()],
            vec![Some("integer".to_string()), Some("text".to_string())],
        );
        let rows = vec![vec![serde_json::json!(1), serde_json::json!("Ada")]];

        let default_batches = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();
        assert_eq!(default_batches[0].sql, "INSERT INTO \"public\".\"users\" (\"id\", \"name\") VALUES\n(1, 'Ada')");

        let skip_batches = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Skip,
            &[],
            None,
            None,
            0,
        )
        .unwrap();
        assert_eq!(
            skip_batches[0].sql,
            "INSERT INTO \"public\".\"users\" (\"id\", \"name\") VALUES\n(1, 'Ada')\nON CONFLICT DO NOTHING"
        );
    }

    #[test]
    fn update_existing_sql_uses_composite_primary_key_and_only_updates_non_keys() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2, 3],
            vec!["tenant_id".to_string(), "id".to_string(), "name".to_string(), "status".to_string()],
            vec![None, None, None, None],
        );
        let rows = vec![vec![
            serde_json::json!(7),
            serde_json::json!(42),
            serde_json::json!("Ada"),
            serde_json::json!("active"),
        ]];

        let postgres = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::UpdateExisting,
            &["tenant_id".to_string(), "id".to_string()],
            None,
            None,
            0,
        )
        .unwrap();
        assert!(postgres[0].sql.contains("ON CONFLICT (\"tenant_id\", \"id\") DO UPDATE SET"));
        assert!(postgres[0].sql.contains("\"name\" = EXCLUDED.\"name\""));
        assert!(postgres[0].sql.contains("\"status\" = EXCLUDED.\"status\""));
        assert!(!postgres[0].sql.contains("\"id\" = EXCLUDED.\"id\""));
        assert_eq!(postgres[0].row_count, 1);

        let mysql = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "",
            &DatabaseType::Mysql,
            false,
            TableImportConflictPolicy::UpdateExisting,
            &["tenant_id".to_string(), "id".to_string()],
            None,
            None,
            0,
        )
        .unwrap();
        assert!(mysql[0].sql.contains("ON DUPLICATE KEY UPDATE `name` = VALUES(`name`), `status` = VALUES(`status`)"));
        assert!(!mysql[0].sql.contains("`id` = VALUES(`id`)"));
    }

    #[test]
    fn iris_import_uses_single_row_values_statements() {
        let mappings = vec![TableImportColumnMapping {
            source_column: "id".to_string(),
            target_column: "id".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let data = ParsedImportFile {
            columns: vec!["id".to_string()],
            rows: vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches =
            build_import_insert_batches(&data, &mappings, &[], "items", "SQLUSER", &DatabaseType::Iris, 100).unwrap();

        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].sql, "INSERT INTO \"SQLUSER\".\"items\" (\"id\") VALUES\n(1)");
        assert_eq!(batches[0].row_count, 1);
        assert_eq!(batches[1].sql, "INSERT INTO \"SQLUSER\".\"items\" (\"id\") VALUES\n(2)");
        assert_eq!(batches[1].row_count, 1);
    }

    #[test]
    fn oceanbase_oracle_import_batches_rows_through_insert_all() {
        let mappings = vec![TableImportColumnMapping {
            source_column: "id".to_string(),
            target_column: "id".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let data = ParsedImportFile {
            columns: vec!["id".to_string()],
            rows: vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)], vec![serde_json::json!(3)]],
            total_rows: 3,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches =
            build_import_insert_batches(&data, &mappings, &[], "items", "SQLUSER", &DatabaseType::OceanbaseOracle, 100)
                .unwrap();

        assert_eq!(batches.len(), 1);
        assert_eq!(
            batches[0].sql,
            "INSERT ALL\nINTO \"SQLUSER\".\"items\" (\"id\") VALUES (1)\nINTO \"SQLUSER\".\"items\" (\"id\") VALUES (2)\nINTO \"SQLUSER\".\"items\" (\"id\") VALUES (3)\nSELECT 1 FROM dual"
        );
        assert_eq!(batches[0].row_count, 3);
    }

    #[test]
    fn oceanbase_oracle_import_keeps_single_row_values_statement() {
        let mappings = vec![TableImportColumnMapping {
            source_column: "id".to_string(),
            target_column: "id".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let data = ParsedImportFile {
            columns: vec!["id".to_string()],
            rows: vec![vec![serde_json::json!(1)]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches =
            build_import_insert_batches(&data, &mappings, &[], "items", "SQLUSER", &DatabaseType::OceanbaseOracle, 100)
                .unwrap();

        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].sql, "INSERT INTO \"SQLUSER\".\"items\" (\"id\") VALUES\n(1)");
        assert_eq!(batches[0].row_count, 1);
    }

    #[test]
    fn import_defaults_follow_target_database_and_native_mysql_profile() {
        for profile in [None, Some(""), Some("mysql"), Some(" MariaDB "), Some("oceanbase")] {
            assert_eq!(default_import_batch_size(&DatabaseType::Mysql, profile), 10_000);
        }
        for profile in ["tidb", "doris", "starrocks", "custom_mysql"] {
            assert_eq!(default_import_batch_size(&DatabaseType::Mysql, Some(profile)), 500);
        }
        assert_eq!(default_import_batch_size(&DatabaseType::Postgres, None), 5_000);
        assert_eq!(default_import_batch_size(&DatabaseType::SapHana, None), 10_000);
        assert_eq!(default_import_batch_size(&DatabaseType::Sqlite, None), 500);
        assert_eq!(default_import_batch_size(&DatabaseType::OceanbaseOracle, Some("oceanbase")), 500);
        assert_eq!(default_import_batch_size(&DatabaseType::Jdbc, Some("mysql")), 500);
        assert_eq!(effective_import_batch_size(&DatabaseType::Mysql, 500), 500);
    }

    #[test]
    fn import_batch_row_limits_match_database_dialects() {
        assert_eq!(effective_import_batch_size(&DatabaseType::Oracle, 1000), 500);
        // OceanBase's Oracle mode shares the INSERT ALL template with Oracle, so the
        // importer may batch rows instead of issuing one INSERT per row.
        assert_eq!(effective_import_batch_size(&DatabaseType::OceanbaseOracle, 1000), 500);
        assert_eq!(effective_import_batch_size(&DatabaseType::OceanbaseOracle, 1), 1);
        assert_eq!(effective_import_batch_size(&DatabaseType::Iris, 1000), 1);
        assert_eq!(effective_import_batch_size(&DatabaseType::SapHana, 1000), 1000);
        assert_eq!(effective_import_batch_size(&DatabaseType::SapHana, 10_000), 10_000);
        assert_eq!(effective_import_batch_size(&DatabaseType::Oscar, 1000), 1);
        assert_eq!(effective_import_batch_size(&DatabaseType::CloudflareD1, 1000), 100);
        assert_eq!(effective_import_batch_size(&DatabaseType::SqlServer, 1001), 1000);
        assert_eq!(effective_import_batch_size(&DatabaseType::Postgres, 1000), 1000);
        assert_eq!(effective_import_batch_size(&DatabaseType::Mysql, 1000), 1000);
    }

    #[test]
    fn duplicate_mapping_is_rejected_before_sql_generation() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "target".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "target".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];

        let error = mapping_indexes_for_columns(&columns, &mappings).unwrap_err();

        assert!(error.contains("mapped more than once"));
    }

    #[test]
    fn builds_single_streaming_import_batch_from_rows() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let rows = vec![vec![serde_json::json!(1), serde_json::json!("Ada")]];

        let batch = build_import_insert_batch_from_rows(
            &rows,
            &columns,
            &mappings,
            &[],
            "users",
            "public",
            &DatabaseType::Postgres,
        )
        .unwrap()
        .unwrap();

        assert_eq!(batch.sql, "INSERT INTO \"public\".\"users\" (\"id\", \"name\") VALUES\n(1, 'Ada')");
        assert_eq!(batch.row_count, 1);
    }

    #[test]
    fn postgres_copy_text_batch_preserves_nulls_and_control_characters() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1],
            vec!["id".to_string(), "payload".to_string()],
            vec![Some("integer".to_string()), Some("text".to_string())],
        );
        let (sql, data) = build_postgres_copy_text_batch(
            &[
                vec![serde_json::json!(1), serde_json::json!("a\\b\tline\nnext\u{000B}")],
                vec![serde_json::Value::Null, serde_json::json!("\\N")],
            ],
            &plan,
            "items",
            "public",
            None,
        )
        .unwrap();

        assert_eq!(sql, "COPY \"public\".\"items\" (\"id\", \"payload\") FROM STDIN WITH (FORMAT text)");
        assert_eq!(String::from_utf8(data).unwrap(), "1\ta\\\\b\\tline\\nnext\\v\n\\N\t\\\\N\n");
    }

    #[test]
    fn postgres_copy_accumulator_keeps_rows_across_producer_chunks() {
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 10, 100);

        accumulator.append_row(b"aa\n");
        assert!(!accumulator.should_flush_before(4));
        accumulator.append_row(b"bbb\n");

        assert_eq!(accumulator.row_count(), 2);
        assert_eq!(accumulator.data(), b"aa\nbbb\n");
    }

    #[test]
    fn postgres_copy_accumulator_flushes_before_exceeding_byte_target() {
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 8, 100);
        accumulator.append_row(b"first\n");

        assert!(accumulator.should_flush_before(4));
        let batch = accumulator.take_batch().unwrap();
        assert_eq!(batch.row_count, 1);
        assert_eq!(batch.data, b"first\n");
        assert!(accumulator.is_empty());
    }

    #[test]
    fn postgres_copy_accumulator_flushes_single_row_over_target_and_at_eof() {
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 4, 100);

        assert!(!accumulator.should_flush_before(9));
        accumulator.append_row(b"oversize\n");
        assert!(accumulator.should_flush_after_append());

        let batch = accumulator.take_batch().unwrap();
        assert_eq!(batch.row_count, 1);
        assert_eq!(batch.data, b"oversize\n");
        assert_eq!(batch.sql, "COPY items");
    }

    #[test]
    fn postgres_copy_accumulator_reuses_successful_batch_buffer() {
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 8, 100);
        accumulator.append_row(b"12345678");
        let batch = accumulator.take_batch().unwrap();
        let batch_capacity = batch.data.capacity();

        accumulator.recycle_batch_buffer(batch.data);

        assert!(accumulator.is_empty());
        assert_eq!(accumulator.data.capacity(), batch_capacity);
    }

    #[test]
    fn postgres_copy_accumulator_discards_excessively_large_batch_buffer() {
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 8, 100);
        let oversized = Vec::with_capacity(32);

        accumulator.recycle_batch_buffer(oversized);

        assert!(accumulator.data.capacity() <= 16);
    }

    fn sqlserver_test_column(
        name: &str,
        data_type: &str,
        is_identity: bool,
        is_computed: bool,
        is_hidden: bool,
    ) -> crate::db::sqlserver::SqlServerColumnMetadata {
        crate::db::sqlserver::SqlServerColumnMetadata {
            column: crate::db::ColumnInfo {
                name: name.to_string(),
                data_type: data_type.to_string(),
                ..Default::default()
            },
            is_identity,
            is_computed,
            is_hidden,
            generated_always_type: i32::from(is_hidden),
            computed_clause: None,
        }
    }

    #[test]
    fn sqlserver_bulk_plan_uses_staging_conversions_and_identity_scope() {
        let import_plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2, 3, 4],
            vec!["id", "occurred_at", "amount", "name", "payload"].into_iter().map(str::to_string).collect(),
            vec![None; 5],
        );
        let metadata = vec![
            sqlserver_test_column("id", "int", true, false, false),
            sqlserver_test_column("occurred_at", "datetime2(7)", false, false, false),
            sqlserver_test_column("amount", "decimal(38,10)", false, false, false),
            sqlserver_test_column("name", "nvarchar(100)", false, false, false),
            sqlserver_test_column("payload", "varbinary(max)", false, false, false),
        ];

        let plan = compile_sqlserver_bulk_import_plan(&import_plan, &metadata, "events", "dbo").unwrap();
        let sql = plan.batch_sql("#dbx_import_test", true);

        assert!(plan.requires_identity_insert);
        assert!(sql.create_staging.contains("[c0] NVARCHAR(MAX) NULL"));
        assert!(sql.write_target.contains("SET IDENTITY_INSERT [dbo].[events] ON"));
        assert!(sql.write_target.contains("CONVERT(datetime2(7), [c1])"));
        assert!(sql.write_target.contains("CONVERT(decimal(38,10), [c2])"));
        assert!(sql.write_target.contains("CONVERT(nvarchar(100), [c3])"));
        assert!(sql.write_target.contains("CONVERT(varbinary(max), [c4], 1)"));
        assert!(sql.write_target.contains("BEGIN TRANSACTION"));
        assert!(sql.write_target.contains("TRUNCATE TABLE [dbo].[events]"));
        assert!(sql.write_target.contains("ROLLBACK TRANSACTION"));
    }

    #[test]
    fn sqlserver_bulk_binary_route_accepts_only_unambiguous_hex_values() {
        let import_plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["payload".to_string()],
            vec![Some("varbinary(max)".to_string())],
        );
        let bulk_plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["payload".to_string()],
            target_types: vec!["varbinary(max)".to_string()],
            requires_identity_insert: false,
        };

        for value in [
            serde_json::json!("plain"),
            serde_json::json!("0xabc"),
            serde_json::json!("0xnothex"),
            serde_json::json!(" 0x00ff "),
            serde_json::json!("0X00ff"),
            serde_json::json!(7),
        ] {
            assert!(sqlserver_bulk_plans_for_rows(
                &DatabaseType::SqlServer,
                Some(&import_plan),
                Some(&bulk_plan),
                &[vec![value]],
            )
            .is_none());
        }
        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::SqlServer,
            Some(&import_plan),
            Some(&bulk_plan),
            &[vec![serde_json::json!("0x00ff")], vec![serde_json::Value::Null]],
        )
        .is_some());

        let fallback = build_import_insert_batches_with_plan(
            &[vec![serde_json::json!("plain")]],
            &import_plan,
            "events",
            "dbo",
            &DatabaseType::SqlServer,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();
        assert_eq!(
            fallback[0].sql,
            "INSERT INTO [dbo].[events] ([payload]) VALUES\n(CONVERT(varbinary(max), N'plain'))"
        );
    }

    #[test]
    fn sqlserver_bulk_binary_route_rejects_generator_mapped_binary_columns() {
        let generated_binary_plan = CompiledImportPlan::from_columns_and_sources(
            vec!["payload".to_string()],
            vec![ImportColumnSource::Generator(TableImportGenerator::Uuid)],
            vec![Some("varbinary(max)".to_string())],
        );
        let binary_bulk_plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["payload".to_string()],
            target_types: vec!["varbinary(max)".to_string()],
            requires_identity_insert: false,
        };

        // Generator values are not hex-encoded, so the staging CONVERT(..., 1)
        // would fail per row at write time; the bulk route must decline.
        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::SqlServer,
            Some(&generated_binary_plan),
            Some(&binary_bulk_plan),
            &[vec![serde_json::json!("0x00ff")], vec![serde_json::Value::Null]],
        )
        .is_none());

        let generated_text_plan = CompiledImportPlan::from_columns_and_sources(
            vec!["name".to_string()],
            vec![ImportColumnSource::Generator(TableImportGenerator::Uuid)],
            vec![Some("nvarchar(100)".to_string())],
        );
        let text_bulk_plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["name".to_string()],
            target_types: vec!["nvarchar(100)".to_string()],
            requires_identity_insert: false,
        };

        // Non-binary generator columns stay on the bulk route.
        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::SqlServer,
            Some(&generated_text_plan),
            Some(&text_bulk_plan),
            &[vec![serde_json::json!("row1")]],
        )
        .is_some());
    }

    #[test]
    fn import_truncate_uses_db2_immediate_and_keeps_other_engines_unchanged() {
        assert_eq!(
            truncate_sql("WORKFLOW_MATCH_LIST", "DB2INST1", &DatabaseType::Db2),
            "TRUNCATE TABLE \"DB2INST1\".\"WORKFLOW_MATCH_LIST\" IMMEDIATE"
        );
        assert_eq!(truncate_sql("events", "public", &DatabaseType::Postgres), "TRUNCATE TABLE \"public\".\"events\"");
        assert_eq!(truncate_sql("events", "main", &DatabaseType::Sqlite), "DELETE FROM \"main\".\"events\"");
    }

    #[test]
    fn sqlserver_bulk_identity_truncate_turns_identity_insert_off_before_commit() {
        let plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["id".to_string()],
            target_types: vec!["int".to_string()],
            requires_identity_insert: true,
        };

        let sql = plan.batch_sql("#dbx_import_test", true).write_target;
        let identity_on = sql.find("SET IDENTITY_INSERT [dbo].[events] ON").unwrap();
        let insert = sql.find("INSERT INTO [dbo].[events]").unwrap();
        let identity_off = sql.find("SET IDENTITY_INSERT [dbo].[events] OFF").unwrap();
        let commit = sql.find("COMMIT TRANSACTION").unwrap();

        assert!(identity_on < insert);
        assert!(insert < identity_off);
        assert!(identity_off < commit);
    }

    #[test]
    fn sqlserver_bulk_identity_append_commits_only_after_identity_insert_is_off() {
        let plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["id".to_string()],
            target_types: vec!["int".to_string()],
            requires_identity_insert: true,
        };

        let sql = plan.batch_sql("#dbx_import_test", false).write_target;
        let transaction = sql.find("BEGIN TRANSACTION").unwrap();
        let insert = sql.find("INSERT INTO [dbo].[events]").unwrap();
        let identity_off = sql.find("SET IDENTITY_INSERT [dbo].[events] OFF").unwrap();
        let commit = sql.find("COMMIT TRANSACTION").unwrap();

        assert!(transaction < insert);
        assert!(insert < identity_off);
        assert!(identity_off < commit);
    }

    #[test]
    fn sqlserver_bulk_plan_omits_unmapped_identity_and_default_columns() {
        let import_plan = CompiledImportPlan::from_source_indexes(vec![0], vec!["name".to_string()], vec![None]);
        let metadata = vec![
            sqlserver_test_column("id", "int", true, false, false),
            sqlserver_test_column("name", "nvarchar(100)", false, false, false),
            sqlserver_test_column("created_at", "datetime2(7)", false, false, false),
        ];

        let plan = compile_sqlserver_bulk_import_plan(&import_plan, &metadata, "events", "dbo").unwrap();
        let sql = plan.batch_sql("#dbx_import_test", false);

        assert!(!plan.requires_identity_insert);
        assert!(sql.write_target.contains("INSERT INTO [dbo].[events] ([name])"));
        assert!(!sql.write_target.contains("[id],"));
        assert!(!sql.write_target.contains("[created_at]"));
    }

    #[test]
    fn sqlserver_bulk_plan_rejects_non_insertable_and_unsupported_columns() {
        let import_plan = CompiledImportPlan::from_source_indexes(vec![0], vec!["version".to_string()], vec![None]);

        let rowversion = vec![sqlserver_test_column("version", "rowversion", false, false, false)];
        let error = compile_sqlserver_bulk_import_plan(&import_plan, &rowversion, "events", "dbo").unwrap_err();
        assert!(error.contains("rowversion"));

        let computed = vec![sqlserver_test_column("version", "int", false, true, false)];
        let error = compile_sqlserver_bulk_import_plan(&import_plan, &computed, "events", "dbo").unwrap_err();
        assert!(error.contains("computed"));

        let hidden = vec![sqlserver_test_column("version", "datetime2(7)", false, false, true)];
        let error = compile_sqlserver_bulk_import_plan(&import_plan, &hidden, "events", "dbo").unwrap_err();
        assert!(error.contains("hidden/generated"));
    }

    #[test]
    fn sqlserver_bulk_rows_are_textual_and_reject_structured_values_before_write() {
        let import_plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2],
            vec!["enabled", "amount", "name"].into_iter().map(str::to_string).collect(),
            vec![Some("bit".to_string()), Some("decimal(38,10)".to_string()), None],
        );
        let row = vec![serde_json::json!(true), serde_json::json!("12.3400"), serde_json::Value::Null];

        assert_eq!(
            sqlserver_bulk_text_row(&row, &import_plan, None, 0, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap(),
            vec![Some("1".to_string()), Some("12.3400".to_string()), None]
        );

        let structured = vec![serde_json::json!({"nested": true}), serde_json::json!(1), serde_json::json!("x")];
        assert!(sqlserver_bulk_text_row(&structured, &import_plan, None, 0, SQLSERVER_BULK_ROW_MEMORY_BYTES)
            .unwrap_err()
            .contains("structured"));
    }

    #[test]
    fn sqlserver_bulk_normalizes_zero_fraction_values_for_integer_targets() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2],
            vec!["id".to_string(), "enabled".to_string(), "amount".to_string()],
            vec![Some("bigint".to_string()), Some("bit".to_string()), Some("decimal(10,2)".to_string())],
        );

        assert_eq!(
            sqlserver_bulk_text_row(
                &[serde_json::json!(1.0), serde_json::json!(0.0), serde_json::json!(3.0)],
                &plan,
                None,
                0,
                SQLSERVER_BULK_ROW_MEMORY_BYTES,
            )
            .unwrap(),
            vec![Some("1".to_string()), Some("0".to_string()), Some("3.0".to_string())]
        );
    }

    #[test]
    fn sqlserver_bulk_converts_wide_large_batches_one_row_at_a_time() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["payload".to_string()],
            vec![Some("nvarchar(max)".to_string())],
        );
        let wide_value = "x".repeat(1024 * 1024);
        let rows = (0..32).map(|_| vec![serde_json::json!(&wide_value)]).collect::<Vec<_>>();

        for (row_index, row) in rows.iter().enumerate() {
            let converted =
                sqlserver_bulk_text_row(row, &plan, None, row_index, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap();
            assert_eq!(converted[0].as_deref(), Some(wide_value.as_str()));
            drop(converted);
        }
    }

    #[test]
    fn sqlserver_bulk_rejects_a_single_row_over_the_converted_memory_limit_before_cloning() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["payload".to_string()],
            vec![Some("nvarchar(max)".to_string())],
        );
        let value = "x".repeat(SQLSERVER_BULK_ROW_MEMORY_BYTES / 3 + 1);

        let error =
            sqlserver_bulk_text_row(&[serde_json::json!(value)], &plan, None, 6, SQLSERVER_BULK_ROW_MEMORY_BYTES)
                .unwrap_err();

        assert!(error.contains("row 7"));
        assert!(error.contains("converted bytes"));
        assert!(error.contains(&SQLSERVER_BULK_ROW_MEMORY_BYTES.to_string()));
    }

    #[test]
    fn sqlserver_bulk_route_requires_native_plan_and_scalar_rows() {
        let import_plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["name".to_string()],
            vec![Some("nvarchar(100)".to_string())],
        );
        let bulk_plan = SqlServerBulkImportPlan {
            target_table: "[dbo].[events]".to_string(),
            target_columns: vec!["name".to_string()],
            target_types: vec!["nvarchar(100)".to_string()],
            requires_identity_insert: false,
        };
        let scalar_rows = vec![vec![serde_json::json!("Tieng Viet")]];
        let structured_rows = vec![vec![serde_json::json!({"nested": true})]];

        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::SqlServer,
            Some(&import_plan),
            Some(&bulk_plan),
            &scalar_rows,
        )
        .is_some());
        assert!(
            sqlserver_bulk_plans_for_rows(&DatabaseType::SqlServer, Some(&import_plan), None, &scalar_rows).is_none()
        );
        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::Postgres,
            Some(&import_plan),
            Some(&bulk_plan),
            &scalar_rows,
        )
        .is_none());
        assert!(sqlserver_bulk_plans_for_rows(
            &DatabaseType::SqlServer,
            Some(&import_plan),
            Some(&bulk_plan),
            &structured_rows,
        )
        .is_none());
    }

    #[test]
    fn import_rows_batch_cancellation_is_distinct_from_write_failures() {
        let cancelled = ImportRowsBatchError::cancelled(3);
        let failed = ImportRowsBatchError::with_rows_imported(2, "constraint failed");

        assert!(cancelled.cancelled);
        assert_eq!(cancelled.rows_imported, 3);
        assert_eq!(cancelled.message, "Import cancelled");
        assert!(!failed.cancelled);
        assert_eq!(failed.rows_imported, 2);
    }

    #[tokio::test]
    async fn sqlserver_staging_cleanup_failure_invalidates_cached_pool() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let pool_key = "sqlserver-cleanup-failure";
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.to_string(), PoolKind::Sqlite(sqlite));
            })
            .await;

        invalidate_sqlserver_pool_after_staging_cleanup_failure(
            &state,
            pool_key,
            (),
            "#dbx_import_test",
            "connection closed",
        )
        .await;

        assert!(state.pool_handle(pool_key).await.is_none());
    }

    #[test]
    fn sqlserver_cleanup_failure_after_successful_write_reports_committed_rows() {
        let error = sqlserver_staging_cleanup_error_after_target_write(None, 3, "connection closed");

        assert_eq!(error.rows_imported, 3);
        assert!(!error.cancelled);
        assert!(error.message.contains("after writing 3 rows"));
    }

    #[test]
    fn sqlserver_cleanup_failure_after_failed_write_reports_both_errors() {
        let error =
            sqlserver_staging_cleanup_error_after_target_write(Some("constraint failed"), 3, "connection closed");

        assert_eq!(error.rows_imported, 0);
        assert!(error.message.contains("constraint failed"));
        assert!(error.message.contains("connection closed"));
    }

    #[tokio::test]
    async fn sql_sub_batches_stop_before_the_next_write_when_cancelled() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let pool_key = "cancel-sql-sub-batches:session:import";
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (payload TEXT)").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.to_string(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;

        let rows =
            vec![vec![serde_json::json!("a".repeat(300 * 1024))], vec![serde_json::json!("b".repeat(300 * 1024))]];
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["payload".to_string()],
            vec![Some("text".to_string())],
        );
        let cancellation_checks = Arc::new(AtomicUsize::new(0));
        let checks_for_import = cancellation_checks.clone();
        let mut postgres_copy_accumulator = None;
        let mut sqlite_append_transaction = None;
        let mut import_failures = ImportFailureSink::default();
        let mut db_write_ms = 0;
        let mut statement_count = 0;

        let error = execute_import_rows_batch(
            &state,
            pool_key,
            "cancel-sql-sub-batches",
            &move |_| {
                let checks = checks_for_import.clone();
                Box::pin(async move { checks.fetch_add(1, Ordering::SeqCst) >= 1 })
            },
            "connection",
            "",
            &rows,
            Some(&plan),
            None,
            &["payload".to_string()],
            &[],
            &[],
            "items",
            "",
            &DatabaseType::Sqlite,
            &TableImportMode::Append,
            false,
            &mut sqlite_append_transaction,
            &mut postgres_copy_accumulator,
            false,
            None,
            TableImportConflictPolicy::Error,
            &[],
            None,
            // Pin the legacy 512 KiB cap so the two 300 KiB rows form separate
            // batches and the cancellation check lands between writes.
            Some(512 * 1024),
            0,
            false,
            &mut import_failures,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        .unwrap_err();

        assert!(error.cancelled);
        assert_eq!(error.rows_imported, 1);
        let count = crate::db::sqlite::execute_query(&sqlite, "SELECT COUNT(*) FROM items").await.unwrap();
        assert_eq!(count.rows, vec![vec![serde_json::json!(1)]]);
    }

    #[tokio::test]
    async fn pending_postgres_copy_is_not_flushed_after_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let mut accumulator = Some(PostgresCopyAccumulator::with_limits("COPY items".to_string(), 1024, 100));
        accumulator.as_mut().unwrap().append_row(b"1\n");
        let mut db_write_ms = 0;
        let mut statement_count = 0;

        let error = flush_pending_postgres_copy(
            &state,
            "missing-pool",
            "cancel-copy-flush",
            &|_| Box::pin(async { true }),
            &mut accumulator,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        .unwrap_err();

        assert!(error.cancelled);
        assert_eq!(error.rows_imported, 0);
        assert_eq!(accumulator.as_ref().unwrap().row_count(), 1);
        assert_eq!(statement_count, 0);
    }

    #[tokio::test]
    async fn postgres_copy_internal_flush_stops_before_write_when_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let plan =
            CompiledImportPlan::from_source_indexes(vec![0], vec!["id".to_string()], vec![Some("integer".to_string())]);
        let rows = vec![vec![serde_json::json!(1)]];
        let mut accumulator = PostgresCopyAccumulator::with_limits("COPY items".to_string(), 1, 100);
        let mut db_write_ms = 0;
        let mut statement_count = 0;

        let error = append_postgres_copy_rows(
            &state,
            "missing-pool",
            "cancel-copy-internal",
            &|_| Box::pin(async { true }),
            &rows,
            &plan,
            None,
            &mut accumulator,
            0,
            &mut db_write_ms,
            &mut statement_count,
        )
        .await
        .unwrap_err();

        assert!(error.cancelled);
        assert_eq!(error.rows_imported, 0);
        assert_eq!(accumulator.row_count(), 1);
        assert_eq!(statement_count, 0);
    }

    #[test]
    fn postgres_copy_normalizes_zero_fraction_integer_values_for_integer_targets() {
        let plan = CompiledImportPlan::from_source_indexes(
            vec![0, 1, 2],
            vec!["small_value".to_string(), "big_value".to_string(), "label".to_string()],
            vec![Some("smallint".to_string()), Some("bigint".to_string()), Some("text".to_string())],
        );
        let (sql, data) = build_postgres_copy_text_batch(
            &[vec![serde_json::json!("1.0"), serde_json::json!(2.0), serde_json::json!("3.0")]],
            &plan,
            "numbers",
            "public",
            None,
        )
        .unwrap();

        assert_eq!(
            sql,
            "COPY \"public\".\"numbers\" (\"small_value\", \"big_value\", \"label\") FROM STDIN WITH (FORMAT text)"
        );
        assert_eq!(String::from_utf8(data).unwrap(), "1\t2\t3.0\n");
    }

    #[test]
    fn postgres_copy_eligibility_requires_plain_table_without_rls_or_rules() {
        assert_eq!(
            postgres_copy_eligibility_sql("items", "public"),
            "SELECT NOT c.relrowsecurity AND NOT c.relhasrules AS copy_eligible FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'items' AND c.relkind IN ('r', 'p') LIMIT 1"
        );
        assert!(postgres_copy_eligibility_sql("items", "").contains("n.nspname = current_schema()"));
    }

    #[test]
    fn postgres_truncate_first_batch_uses_transaction_without_copy() {
        let policy = import_batch_execution_policy(&TableImportMode::Truncate, true, &DatabaseType::Postgres);

        assert!(policy.transactional);
        assert!(policy.include_truncate);
        assert!(!policy.allow_postgres_copy);
    }

    #[test]
    fn postgres_truncate_later_batches_are_transactional_and_allow_copy() {
        let policy = import_batch_execution_policy(&TableImportMode::Truncate, false, &DatabaseType::Postgres);

        assert!(policy.transactional);
        assert!(!policy.include_truncate);
        assert!(policy.allow_postgres_copy);
    }

    #[test]
    fn append_batches_keep_the_existing_independent_execution_path() {
        let policy = import_batch_execution_policy(&TableImportMode::Append, true, &DatabaseType::Postgres);

        assert!(!policy.transactional);
        assert!(!policy.include_truncate);
        assert!(policy.allow_postgres_copy);
    }

    #[test]
    fn truncate_keeps_native_non_transactional_drivers_on_the_existing_path() {
        let policy = import_batch_execution_policy(&TableImportMode::Truncate, false, &DatabaseType::ClickHouse);

        assert!(!policy.transactional);
        assert!(!policy.include_truncate);
        assert!(!policy.allow_postgres_copy);
    }

    fn sqlite_append_test_plan() -> CompiledImportPlan {
        CompiledImportPlan::from_source_indexes(vec![0], vec!["id".to_string()], vec![Some("integer".to_string())])
    }

    struct SqliteAppendTestContext {
        _dir: tempfile::TempDir,
        state: AppState,
        sqlite: crate::db::sqlite::SqliteHandle,
        pool_key: String,
        plan: CompiledImportPlan,
        postgres_copy_accumulator: Option<PostgresCopyAccumulator>,
        transaction: Option<SqliteAppendTransaction>,
        db_write_ms: u128,
        statement_count: usize,
    }

    impl SqliteAppendTestContext {
        async fn new(test_name: &str, max_rows: usize) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
            let state = AppState::new(storage);
            let pool_key = format!("{test_name}:session:import");
            let database_path = dir.path().join("target.db");
            let sqlite =
                crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
            crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER PRIMARY KEY)").await.unwrap();
            state
                .update_connection_pools(|connections| {
                    connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
                })
                .await;
            Self {
                _dir: dir,
                state,
                sqlite,
                pool_key,
                plan: sqlite_append_test_plan(),
                postgres_copy_accumulator: None,
                transaction: Some(SqliteAppendTransaction::with_limits(max_rows, usize::MAX)),
                db_write_ms: 0,
                statement_count: 0,
            }
        }

        async fn append(&mut self, ids: &[i64]) -> Result<usize, ImportRowsBatchError> {
            let rows = ids.iter().map(|id| vec![serde_json::json!(id)]).collect::<Vec<_>>();
            let mut import_failures = ImportFailureSink::default();
            execute_import_rows_batch(
                &self.state,
                &self.pool_key,
                &self.pool_key,
                &|_| Box::pin(async { false }),
                &self.pool_key,
                "",
                &rows,
                Some(&self.plan),
                None,
                &[],
                &[],
                &[],
                "items",
                "",
                &DatabaseType::Sqlite,
                &TableImportMode::Append,
                false,
                &mut self.postgres_copy_accumulator,
                &mut self.transaction,
                false,
                None,
                TableImportConflictPolicy::Error,
                &[],
                None,
                None,
                0,
                false,
                &mut import_failures,
                &mut self.db_write_ms,
                &mut self.statement_count,
            )
            .await
        }

        async fn ids(&self) -> Vec<Vec<serde_json::Value>> {
            crate::db::sqlite::execute_query(&self.sqlite, "SELECT id FROM items ORDER BY id").await.unwrap().rows
        }
    }

    #[tokio::test]
    async fn sqlite_append_commits_only_bounded_row_windows() {
        let mut context = SqliteAppendTestContext::new("sqlite-append-window", 3).await;
        let first = context.append(&[1, 2]).await.unwrap();
        assert_eq!(first, 0);
        assert!(context.ids().await.is_empty());

        let second = context.append(&[3]).await.unwrap();
        assert_eq!(second, 3);
        assert_eq!(context.ids().await.len(), 3);
        assert_eq!(context.statement_count, 2);
    }

    #[tokio::test]
    async fn sqlite_append_failure_keeps_prior_window_and_rolls_back_current_window() {
        let mut context = SqliteAppendTestContext::new("sqlite-append-failure", 2).await;
        let committed = context.append(&[1, 2]).await.unwrap();
        assert_eq!(committed, 2);
        context.transaction.as_mut().unwrap().max_rows = 4;

        let pending = context.append(&[3, 4]).await.unwrap();
        assert_eq!(pending, 0);
        let error = context.append(&[5, 1]).await.unwrap_err();
        assert_eq!(error.rows_imported, 0);
        assert_eq!(context.ids().await, vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]]);
    }

    #[tokio::test]
    async fn sqlite_append_cancellation_drops_the_uncommitted_window() {
        let mut context = SqliteAppendTestContext::new("sqlite-append-cancel", 10).await;
        context.append(&[1, 2]).await.unwrap();

        let error = flush_sqlite_append_transaction(
            &context.state,
            &context.pool_key,
            "sqlite-append-cancel",
            &|_| Box::pin(async { true }),
            "sqlite-append-cancel",
            "",
            "",
            context.transaction.as_mut().unwrap(),
            0,
            &mut context.db_write_ms,
            &mut context.statement_count,
        )
        .await
        .unwrap_err();
        assert!(error.cancelled);
        assert_eq!(error.rows_imported, 0);
        assert!(context.ids().await.is_empty());
    }

    #[tokio::test]
    async fn delimited_sqlite_append_import_flushes_the_final_window() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-delimited-append";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER, name TEXT)").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite delimited append test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let data_path = dir.path().join("rows.txt");
        std::fs::write(&data_path, b"id%name\n1%Ada\n2%Grace\n3%Linus\n").unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-delimited-append".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Delimited),
            parse_options: TableImportParseOptions {
                delimiter: Some("%".to_string()),
                ..TableImportParseOptions::default()
            },
            mappings: vec![
                TableImportColumnMapping {
                    source_column: "id".to_string(),
                    target_column: "id".to_string(),
                    target_data_type: None,
                    generator: None,
                },
                TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "name".to_string(),
                    target_data_type: None,
                    generator: None,
                },
            ],
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 2,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let summary = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap();

        assert_eq!(summary.rows_imported, 3);
        let rows =
            crate::db::sqlite::execute_query(&sqlite, "SELECT id, name FROM items ORDER BY id").await.unwrap().rows;
        assert_eq!(
            rows,
            vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
                vec![serde_json::json!(3), serde_json::json!("Linus")]
            ]
        );
    }

    // A session-scoped pool keeps a single connection, and the transactional batch path holds
    // it for a whole chunk, so the keepalive probe cannot check out a connection while the
    // import is running. The import must therefore advertise its pool as busy for its whole
    // run; otherwise the probe invalidates the healthy pool and the next chunk fails with
    // "Connection not found for transaction".
    #[tokio::test]
    async fn truncate_import_marks_its_pool_active_until_it_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-truncate-activity";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER, name TEXT)").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite truncate activity test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let data_path = dir.path().join("rows.txt");
        std::fs::write(&data_path, b"id%name\n1%Ada\n2%Grace\n3%Linus\n").unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-truncate-activity".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Delimited),
            parse_options: TableImportParseOptions {
                delimiter: Some("%".to_string()),
                ..TableImportParseOptions::default()
            },
            mappings: vec![
                TableImportColumnMapping {
                    source_column: "id".to_string(),
                    target_column: "id".to_string(),
                    target_data_type: None,
                    generator: None,
                },
                TableImportColumnMapping {
                    source_column: "name".to_string(),
                    target_column: "name".to_string(),
                    target_data_type: None,
                    generator: None,
                },
            ],
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 2,
            date_time_format: None,
            prepared_source: None,
            skip_duplicate_rows: false,
            conflict_policy: None,
            retain_source: false,
            continue_on_error: false,
        };

        let mut active_during_import = Vec::new();
        let summary = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |progress| {
                active_during_import.push((progress.status, state.running_queries.is_pool_active(&pool_key)));
            },
        )
        .await
        .unwrap();

        assert_eq!(summary.rows_imported, 3);
        assert!(!active_during_import.is_empty(), "the import must report progress while it owns the pool");
        for (status, active) in &active_during_import {
            assert!(active, "progress event {status:?} happened while the import's pool was idle to sweeps");
        }
        assert!(
            !state.running_queries.is_pool_active(&pool_key),
            "the import must release its pool registration when it finishes"
        );
    }

    #[tokio::test]
    async fn sqlite_update_existing_import_counts_updated_rows_once() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-update-existing";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(
            &sqlite,
            "CREATE TABLE items (tenant_id INTEGER, id INTEGER, name TEXT, PRIMARY KEY (tenant_id, id))",
        )
        .await
        .unwrap();
        crate::db::sqlite::execute_query(&sqlite, "INSERT INTO items (tenant_id, id, name) VALUES (1, 1, 'Old')")
            .await
            .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite update-existing test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let data_path = dir.path().join("rows.csv");
        std::fs::write(&data_path, b"tenant_id,id,name\n1,1,Updated\n1,2,Inserted\n").unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-update-existing".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            mappings: ["tenant_id", "id", "name"]
                .into_iter()
                .map(|column| TableImportColumnMapping {
                    source_column: column.to_string(),
                    target_column: column.to_string(),
                    target_data_type: None,
                    generator: None,
                })
                .collect(),
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 2,
            date_time_format: None,
            prepared_source: None,
            retain_source: false,
            conflict_policy: Some(TableImportConflictPolicy::UpdateExisting),
            skip_duplicate_rows: false,
            continue_on_error: false,
        };

        let summary = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap();

        assert_eq!(summary.rows_imported, 2);
        let rows =
            crate::db::sqlite::execute_query(&sqlite, "SELECT tenant_id, id, name FROM items ORDER BY tenant_id, id")
                .await
                .unwrap()
                .rows;
        assert_eq!(
            rows,
            vec![
                vec![serde_json::json!(1), serde_json::json!(1), serde_json::json!("Updated")],
                vec![serde_json::json!(1), serde_json::json!(2), serde_json::json!("Inserted")],
            ]
        );
    }

    #[tokio::test]
    async fn sqlite_continue_on_error_skips_failed_rows_and_reports_them() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-continue-on-error";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
            .await
            .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite continue-on-error test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let mut request = TableImportRequest {
            import_id: "sqlite-continue-on-error".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: String::new(),
            source_ref: None,
            source_format: None,
            parse_options: TableImportParseOptions::default(),
            mappings: ["id", "name"]
                .into_iter()
                .map(|column| TableImportColumnMapping {
                    source_column: column.to_string(),
                    target_column: column.to_string(),
                    target_data_type: None,
                    generator: None,
                })
                .collect(),
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 500,
            date_time_format: None,
            prepared_source: None,
            retain_source: false,
            conflict_policy: Some(TableImportConflictPolicy::Error),
            skip_duplicate_rows: false,
            continue_on_error: true,
        };

        // Row 2 duplicates the primary key, so it fails while rows 1 and 3 must land.
        for (format, contents) in [
            (TableImportSourceFormat::Csv, "id,name\n1,Ada\n1,Duplicate\n2,Bob\n"),
            (TableImportSourceFormat::Tsv, "id\tname\n3\t\"Ada\nA.\"\n3\tDuplicate\n4\tBob\n"),
            (TableImportSourceFormat::Sql, "INSERT INTO items (id,name) VALUES (5,'Ada'), (5,'Duplicate'), (6,'Bob');"),
        ] {
            let path = dir.path().join("rows").with_extension(format.label());
            std::fs::write(&path, contents).unwrap();
            request.file_path = path.to_string_lossy().to_string();
            request.source_format = Some(format);
            let mut terminal = None;
            let summary = import_table_file_core(
                &state,
                &request,
                &DatabaseType::Sqlite,
                &pool_key,
                |_| Box::pin(async { false }),
                |event| terminal = Some((event.total_rows, event.rows_imported, event.rows_failed)),
            )
            .await
            .unwrap();

            assert_eq!(terminal, Some((3, 2, 1)));
            assert_eq!(summary.total_rows, 3);
            assert_eq!(summary.rows_imported, 2);
            assert_eq!(summary.rows_failed, 1);
            assert!(!summary.failures_truncated);
            assert_eq!(summary.failures.len(), 1);
            assert_eq!(summary.failures[0].row, 2);
            assert_eq!(summary.failures[0].table, "items");
            assert!(
                summary.failures[0].error.to_ascii_lowercase().contains("unique")
                    || summary.failures[0].error.to_ascii_lowercase().contains("constraint"),
                "unexpected failure message: {}",
                summary.failures[0].error
            );
        }
        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT id FROM items ORDER BY id").await.unwrap().rows;
        assert_eq!(rows, (1..=6).map(|id| vec![serde_json::json!(id)]).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn sqlite_import_still_aborts_on_a_failed_batch_by_default() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-stop-on-error";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
            .await
            .unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite stop-on-error test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        let data_path = dir.path().join("rows.csv");
        std::fs::write(&data_path, b"id,name\n1,Ada\n1,Duplicate\n2,Bob\n").unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-stop-on-error".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            mappings: ["id", "name"]
                .into_iter()
                .map(|column| TableImportColumnMapping {
                    source_column: column.to_string(),
                    target_column: column.to_string(),
                    target_data_type: None,
                    generator: None,
                })
                .collect(),
            mode: TableImportMode::Append,
            create_table: false,
            batch_size: 500,
            date_time_format: None,
            prepared_source: None,
            retain_source: false,
            conflict_policy: Some(TableImportConflictPolicy::Error),
            skip_duplicate_rows: false,
            continue_on_error: false,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(
            error.to_ascii_lowercase().contains("unique") || error.to_ascii_lowercase().contains("constraint"),
            "unexpected error: {error}"
        );
        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT COUNT(*) FROM items").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(0)]]);
    }

    #[tokio::test]
    async fn sqlite_truncate_import_with_continue_on_error_notes_truncated_table_on_fatal_error() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-truncate-note-continue";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
            .await
            .unwrap();
        crate::db::sqlite::execute_query(&sqlite, "INSERT INTO items VALUES (999, 'old')").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite truncate note continue-on-error test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        // The valid INSERTs are prefetched before the truncate; the trailing unterminated
        // literal only surfaces at EOF, which is a fatal error even under continue-on-error
        // (it kills the source stream, not a single row).
        let data_path = dir.path().join("rows.sql");
        std::fs::write(
            &data_path,
            b"INSERT INTO items (id, name) VALUES (1, 'Ada');\nINSERT INTO items (id, name) VALUES (2, 'Grace');\nINSERT INTO items (id, name) VALUES (3, 'Linus');\nINSERT INTO items (id, name) VALUES (4, 'Broken\n",
        )
        .unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-truncate-note-continue".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Sql),
            parse_options: TableImportParseOptions::default(),
            mappings: ["id", "name"]
                .into_iter()
                .map(|column| TableImportColumnMapping {
                    source_column: column.to_string(),
                    target_column: column.to_string(),
                    target_data_type: None,
                    generator: None,
                })
                .collect(),
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 2,
            date_time_format: None,
            prepared_source: None,
            retain_source: false,
            conflict_policy: Some(TableImportConflictPolicy::Error),
            skip_duplicate_rows: false,
            continue_on_error: true,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(error.contains("Import into table 'items' failed"), "unexpected terminal error: {error}");
        assert!(error.contains("the table was already truncated"), "terminal error must explain the truncate: {error}");
        // The standalone truncate cannot be rolled back; only rows delivered before the
        // fatal error remain, which is exactly why the error message must mention it.
        // (Row 3 was still buffered in the stream when the EOF error surfaced, so the
        // stream drops it together with the failure — pre-existing behavior.)
        let rows = crate::db::sqlite::execute_query(&sqlite, "SELECT id FROM items ORDER BY id").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(1)], vec![serde_json::json!(2)]]);
    }

    #[tokio::test]
    async fn sqlite_truncate_import_without_continue_on_error_keeps_error_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "sqlite-truncate-note-default";
        let pool_key = format!("{connection_id}:session:import");
        let database_path = dir.path().join("target.db");
        let sqlite = crate::db::sqlite::connect_path_create_if_missing(database_path.to_str().unwrap()).await.unwrap();
        crate::db::sqlite::execute_query(&sqlite, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
            .await
            .unwrap();
        crate::db::sqlite::execute_query(&sqlite, "INSERT INTO items VALUES (999, 'old')").await.unwrap();
        state
            .update_connection_pools(|connections| {
                connections.insert(pool_key.clone(), PoolKind::Sqlite(sqlite.clone()));
            })
            .await;
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "SQLite truncate note default test",
            "db_type": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "database": database_path.to_string_lossy()
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);
        // The transactional path rolls the truncate back with the failed batch, so the
        // pre-existing row survives and the error must not claim the table was truncated.
        let data_path = dir.path().join("rows.csv");
        std::fs::write(&data_path, b"id,name\n1,Ada\n1,Duplicate\n2,Bob\n").unwrap();
        let request = TableImportRequest {
            import_id: "sqlite-truncate-note-default".to_string(),
            connection_id: connection_id.to_string(),
            database: String::new(),
            schema: String::new(),
            table: "items".to_string(),
            file_path: data_path.to_string_lossy().to_string(),
            source_ref: None,
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            mappings: ["id", "name"]
                .into_iter()
                .map(|column| TableImportColumnMapping {
                    source_column: column.to_string(),
                    target_column: column.to_string(),
                    target_data_type: None,
                    generator: None,
                })
                .collect(),
            mode: TableImportMode::Truncate,
            create_table: false,
            batch_size: 500,
            date_time_format: None,
            prepared_source: None,
            retain_source: false,
            conflict_policy: Some(TableImportConflictPolicy::Error),
            skip_duplicate_rows: false,
            continue_on_error: false,
        };

        let error = import_table_file_core(
            &state,
            &request,
            &DatabaseType::Sqlite,
            &pool_key,
            |_| Box::pin(async { false }),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(error.contains("Import into table 'items' failed"), "unexpected terminal error: {error}");
        assert!(!error.contains("truncated"), "error must not mention a truncate that rolled back: {error}");
        let rows =
            crate::db::sqlite::execute_query(&sqlite, "SELECT id, name FROM items ORDER BY id").await.unwrap().rows;
        assert_eq!(rows, vec![vec![serde_json::json!(999), serde_json::json!("old")]]);
    }

    #[tokio::test]
    async fn preview_missing_source_fails_before_parsing() {
        let path = std::env::temp_dir().join(format!("dbx-missing-import-{}.csv", uuid::Uuid::new_v4()));
        let error = preview_table_import_file_with_request(TableImportPreviewRequest {
            file_path: path.to_string_lossy().to_string(),
            connection_id: None,
            database: None,
            source_ref: Some("missing".to_string()),
            source_format: Some(TableImportSourceFormat::Csv),
            parse_options: TableImportParseOptions::default(),
            preview_limit: Some(10),
        })
        .await
        .unwrap_err();

        assert!(error.contains("No such file") || error.contains("os error"));
    }

    #[test]
    fn oracle_import_insert_batches_use_insert_all() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "name".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
                vec![serde_json::json!(3), serde_json::Value::Null],
            ],
            total_rows: 3,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches =
            build_import_insert_batches(&data, &mappings, &[], "users", "HR", &DatabaseType::Oracle, 500).unwrap();

        assert_eq!(batches, vec![ImportSqlBatch {
            sql: "INSERT ALL\nINTO \"HR\".\"users\" (\"id\", \"name\") VALUES (1, 'Ada')\nINTO \"HR\".\"users\" (\"id\", \"name\") VALUES (2, 'Grace')\nINTO \"HR\".\"users\" (\"id\", \"name\") VALUES (3, NULL)\nSELECT 1 FROM dual".to_string(),
            row_count: 3,
        }]);
    }

    #[test]
    fn import_insert_batches_split_long_rows_by_sql_size() {
        let data = ParsedImportFile {
            columns: vec!["payload".to_string()],
            rows: (0..4).map(|index| vec![serde_json::json!(format!("{index}{}", "x".repeat(180 * 1024)))]).collect(),
            total_rows: 4,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let plan = CompiledImportPlan::from_source_indexes(
            vec![0],
            vec!["payload".to_string()],
            vec![Some("text".to_string())],
        );
        // The default target now allows one large multi-row INSERT; pin the
        // legacy 512 KiB cap so row-count-based splitting keeps being exercised.
        let batches = build_import_insert_batches_with_plan(
            &data.rows,
            &plan,
            "events",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            Some(512 * 1024),
            0,
        )
        .unwrap();

        assert!(batches.len() > 1);
        assert_eq!(batches.iter().map(|batch| batch.row_count).sum::<usize>(), 4);
        assert!(batches.iter().all(|batch| batch.sql.len() <= 512 * 1024));
    }

    #[test]
    fn import_insert_batches_use_target_column_types_for_mysql_temporal_values() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "start".to_string(),
                target_column: "insurance_start_time".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "raw".to_string(),
                target_column: "raw_text".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["start".to_string(), "raw".to_string()],
            rows: vec![vec![
                serde_json::json!("2026-05-12T00:00:00+00:00"),
                serde_json::json!("2026-05-12T00:00:00+00:00"),
            ]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[
                ("insurance_start_time".to_string(), "datetime".to_string()),
                ("raw_text".to_string(), "varchar(64)".to_string()),
            ],
            "policies",
            "",
            &DatabaseType::Mysql,
            500,
        )
        .unwrap();

        assert_eq!(batches, vec![ImportSqlBatch {
            sql: "INSERT INTO `policies` (`insurance_start_time`, `raw_text`) VALUES\n('2026-05-12 00:00:00', '2026-05-12T00:00:00+00:00')".to_string(),
            row_count: 1,
        }]);
    }

    #[test]
    fn import_insert_batches_normalize_oracle_unpadded_slash_dates() {
        let mappings = vec![TableImportColumnMapping {
            source_column: "created_at".to_string(),
            target_column: "created_at".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let data = ParsedImportFile {
            columns: vec!["created_at".to_string()],
            rows: vec![vec![serde_json::json!("2024/2/25 13:02:15")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("created_at".to_string(), "DATE".to_string())],
            "events",
            "APP",
            &DatabaseType::Oracle,
            500,
        )
        .unwrap();

        assert_eq!(
            batches[0].sql,
            "INSERT INTO \"APP\".\"events\" (\"created_at\") VALUES\n(TO_DATE('2024-02-25 13:02:15', 'YYYY-MM-DD HH24:MI:SS'))"
        );
    }

    #[tokio::test]
    async fn oracle_jdbc_import_maps_xls_rows_to_insert_all() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let connection_id = "oracle-jdbc-import";
        let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": connection_id,
            "name": "Oracle over JDBC",
            "db_type": "jdbc",
            "host": "",
            "port": 0,
            "username": "",
            "password": "",
            "connection_string": "jdbc:oracle:thin:@localhost:1521:ORCL",
            "jdbc_driver_class": "oracle.jdbc.driver.OracleDriver"
        }))
        .unwrap();
        state.configs.write().await.insert(connection_id.to_string(), config);

        let db_type = crate::transfer::get_db_type(&state, connection_id).await.unwrap();
        assert_eq!(db_type, DatabaseType::Oracle);

        let mappings = vec![
            TableImportColumnMapping {
                source_column: "id".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let data = ParsedImportFile {
            columns: vec!["id".to_string(), "name".to_string()],
            rows: vec![
                vec![serde_json::json!(1), serde_json::json!("Ada")],
                vec![serde_json::json!(2), serde_json::json!("Grace")],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("id".to_string(), "NUMBER".to_string()), ("name".to_string(), "VARCHAR2(64)".to_string())],
            "events",
            "APP",
            &db_type,
            500,
        )
        .unwrap();

        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].row_count, 2);
        assert!(batches[0].sql.starts_with("INSERT ALL\nINTO "));
        assert!(batches[0].sql.ends_with("SELECT 1 FROM dual"));
        assert!(!batches[0].sql.contains("),\n("));
    }

    fn kingbase_date_import_sql(oracle_mode: bool) -> String {
        let mappings = vec![TableImportColumnMapping {
            source_column: "created_at".to_string(),
            target_column: "created_at".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let excel_date_time =
            Data::DateTime(ExcelDateTime::new(45959.686111111, calamine::ExcelDateTimeType::DateTime, false));
        let imported_value =
            xlsx_cell_value_with_temporal_kind(&excel_date_time, Some(XlsxTemporalKind::DateTime), true);
        assert_eq!(imported_value, serde_json::json!("2025-10-29 16:28:00"));
        let data = ParsedImportFile {
            columns: vec!["created_at".to_string()],
            rows: vec![vec![imported_value]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches_with_format(
            &data,
            &mappings,
            &[("created_at".to_string(), "DATE".to_string())],
            "events",
            "public",
            &DatabaseType::Kingbase,
            oracle_mode,
            500,
            None,
        )
        .unwrap();

        batches[0].sql.clone()
    }

    #[test]
    fn import_insert_batches_preserve_kingbase_oracle_date_time_components() {
        assert_eq!(
            kingbase_date_import_sql(true),
            "INSERT INTO \"public\".\"events\" (\"created_at\") VALUES\n('2025-10-29 16:28:00')"
        );
    }

    #[test]
    fn import_insert_batches_normalize_kingbase_postgres_date() {
        assert_eq!(
            kingbase_date_import_sql(false),
            "INSERT INTO \"public\".\"events\" (\"created_at\") VALUES\n('2025-10-29')"
        );
    }

    #[test]
    fn import_insert_batch_normalizes_oracle_date_and_timestamp_columns() {
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "event_id".to_string(),
                target_column: "EVENT_ID".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "created_at".to_string(),
                target_column: "CREATED_AT".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "updated_at".to_string(),
                target_column: "UPDATED_AT".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];
        let rows = vec![vec![
            serde_json::json!(1),
            serde_json::json!("2024/2/25 13:02:15"),
            serde_json::json!("2024/2/25 14:03:16"),
        ]];

        let batch = build_import_insert_batch_from_rows_with_format(
            &rows,
            &["event_id".to_string(), "created_at".to_string(), "updated_at".to_string()],
            &mappings,
            &[
                ("EVENT_ID".to_string(), "NUMBER".to_string()),
                ("CREATED_AT".to_string(), "DATE".to_string()),
                ("UPDATED_AT".to_string(), "TIMESTAMP(6)".to_string()),
            ],
            "EVENTS",
            "APP",
            &DatabaseType::Oracle,
            Some("YYYY/M/D HH:mm:ss"),
        )
        .unwrap()
        .unwrap();

        assert_eq!(
            batch.sql,
            "INSERT INTO \"APP\".\"EVENTS\" (\"EVENT_ID\", \"CREATED_AT\", \"UPDATED_AT\") VALUES\n(1, TO_DATE('2024-02-25 13:02:15', 'YYYY-MM-DD HH24:MI:SS'), TO_TIMESTAMP('2024-02-25 14:03:16', 'YYYY-MM-DD HH24:MI:SS'))"
        );
    }

    #[test]
    fn import_insert_batches_preserve_sqlserver_unicode_text() {
        let mappings = vec![TableImportColumnMapping {
            source_column: "name".to_string(),
            target_column: "name".to_string(),
            target_data_type: None,
            generator: None,
        }];
        let data = ParsedImportFile {
            columns: vec!["name".to_string()],
            rows: vec![vec![serde_json::json!("Tiếng Việt")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("name".to_string(), "nvarchar(100)".to_string())],
            "customers",
            "dbo",
            &DatabaseType::SqlServer,
            500,
        )
        .unwrap();

        assert_eq!(
            batches,
            vec![ImportSqlBatch {
                sql: "INSERT INTO [dbo].[customers] ([name]) VALUES\n(N'Tiếng Việt')".to_string(),
                row_count: 1,
            }]
        );
    }

    #[test]
    fn xugu_import_insert_batches_preserve_backslashes_and_json_text() {
        let columns = vec!["V".to_string(), "L".to_string(), "J".to_string()];
        let types = vec![
            ("V".to_string(), "VARCHAR(500)".to_string()),
            ("L".to_string(), "CLOB".to_string()),
            ("J".to_string(), "JSON".to_string()),
        ];
        let mappings = columns
            .iter()
            .map(|name| TableImportColumnMapping {
                source_column: name.clone(),
                target_column: name.clone(),
                target_data_type: None,
                generator: None,
            })
            .collect::<Vec<_>>();
        let text = "中文\\path\\o'clock\\\nnext\tline";
        let document = r#"{"path":"C:\\tmp\\file","line":"a\nb","quote":"\"O'Brien\""}"#;
        let data = ParsedImportFile {
            columns,
            rows: vec![
                vec![serde_json::json!(text), serde_json::json!(text), serde_json::json!(document)],
                vec![serde_json::json!(""), serde_json::Value::Null, serde_json::Value::Null],
            ],
            total_rows: 2,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let batches =
            build_import_insert_batches(&data, &mappings, &types, "ESCAPE_TEST", "APP", &DatabaseType::Xugu, 500)
                .unwrap();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].row_count, 2);
        assert_eq!(
            batches[0].sql,
            format!(
                "INSERT INTO \"APP\".\"ESCAPE_TEST\" (\"V\", \"L\", \"J\") VALUES\n({}, {}, {})\n('', NULL, NULL)",
                crate::transfer::quote_string_literal(text),
                crate::transfer::quote_string_literal(text),
                crate::transfer::quote_string_literal(document)
            )
        );
    }

    #[test]
    fn table_import_generator_parses_supported_keys() {
        assert_eq!(TableImportGenerator::parse("uuid"), Some(TableImportGenerator::Uuid));
        assert_eq!(TableImportGenerator::parse("uuid_v4"), Some(TableImportGenerator::Uuid));
        assert_eq!(TableImportGenerator::parse("uuid_simple"), Some(TableImportGenerator::UuidSimple));
        assert_eq!(TableImportGenerator::parse("uuidNoHyphens"), Some(TableImportGenerator::UuidSimple));
        assert_eq!(TableImportGenerator::parse("current_timestamp"), Some(TableImportGenerator::CurrentTimestamp));
        assert_eq!(TableImportGenerator::parse("now"), Some(TableImportGenerator::CurrentTimestamp));
        assert_eq!(TableImportGenerator::parse("current_date"), Some(TableImportGenerator::CurrentDate));
        assert_eq!(TableImportGenerator::parse("sequence"), Some(TableImportGenerator::Sequence));
        assert_eq!(TableImportGenerator::parse("auto_increment"), Some(TableImportGenerator::Sequence));
        assert_eq!(TableImportGenerator::parse("unknown_gen"), None);
    }

    #[test]
    fn table_import_fixed_generator_preserves_value_verbatim() {
        // 固定值不做大小写/连字符归一化，冒号后的内容原样保留（issue #14503）
        assert_eq!(
            TableImportGenerator::parse("fixed:Hello-World"),
            Some(TableImportGenerator::Fixed("Hello-World".to_string()))
        );
        assert_eq!(TableImportGenerator::parse("fixed:a:b:c"), Some(TableImportGenerator::Fixed("a:b:c".to_string())));
        assert_eq!(TableImportGenerator::parse("fixed: x "), Some(TableImportGenerator::Fixed(" x ".to_string())));
        assert_eq!(TableImportGenerator::parse("fixed:"), Some(TableImportGenerator::Fixed(String::new())));
        assert_eq!(TableImportGenerator::parse("FIXED:x"), Some(TableImportGenerator::Fixed("x".to_string())));
        assert_eq!(TableImportGenerator::parse("fixed"), None);
        assert_eq!(TableImportGenerator::Fixed("42".to_string()).generate_value(7), serde_json::json!("42"));
    }

    #[test]
    fn import_fixed_generator_writes_escaped_constant_for_every_row() {
        let columns = vec!["name".to_string()];
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "tag".to_string(),
                target_data_type: None,
                generator: Some("fixed:O'Brien-x".to_string()),
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "num".to_string(),
                target_data_type: None,
                generator: Some("fixed:42".to_string()),
            },
        ];
        let plan = compile_import_plan(&columns, &mappings, &[("num".to_string(), "integer".to_string())]).unwrap();
        let rows = vec![vec![serde_json::json!("Alice")], vec![serde_json::json!("Bob")]];
        let batches = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();

        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].row_count, 2);
        let sql = &batches[0].sql;
        assert_eq!(sql.matches("'O''Brien-x'").count(), 2, "sql: {sql}");
        // 与源数据单元格同一套字面量规则：文本形式的数字按字符串字面量写入，由数据库隐式转换
        assert_eq!(sql.matches("'42'").count(), 2, "sql: {sql}");
    }

    #[test]
    fn import_create_table_plan_infers_types_for_fixed_generator() {
        let data = ParsedImportFile {
            columns: vec!["username".to_string()],
            rows: vec![vec![serde_json::json!("alice")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "num".to_string(),
                target_data_type: None,
                generator: Some("fixed:42".to_string()),
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "tag".to_string(),
                target_data_type: None,
                generator: Some("fixed:batch-A".to_string()),
            },
        ];
        let plan = build_import_create_table_plan(&data, &mappings, "accounts", "", &DatabaseType::Mysql).unwrap();
        assert_eq!(
            plan.columns,
            vec![
                ImportCreateTableColumn {
                    name: "num".to_string(),
                    data_type: integer_data_type(&DatabaseType::Mysql).to_string()
                },
                ImportCreateTableColumn { name: "tag".to_string(), data_type: "TEXT".to_string() },
            ]
        );
    }

    #[test]
    fn import_plan_compiles_with_generator_without_source_column() {
        let columns = vec!["name".to_string()];
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: Some("uuid".to_string()),
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "created_at".to_string(),
                target_data_type: None,
                generator: Some("current_timestamp".to_string()),
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "seq".to_string(),
                target_data_type: None,
                generator: Some("sequence".to_string()),
            },
        ];

        let plan = compile_import_plan(&columns, &mappings, &[]).unwrap();
        assert_eq!(plan.target_columns, vec!["id", "name", "created_at", "seq"]);
        assert_eq!(
            plan.column_sources,
            vec![
                ImportColumnSource::Generator(TableImportGenerator::Uuid),
                ImportColumnSource::SourceIndex(0),
                ImportColumnSource::Generator(TableImportGenerator::CurrentTimestamp),
                ImportColumnSource::Generator(TableImportGenerator::Sequence),
            ]
        );

        let rows = vec![vec![serde_json::json!("Alice")], vec![serde_json::json!("Bob")]];
        let batches = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "users",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();

        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].row_count, 2);
        let sql = &batches[0].sql;
        assert!(sql.contains("INSERT INTO \"public\".\"users\" (\"id\", \"name\", \"created_at\", \"seq\") VALUES"));
        assert!(sql.contains("'Alice'"));
        assert!(sql.contains("'Bob'"));
        assert!(sql.contains("CURRENT_TIMESTAMP"));
    }

    #[test]
    fn import_create_table_plan_infers_types_for_generators() {
        let data = ParsedImportFile {
            columns: vec!["username".to_string()],
            rows: vec![vec![serde_json::json!("alice")]],
            total_rows: 1,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "id".to_string(),
                target_data_type: None,
                generator: Some("uuid".to_string()),
            },
            TableImportColumnMapping {
                source_column: "username".to_string(),
                target_column: "username".to_string(),
                target_data_type: None,
                generator: None,
            },
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "created_at".to_string(),
                target_data_type: None,
                generator: Some("current_timestamp".to_string()),
            },
        ];

        let plan = build_import_create_table_plan(&data, &mappings, "accounts", "", &DatabaseType::Mysql).unwrap();
        assert_eq!(
            plan.columns,
            vec![
                ImportCreateTableColumn { name: "id".to_string(), data_type: "TEXT".to_string() },
                ImportCreateTableColumn { name: "username".to_string(), data_type: "TEXT".to_string() },
                ImportCreateTableColumn { name: "created_at".to_string(), data_type: "DATETIME".to_string() },
            ]
        );
    }

    #[test]
    fn import_sequence_generator_continues_monotonically_across_insert_batches() {
        let plan = CompiledImportPlan::from_columns_and_sources(
            vec!["seq".to_string(), "name".to_string()],
            vec![ImportColumnSource::Generator(TableImportGenerator::Sequence), ImportColumnSource::SourceIndex(0)],
            vec![Some("integer".to_string()), Some("text".to_string())],
        );

        let chunk1 = vec![vec![serde_json::json!("Ada")], vec![serde_json::json!("Grace")]];
        let chunk2 = vec![vec![serde_json::json!("Linus")], vec![serde_json::json!("Margaret")]];

        let batch1 = build_import_insert_batches_with_plan(
            &chunk1,
            &plan,
            "coders",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();

        let batch2 = build_import_insert_batches_with_plan(
            &chunk2,
            &plan,
            "coders",
            "public",
            &DatabaseType::Postgres,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            2,
        )
        .unwrap();

        assert_eq!(batch1.len(), 1);
        assert_eq!(batch2.len(), 1);
        assert!(batch1[0].sql.contains("(1, 'Ada')"), "sql: {}", batch1[0].sql);
        assert!(batch1[0].sql.contains("(2, 'Grace')"), "sql: {}", batch1[0].sql);
        assert!(batch2[0].sql.contains("(3, 'Linus')"), "sql: {}", batch2[0].sql);
        assert!(batch2[0].sql.contains("(4, 'Margaret')"), "sql: {}", batch2[0].sql);
    }

    #[test]
    fn import_sequence_generator_multi_row_postgres_copy() {
        let plan = CompiledImportPlan::from_columns_and_sources(
            vec!["seq".to_string(), "name".to_string()],
            vec![ImportColumnSource::Generator(TableImportGenerator::Sequence), ImportColumnSource::SourceIndex(0)],
            vec![Some("integer".to_string()), Some("text".to_string())],
        );

        let rows =
            vec![vec![serde_json::json!("first")], vec![serde_json::json!("second")], vec![serde_json::json!("third")]];

        let (_, data) = build_postgres_copy_text_batch(&rows, &plan, "items", "public", None).unwrap();
        let text = String::from_utf8(data).unwrap();
        assert_eq!(text, "1\tfirst\n2\tsecond\n3\tthird\n");

        // Test offset continuity with build_postgres_copy_text_row
        let row_offset_2 = build_postgres_copy_text_row(&rows[0], &plan, None, 4).unwrap();
        assert_eq!(String::from_utf8(row_offset_2).unwrap(), "4\tfirst\n");
    }

    #[test]
    fn import_multiple_sequence_columns_in_same_row_do_not_interleave() {
        let plan = CompiledImportPlan::from_columns_and_sources(
            vec!["seq_a".to_string(), "seq_b".to_string(), "val".to_string()],
            vec![
                ImportColumnSource::Generator(TableImportGenerator::Sequence),
                ImportColumnSource::Generator(TableImportGenerator::Sequence),
                ImportColumnSource::SourceIndex(0),
            ],
            vec![Some("integer".to_string()), Some("integer".to_string()), Some("text".to_string())],
        );

        let rows = vec![vec![serde_json::json!("alpha")], vec![serde_json::json!("beta")]];
        let batches = build_import_insert_batches_with_plan(
            &rows,
            &plan,
            "dual_seq",
            "",
            &DatabaseType::Mysql,
            false,
            TableImportConflictPolicy::Error,
            &[],
            None,
            None,
            0,
        )
        .unwrap();

        assert_eq!(batches.len(), 1);
        assert!(batches[0].sql.contains("(1, 1, 'alpha')"), "sql: {}", batches[0].sql);
        assert!(batches[0].sql.contains("(2, 2, 'beta')"), "sql: {}", batches[0].sql);
    }

    #[test]
    fn import_sqlserver_bulk_sequence_generator_with_offset() {
        let plan = CompiledImportPlan::from_columns_and_sources(
            vec!["seq".to_string(), "name".to_string()],
            vec![ImportColumnSource::Generator(TableImportGenerator::Sequence), ImportColumnSource::SourceIndex(0)],
            vec![Some("integer".to_string()), Some("nvarchar(100)".to_string())],
        );

        let row1 = vec![serde_json::json!("item1")];
        let row2 = vec![serde_json::json!("item2")];

        // start_row_offset = 0: row_index 0 -> seq 1; row_index 1 -> seq 2
        let text1 = sqlserver_bulk_text_row(&row1, &plan, None, 0, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap();
        let text2 = sqlserver_bulk_text_row(&row2, &plan, None, 1, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap();
        assert_eq!(text1, vec![Some("1".to_string()), Some("item1".to_string())]);
        assert_eq!(text2, vec![Some("2".to_string()), Some("item2".to_string())]);

        // start_row_offset = 5: row_index 5 + 0 = 5 -> seq 6
        let text_offset = sqlserver_bulk_text_row(&row1, &plan, None, 5, SQLSERVER_BULK_ROW_MEMORY_BYTES).unwrap();
        assert_eq!(text_offset, vec![Some("6".to_string()), Some("item1".to_string())]);
    }

    #[test]
    fn build_import_insert_batches_sequence_continuous_across_chunks() {
        let data = ParsedImportFile {
            columns: vec!["name".to_string()],
            rows: vec![
                vec![serde_json::json!("a")],
                vec![serde_json::json!("b")],
                vec![serde_json::json!("c")],
                vec![serde_json::json!("d")],
            ],
            total_rows: 4,
            sql_hex_literals: false,
            effective_encoding: None,
        };
        let mappings = vec![
            TableImportColumnMapping {
                source_column: "".to_string(),
                target_column: "seq".to_string(),
                target_data_type: Some("integer".to_string()),
                generator: Some("sequence".to_string()),
            },
            TableImportColumnMapping {
                source_column: "name".to_string(),
                target_column: "name".to_string(),
                target_data_type: None,
                generator: None,
            },
        ];

        let batches = build_import_insert_batches(
            &data,
            &mappings,
            &[("seq".to_string(), "integer".to_string()), ("name".to_string(), "text".to_string())],
            "items",
            "",
            &DatabaseType::Mysql,
            2,
        )
        .unwrap();

        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].row_count, 2);
        assert_eq!(batches[1].row_count, 2);
        assert!(batches[0].sql.contains("(1, 'a')"), "batch 0: {}", batches[0].sql);
        assert!(batches[0].sql.contains("(2, 'b')"), "batch 0: {}", batches[0].sql);
        assert!(batches[1].sql.contains("(3, 'c')"), "batch 1: {}", batches[1].sql);
        assert!(batches[1].sql.contains("(4, 'd')"), "batch 1: {}", batches[1].sql);
    }
}
