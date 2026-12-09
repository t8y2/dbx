use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::connection::AppState;
use crate::data_grid_sql::{
    format_grid_sql_literal as format_data_grid_sql_literal, is_grid_insert_omitted_column, is_numeric_type,
    is_sqlserver_rowversion_column, DataGridColumnInfo,
};
use crate::models::connection::DatabaseType;
use crate::query::{execute_sql_statement_with_options, QueryExecutionOptions};
use crate::schema::get_columns_core;
use crate::sql_dialect::{
    build_count_table_sql, build_iris_table_select_sql, firebird_rows_clause, pagination_strategy,
    qualified_table_name, quote_iris_identifier, quote_table_identifier, row_limit_clause, sqlserver_select_top_clause,
    table_data_qualified_table_name, uses_single_row_insert_statements, PaginationContext, TablePaginationStrategy,
};
use crate::transfer::{
    generate_comment_ddl, generate_create_table_ddl, is_identity_column_extra,
    is_postgres_generated_always_identity_extra, kingbase_sequence_sync_statement, postgres_column_type_sql,
    postgres_sequence_sync_statement, wrap_dameng_identity_insert_sql_for_table,
};

use super::sample_pairing::retain_shared_sample_rows_by_key;

const DATA_SYNC_INSERT_BATCH_SIZE: usize = 500;
const DATA_SYNC_CONDITION_BATCH_SIZE: usize = 200;

/// 数据比对的查询选项：查询超时跟随连接配置（0 = 不限时），而不是
/// `QueryExecutionOptions` 默认的 30 秒。大表比较（行计数、批量读取、采样）
/// 常常超过 30 秒，用户调大连接的查询超时后即可完成（#13330）。
async fn compare_query_options(
    state: &AppState,
    connection_id: &str,
    max_rows: Option<usize>,
) -> QueryExecutionOptions {
    let timeout_secs = {
        let configs = state.configs.read().await;
        configs.get(connection_id).map(|config| config.effective_query_timeout_secs())
    };
    QueryExecutionOptions { max_rows, timeout_secs, ..Default::default() }
}

/// How two cell values are judged equal during a data compare.
///
/// `Strict` compares the raw JSON representation the driver produced, so a MySQL
/// text-protocol cell `"1504"` and a JDBC cell `1504` are different. `Normalized`
/// projects numeric columns to a canonical decimal form first, so the same logical
/// number compares equal regardless of which driver produced it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueComparison {
    #[default]
    Normalized,
    Strict,
}

/// Per-compare semantics layered on top of [`CompareDataRowsOptions`].
///
/// Kept separate so `compare_data_rows` keeps its original signature (and every
/// existing caller/test keeps strict behaviour when no column types are known).
#[derive(Debug, Clone, Default)]
pub struct CompareSemantics {
    pub value_comparison: ValueComparison,
    /// Database type names parallel to `columns` for the source side. Empty or
    /// shorter means "unknown"; a numeric column is only projected when at least
    /// one side reports a numeric type.
    pub source_column_types: Vec<String>,
    /// Same as `source_column_types`, for the target side.
    pub target_column_types: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareDataRowsOptions {
    pub columns: Vec<String>,
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored_columns: Vec<String>,
    #[serde(default)]
    pub source_rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub target_rows: Vec<Vec<Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataComparePreparationOptions {
    pub table_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub columns: Vec<String>,
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored_columns: Vec<String>,
    /// Defaults to `Normalized` on the wire so older callers (Web/CLI/MCP) get the
    /// cross-database fix; the desktop dialog passes its own selection explicitly.
    #[serde(default)]
    pub value_comparison: ValueComparison,
    /// Database type names parallel to `columns`, for the source and target sides.
    /// Empty/short means unknown; the target side falls back to `column_info`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_column_types: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub target_column_types: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub column_info: Vec<DataGridColumnInfo>,
    #[serde(default)]
    pub source_rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub target_rows: Vec<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareFromTablesOptions {
    pub source_connection_id: String,
    pub source_database: String,
    pub source_schema: String,
    pub source_table: String,
    pub target_connection_id: String,
    pub target_database: String,
    pub target_schema: String,
    pub target_table: String,
    pub columns: Vec<String>,
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored_columns: Vec<String>,
    #[serde(default)]
    pub value_comparison: ValueComparison,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_columns: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_batch_size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degradation_threshold: Option<DegradationThreshold>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampling_strategy: Option<SamplingStrategy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_checksum: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareMissingTargetOptions {
    pub source_connection_id: String,
    pub source_database: String,
    pub source_schema: String,
    pub source_table: String,
    pub target_connection_id: String,
    pub target_database: String,
    pub target_schema: String,
    pub target_table: String,
    #[serde(default)]
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_batch_size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degradation_threshold: Option<DegradationThreshold>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareChangedCell {
    pub column: String,
    #[serde(serialize_with = "crate::types::serialize_js_safe_value")]
    pub source: Value,
    #[serde(serialize_with = "crate::types::serialize_js_safe_value")]
    pub target: Value,
    /// Strict mode only: the two values are equal once numeric columns are
    /// normalized, so this cell is a representation difference, not a value
    /// difference. Re-syncing it would be a no-op at best.
    #[serde(default)]
    pub representation_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareRow {
    pub key: String,
    #[serde(serialize_with = "crate::types::serialize_js_safe_map")]
    pub key_values: HashMap<String, Value>,
    #[serde(serialize_with = "crate::types::serialize_js_safe_map")]
    pub values: HashMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareModifiedRow {
    pub key: String,
    #[serde(serialize_with = "crate::types::serialize_js_safe_map")]
    pub key_values: HashMap<String, Value>,
    #[serde(serialize_with = "crate::types::serialize_js_safe_map")]
    pub source_values: HashMap<String, Value>,
    #[serde(serialize_with = "crate::types::serialize_js_safe_map")]
    pub target_values: HashMap<String, Value>,
    pub changes: Vec<DataCompareChangedCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareResult {
    pub added: Vec<DataCompareRow>,
    pub removed: Vec<DataCompareRow>,
    pub modified: Vec<DataCompareModifiedRow>,
    /// Rows matching on key columns whose value differences all fall in ignored
    /// columns. They count as identical for diff and sync purposes, but the count
    /// is surfaced so an ignore list cannot silently hide real divergence.
    #[serde(default)]
    pub ignored_only_count: usize,
    /// Rows whose differences vanish once numeric columns are normalized, i.e.
    /// every difference is a representation difference. Counted in both modes:
    /// in `Strict` these rows are also reported as modified.
    #[serde(default)]
    pub representation_only_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataComparePreparation {
    pub result: DataCompareResult,
    pub sync_statements: Vec<String>,
    pub sync_sql: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareSyncPlanTableOptions {
    pub table_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub columns: Vec<String>,
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub column_info: Vec<DataGridColumnInfo>,
    pub diff: DataCompareResult,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pre_sync_statements: Vec<String>,
    #[serde(default)]
    pub sync_eligible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareSyncPlanOptions {
    #[serde(default)]
    pub tables: Vec<DataCompareSyncPlanTableOptions>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareSyncPlan {
    pub insert_count: usize,
    pub update_count: usize,
    pub delete_count: usize,
    pub statement_count: usize,
    pub sync_statements: Vec<String>,
    pub sync_sql: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareFromTablesPreparation {
    pub result: DataCompareResult,
    pub sync_statements: Vec<String>,
    pub sync_sql: String,
    #[serde(default)]
    pub pre_sync_statements: Vec<String>,
    pub source_row_count: u64,
    pub target_row_count: u64,
    pub source_truncated: bool,
    pub target_truncated: bool,
    /// Rows per side this compare was allowed to read. When a side holds more rows than
    /// this, the diff covers only a bounded subset and the matching `*_truncated`
    /// flag is set. `sync_eligible` remains false so a partial result cannot become
    /// executable synchronization SQL.
    #[serde(default)]
    pub row_budget: usize,
    #[serde(default)]
    pub sync_eligible: bool,
    #[serde(default)]
    pub sync_blocked_by_rowversion: bool,
    /// Column metadata of an SQL Server target that will be created during sync.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_column_info: Option<Vec<DataGridColumnInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degradation_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampling_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence_score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_checksums: Option<HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_checksums: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum DegradationLevel {
    Full,
    Sample,
    SkipWithRisk,
}

impl std::fmt::Display for DegradationLevel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DegradationLevel::Full => write!(f, "full"),
            DegradationLevel::Sample => write!(f, "sample"),
            DegradationLevel::SkipWithRisk => write!(f, "skip_with_risk"),
        }
    }
}

impl TryFrom<&str> for DegradationLevel {
    type Error = String;
    fn try_from(s: &str) -> Result<Self, Self::Error> {
        match s {
            "full" => Ok(DegradationLevel::Full),
            "sample" => Ok(DegradationLevel::Sample),
            "skip_with_risk" => Ok(DegradationLevel::SkipWithRisk),
            _ => Err(format!("Unknown degradation level: {s}")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum SamplingStrategy {
    Random,
    ExtremeValues,
    Hybrid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DegradationThreshold {
    pub full_compare_max_rows: u64,
    pub sample_max_rows: u64,
    pub sample_size: usize,
    pub extreme_sample_count: usize,
}

impl Default for DegradationThreshold {
    fn default() -> Self {
        Self {
            full_compare_max_rows: 100_000,
            sample_max_rows: 10_000_000,
            sample_size: 10_000,
            extreme_sample_count: 500,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyDataOptions {
    pub source_connection_id: String,
    pub source_database: String,
    pub source_schema: String,
    pub source_table: String,
    pub target_connection_id: String,
    pub target_database: String,
    pub target_schema: String,
    pub target_table: String,
    pub columns: Vec<String>,
    pub key_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored_columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_batch_size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degradation_threshold: Option<DegradationThreshold>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampling_strategy: Option<SamplingStrategy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_checksum: Option<bool>,
}

/// Result of a full verification pass including statistical metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyDataResult {
    pub preparation: DataCompareFromTablesPreparation,
    pub degradation_level: DegradationLevel,
    pub sampling_rate: f64,
    pub confidence_score: f64,
    pub row_count_match: bool,
    pub checksums_match: Option<bool>,
    pub verification_method: String,
}

pub fn prepare_data_compare(options: DataComparePreparationOptions) -> Result<DataComparePreparation, String> {
    let DataComparePreparationOptions {
        table_name,
        schema,
        columns,
        key_columns,
        ignored_columns,
        value_comparison,
        source_column_types,
        target_column_types,
        column_info,
        source_rows,
        target_rows,
        database_type,
    } = options;
    // The rows-entry path may not know the driver-reported types; the column
    // metadata it already carries is the fallback for the target side.
    let target_column_types = if target_column_types.len() == columns.len() {
        target_column_types
    } else {
        columns
            .iter()
            .map(|column| {
                column_info
                    .iter()
                    .find(|info| info.name.eq_ignore_ascii_case(column))
                    .map(|info| info.data_type.clone())
                    .unwrap_or_default()
            })
            .collect()
    };
    let semantics = CompareSemantics { value_comparison, source_column_types, target_column_types };
    let result = compare_data_rows_with_semantics(
        CompareDataRowsOptions {
            columns: columns.clone(),
            key_columns: key_columns.clone(),
            ignored_columns,
            source_rows,
            target_rows,
        },
        &semantics,
    )?;
    let sync_plan = build_data_compare_sync_plan_from_refs(&[DataCompareSyncPlanTableRef {
        table_name: &table_name,
        schema: schema.as_deref(),
        columns: &columns,
        key_columns: &key_columns,
        column_info: &column_info,
        diff: &result,
        database_type,
        pre_sync_statements: &[],
    }]);
    Ok(DataComparePreparation { result, sync_statements: sync_plan.sync_statements, sync_sql: sync_plan.sync_sql })
}

// Count, sampling and row queries receive only a schema. TDengine uses the
// selected database as that namespace, including when the sidebar has no schema.
fn compare_table_schema(database_type: DatabaseType, database: &str, schema: String) -> String {
    if database_type == DatabaseType::Tdengine {
        return crate::sql_dialect::tdengine_table_database(Some(database), Some(&schema))
            .unwrap_or_default()
            .to_owned();
    }
    schema
}

pub async fn prepare_data_compare_from_tables(
    state: &AppState,
    mut options: DataCompareFromTablesOptions,
) -> Result<DataCompareFromTablesPreparation, String> {
    let source_database_type = connection_database_type(state, &options.source_connection_id).await?;
    let target_database_type = connection_database_type(state, &options.target_connection_id).await?;
    ensure_data_compare_supported(source_database_type, "source")?;
    ensure_data_compare_supported(target_database_type, "target")?;
    options.source_schema = compare_table_schema(source_database_type, &options.source_database, options.source_schema);
    options.target_schema = compare_table_schema(target_database_type, &options.target_database, options.target_schema);
    let fetch_batch_size = options.fetch_batch_size.unwrap_or(DEFAULT_FETCH_BATCH_SIZE).max(1);

    let source_count_sql =
        build_count_table_sql(Some(source_database_type), Some(&options.source_schema), &options.source_table);
    let target_count_sql =
        build_count_table_sql(Some(target_database_type), Some(&options.target_schema), &options.target_table);

    let (source_count_result, target_count_result) = tokio::try_join!(
        execute_sql_statement_with_options(
            state,
            &options.source_connection_id,
            &options.source_database,
            &source_count_sql,
            Some(&options.source_schema),
            None,
            compare_query_options(state, &options.source_connection_id, Some(1)).await,
        ),
        execute_sql_statement_with_options(
            state,
            &options.target_connection_id,
            &options.target_database,
            &target_count_sql,
            Some(&options.target_schema),
            None,
            compare_query_options(state, &options.target_connection_id, Some(1)).await,
        )
    )?;
    let source_row_count = first_count(&source_count_result.rows)?;
    let target_row_count = first_count(&target_count_result.rows)?;

    let threshold = options.degradation_threshold.clone().unwrap_or_default();
    let degradation_level = should_degrade(source_row_count, target_row_count, &threshold);
    let sampling_strategy = options.sampling_strategy.clone().unwrap_or(SamplingStrategy::Hybrid);
    let enable_checksum = options.enable_checksum.unwrap_or(true);

    // Cross-database comparison matches columns case-insensitively, so `columns` holds
    // target-side names while the source side needs its own names in the same order.
    let source_column_names = aligned_source_column_names(&options.columns, options.source_columns.as_ref());
    let source_key_columns = aligned_source_key_columns(&options.columns, &source_column_names, &options.key_columns);

    // Every row is read into memory and then shipped to the UI, so even the "full" level
    // is capped: the degradation thresholds decide the level, the budget bounds the fetch.
    let row_budget = rows_read_budget(&degradation_level, &threshold);

    let (source_fetched, target_fetched, sampling_rate, verification_method, source_truncated, target_truncated) =
        match &degradation_level {
            DegradationLevel::Full => {
                let (src, tgt) = tokio::try_join!(
                    fetch_compare_rows(
                        state,
                        &options.source_connection_id,
                        &options.source_database,
                        &options.source_schema,
                        &options.source_table,
                        &source_column_names,
                        &source_key_columns,
                        source_database_type,
                        fetch_batch_size,
                        row_budget,
                        source_row_count,
                    ),
                    fetch_compare_rows(
                        state,
                        &options.target_connection_id,
                        &options.target_database,
                        &options.target_schema,
                        &options.target_table,
                        &options.columns,
                        &options.key_columns,
                        target_database_type,
                        fetch_batch_size,
                        row_budget,
                        target_row_count,
                    )
                )?;
                let source_truncated = source_row_count > row_budget as u64;
                let target_truncated = target_row_count > row_budget as u64;
                (src, tgt, 1.0, "full_compare".to_string(), source_truncated, target_truncated)
            }
            DegradationLevel::Sample => {
                let (src, tgt) = tokio::try_join!(
                    fetch_sampled_compare_rows(
                        state,
                        &options.source_connection_id,
                        &options.source_database,
                        &options.source_schema,
                        &options.source_table,
                        &source_column_names,
                        &source_key_columns,
                        source_database_type,
                        &sampling_strategy,
                        threshold.sample_size,
                    ),
                    fetch_sampled_compare_rows(
                        state,
                        &options.target_connection_id,
                        &options.target_database,
                        &options.target_schema,
                        &options.target_table,
                        &options.columns,
                        &options.key_columns,
                        target_database_type,
                        &sampling_strategy,
                        threshold.sample_size,
                    )
                )?;
                // Pair sampled rows on the same keys the comparison will use, so a
                // numeric key encoded differently on the two sides is not dropped.
                let column_indexes = column_index_map(&options.columns);
                let sample_numeric_columns =
                    numeric_column_flags(&options.columns, &src.column_types, &tgt.column_types);
                let strict = options.value_comparison == ValueComparison::Strict;
                let pairing_key = |row: &Vec<Value>| {
                    if strict {
                        key_for_row(row, &options.key_columns, &column_indexes)
                    } else {
                        let projected =
                            project_rows(&options.columns, &sample_numeric_columns, std::slice::from_ref(row));
                        let projected_row = projected.first().cloned().unwrap_or_default();
                        key_for_row(&projected_row, &options.key_columns, &column_indexes)
                    }
                };
                let (src_rows, tgt_rows) = retain_shared_sample_rows_by_key(src.rows, tgt.rows, pairing_key);
                let max_count = source_row_count.max(target_row_count);
                let sample_rate = if max_count > 0 { threshold.sample_size as f64 / max_count as f64 } else { 1.0 };
                let method = "paired_key_sample".to_string();
                let source_truncated = source_row_count > src_rows.len() as u64;
                let target_truncated = target_row_count > tgt_rows.len() as u64;
                (
                    FetchedCompareRows { rows: src_rows, column_types: src.column_types },
                    FetchedCompareRows { rows: tgt_rows, column_types: tgt.column_types },
                    sample_rate.min(1.0),
                    method,
                    source_truncated,
                    target_truncated,
                )
            }
            DegradationLevel::SkipWithRisk => (
                FetchedCompareRows::default(),
                FetchedCompareRows::default(),
                0.0,
                "skipped".to_string(),
                source_row_count > 0,
                target_row_count > 0,
            ),
        };

    let source_column_types = source_fetched.column_types;
    let target_column_types = target_fetched.column_types;
    let source_rows = source_fetched.rows;
    let target_rows = target_fetched.rows;
    let strict = options.value_comparison == ValueComparison::Strict;
    let numeric_columns = numeric_column_flags(&options.columns, &source_column_types, &target_column_types);
    // Checksums must judge the same shape the diff judges, otherwise a normalized
    // compare can report "identical" while the checksum says the tables differ.
    let (source_projected, target_projected) = if strict {
        (None, None)
    } else {
        (
            Some(project_rows(&options.columns, &numeric_columns, &source_rows)),
            Some(project_rows(&options.columns, &numeric_columns, &target_rows)),
        )
    };

    let target_columns = get_columns_core(
        state,
        &options.target_connection_id,
        &options.target_database,
        &options.target_schema,
        &options.target_table,
    )
    .await?;
    let column_info = target_columns.into_iter().map(data_grid_column_info).collect::<Vec<_>>();
    let sync_blocked_by_rowversion =
        has_rowversion_sync_key(Some(target_database_type), &options.key_columns, &column_info);
    let sync_eligible = matches!(degradation_level, DegradationLevel::Full)
        && !source_truncated
        && !target_truncated
        && !sync_blocked_by_rowversion;

    // Checksums must judge the same scope the diff judges: an ignored column's value
    // difference is tolerated by the diff, so it cannot flip the checksum verdict.
    let ignored_set = resolve_ignored_columns(&options.columns, &options.ignored_columns, &options.key_columns);
    let checksum_columns =
        options.columns.iter().filter(|column| !ignored_set.contains(column.as_str())).cloned().collect::<Vec<_>>();

    let source_checksums = if enable_checksum && !source_rows.is_empty() {
        let checksum_rows = source_projected.as_deref().unwrap_or(&source_rows);
        Some(compute_column_checksums(&options.columns, &checksum_columns, checksum_rows))
    } else {
        None
    };
    let target_checksums = if enable_checksum && !target_rows.is_empty() {
        let checksum_rows = target_projected.as_deref().unwrap_or(&target_rows);
        Some(compute_column_checksums(&options.columns, &checksum_columns, checksum_rows))
    } else {
        None
    };

    let row_count_match = source_row_count == target_row_count;
    let confidence_score =
        compute_confidence(sampling_rate, &degradation_level, row_count_match, source_row_count, target_row_count);

    let preparation = prepare_data_compare(DataComparePreparationOptions {
        table_name: options.target_table,
        schema: Some(options.target_schema),
        columns: options.columns,
        key_columns: options.key_columns,
        ignored_columns: options.ignored_columns,
        value_comparison: options.value_comparison,
        source_column_types,
        target_column_types,
        column_info,
        source_rows,
        target_rows,
        database_type: Some(target_database_type),
    })?;

    let (sync_statements, sync_sql) =
        if sync_eligible { (preparation.sync_statements, preparation.sync_sql) } else { (Vec::new(), String::new()) };

    Ok(DataCompareFromTablesPreparation {
        result: preparation.result,
        sync_statements,
        sync_sql,
        pre_sync_statements: Vec::new(),
        source_row_count,
        target_row_count,
        source_truncated,
        target_truncated,
        row_budget,
        sync_eligible,
        sync_blocked_by_rowversion,
        target_column_info: None,
        degradation_level: Some(degradation_level.to_string()),
        sampling_rate: Some(sampling_rate),
        confidence_score: Some(confidence_score),
        verification_method: Some(verification_method),
        source_checksums,
        target_checksums,
    })
}

pub async fn prepare_data_compare_missing_target(
    state: &AppState,
    mut options: DataCompareMissingTargetOptions,
) -> Result<DataCompareFromTablesPreparation, String> {
    let source_database_type = connection_database_type(state, &options.source_connection_id).await?;
    let target_database_type = connection_database_type(state, &options.target_connection_id).await?;
    ensure_data_compare_supported(source_database_type, "source")?;
    ensure_data_compare_supported(target_database_type, "target")?;
    options.source_schema = compare_table_schema(source_database_type, &options.source_database, options.source_schema);
    options.target_schema = compare_table_schema(target_database_type, &options.target_database, options.target_schema);
    let fetch_batch_size = options.fetch_batch_size.unwrap_or(DEFAULT_FETCH_BATCH_SIZE).max(1);
    let source_columns = get_columns_core(
        state,
        &options.source_connection_id,
        &options.source_database,
        &options.source_schema,
        &options.source_table,
    )
    .await?;
    let column_names = source_columns.iter().map(|column| column.name.clone()).collect::<Vec<_>>();

    let source_count_sql =
        build_count_table_sql(Some(source_database_type), Some(&options.source_schema), &options.source_table);
    let source_count_result = execute_sql_statement_with_options(
        state,
        &options.source_connection_id,
        &options.source_database,
        &source_count_sql,
        Some(&options.source_schema),
        None,
        compare_query_options(state, &options.source_connection_id, Some(1)).await,
    )
    .await?;
    let source_row_count = first_count(&source_count_result.rows)?;
    // A table that only exists on the source side has no count to compare against, but the
    // sync plan still embeds one statement per row: reading the whole table freezes the
    // client on large tables, so the plan covers at most one full-compare budget of rows.
    let threshold = options.degradation_threshold.clone().unwrap_or_default();
    let row_budget = threshold.full_compare_max_rows.max(1) as usize;
    let source_rows = fetch_compare_rows(
        state,
        &options.source_connection_id,
        &options.source_database,
        &options.source_schema,
        &options.source_table,
        &column_names,
        &options.key_columns,
        source_database_type,
        fetch_batch_size,
        row_budget,
        source_row_count,
    )
    .await?;
    let source_truncated = source_row_count > row_budget as u64;
    let result = missing_target_diff(&column_names, &options.key_columns, source_rows.rows);
    let mut pre_sync_statements = Vec::new();
    pre_sync_statements.push(format!(
        "{};",
        generate_create_table_ddl(
            &source_columns,
            &options.target_table,
            &options.source_schema,
            &options.target_schema,
            &target_database_type,
            &source_database_type,
            None,
            None,
        )
    ));
    pre_sync_statements.extend(
        generate_comment_ddl(
            &source_columns,
            &options.target_table,
            &options.target_schema,
            &target_database_type,
            None,
        )
        .into_iter()
        .map(|statement| format!("{statement};")),
    );

    // The new table's SQL Server types govern insertability and key safety. A source
    // temporal TIMESTAMP can become DATETIME2, while SQL Server TIMESTAMP is ROWVERSION.
    let column_info = source_columns
        .into_iter()
        .map(|column| {
            let target_data_type = (target_database_type == DatabaseType::SqlServer).then(|| {
                postgres_column_type_sql(
                    &column,
                    &options.source_schema,
                    &options.target_schema,
                    &source_database_type,
                    &target_database_type,
                )
            });
            let mut info = data_grid_column_info(column);
            if let Some(data_type) = target_data_type {
                info.data_type = data_type;
            }
            info
        })
        .collect::<Vec<_>>();
    let sync_blocked_by_rowversion =
        has_rowversion_sync_key(Some(target_database_type), &options.key_columns, &column_info);
    let sync_eligible = !source_truncated && !sync_blocked_by_rowversion;
    let sync_plan = build_data_compare_sync_plan_from_refs(&[DataCompareSyncPlanTableRef {
        table_name: &options.target_table,
        schema: Some(&options.target_schema),
        columns: &column_names,
        key_columns: &options.key_columns,
        column_info: &column_info,
        diff: &result,
        database_type: Some(target_database_type),
        pre_sync_statements: &pre_sync_statements,
    }]);

    Ok(DataCompareFromTablesPreparation {
        result,
        sync_statements: if sync_eligible { sync_plan.sync_statements } else { Vec::new() },
        sync_sql: if sync_eligible { sync_plan.sync_sql } else { String::new() },
        pre_sync_statements,
        source_row_count,
        target_row_count: 0,
        source_truncated,
        target_truncated: false,
        row_budget,
        sync_eligible,
        sync_blocked_by_rowversion,
        target_column_info: (target_database_type == DatabaseType::SqlServer).then_some(column_info),
        degradation_level: Some(should_degrade(source_row_count, 0, &threshold).to_string()),
        sampling_rate: Some(if source_truncated { row_budget as f64 / source_row_count.max(1) as f64 } else { 1.0 }),
        confidence_score: Some(if source_truncated { 0.5 } else { 1.0 }),
        verification_method: Some(
            if source_truncated { "missing_target_prefix" } else { "missing_target_full" }.to_string(),
        ),
        source_checksums: None,
        target_checksums: None,
    })
}

pub fn build_data_compare_sync_plan(options: DataCompareSyncPlanOptions) -> DataCompareSyncPlan {
    let tables = options
        .tables
        .iter()
        .filter(|table| table.sync_eligible)
        .map(|table| DataCompareSyncPlanTableRef {
            table_name: &table.table_name,
            schema: table.schema.as_deref(),
            columns: &table.columns,
            key_columns: &table.key_columns,
            column_info: &table.column_info,
            diff: &table.diff,
            database_type: table.database_type,
            pre_sync_statements: &table.pre_sync_statements,
        })
        .collect::<Vec<_>>();
    build_data_compare_sync_plan_from_refs(&tables)
}

#[derive(Debug, Clone, Copy)]
struct DataCompareSyncPlanTableRef<'a> {
    table_name: &'a str,
    schema: Option<&'a str>,
    columns: &'a [String],
    key_columns: &'a [String],
    column_info: &'a [DataGridColumnInfo],
    diff: &'a DataCompareResult,
    database_type: Option<DatabaseType>,
    pre_sync_statements: &'a [String],
}

fn build_data_compare_sync_plan_from_refs(tables: &[DataCompareSyncPlanTableRef<'_>]) -> DataCompareSyncPlan {
    let mut sync_statements = Vec::new();
    let mut insert_count = 0;
    let mut update_count = 0;
    let mut delete_count = 0;

    for table in tables {
        if has_rowversion_sync_key(table.database_type, table.key_columns, table.column_info) {
            continue;
        }
        insert_count += table.diff.added.len();
        update_count += table
            .diff
            .modified
            .iter()
            .filter(|row| has_writable_changes(table.database_type, row, table.column_info))
            .count();
        delete_count += table.diff.removed.len();
        sync_statements.extend(table.pre_sync_statements.iter().cloned());
        sync_statements.extend(generate_data_sync_statements(&GenerateDataSyncSqlOptions {
            table_name: table.table_name,
            schema: table.schema,
            columns: table.columns,
            key_columns: table.key_columns,
            column_info: table.column_info,
            diff: table.diff,
            database_type: table.database_type,
        }));
    }

    let statement_count = sync_statements.len();
    let sync_sql = sync_statements.join("\n");
    DataCompareSyncPlan { insert_count, update_count, delete_count, statement_count, sync_statements, sync_sql }
}

fn missing_target_diff(columns: &[String], key_columns: &[String], source_rows: Vec<Vec<Value>>) -> DataCompareResult {
    let added = source_rows
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let values = row_object_owned(columns, row);
            let key = if key_columns.is_empty() { index.to_string() } else { key_for(&values, key_columns) };
            DataCompareRow { key, key_values: key_values(&values, key_columns), values }
        })
        .collect();

    DataCompareResult {
        added,
        removed: Vec::new(),
        modified: Vec::new(),
        ignored_only_count: 0,
        representation_only_count: 0,
    }
}

pub fn compare_data_rows(options: CompareDataRowsOptions) -> Result<DataCompareResult, String> {
    compare_data_rows_with_semantics(options, &CompareSemantics::default())
}

/// Compares two row sets under the given comparison semantics.
///
/// `Strict` keeps the historical behaviour: values are compared by their raw JSON
/// representation and keys are built from raw values. `Normalized` compares (and
/// keys) numeric columns by their canonical decimal projection, so the same logical
/// number matches regardless of which driver encoded it. Either way, both the raw
/// and the projected rows are kept: the diff payload always reports raw values, and
/// a "representation-only" difference is detected by comparing the projections.
pub fn compare_data_rows_with_semantics(
    options: CompareDataRowsOptions,
    semantics: &CompareSemantics,
) -> Result<DataCompareResult, String> {
    if options.key_columns.is_empty() {
        return Err("At least one key column is required for data comparison".to_string());
    }

    let column_indexes = column_index_map(&options.columns);
    let numeric_columns =
        numeric_column_flags(&options.columns, &semantics.source_column_types, &semantics.target_column_types);
    let source_projected = project_rows(&options.columns, &numeric_columns, &options.source_rows);
    let target_projected = project_rows(&options.columns, &numeric_columns, &options.target_rows);
    let strict = semantics.value_comparison == ValueComparison::Strict;

    // The current comparison shape decides row identity: strict pairs rows by their
    // raw key, normalized pairs them by the canonical projection of the key.
    let mut source = collect_compare_side(
        &options.columns,
        &options.key_columns,
        &column_indexes,
        strict,
        options.source_rows,
        source_projected,
        "source",
    )?;
    let mut target = collect_compare_side(
        &options.columns,
        &options.key_columns,
        &column_indexes,
        strict,
        options.target_rows,
        target_projected,
        "target",
    )?;

    let key_columns: HashSet<&str> = options.key_columns.iter().map(String::as_str).collect();
    let ignored_columns = resolve_ignored_columns(&options.columns, &options.ignored_columns, &options.key_columns);

    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut ignored_only_count = 0usize;
    let mut representation_only_count = 0usize;

    let compared: Vec<_> = options
        .columns
        .iter()
        .filter(|column| !key_columns.contains(column.as_str()))
        .map(|column| (column, column_indexes[column.as_str()], ignored_columns.contains(column)))
        .collect();

    // Consume matched rows as we go. Large text values can move into the diff
    // instead of remaining live in both input maps until the entire diff is built.
    for key in std::mem::take(&mut source.order) {
        let source_raw = source.raw.remove(&key).expect("source key should exist");
        let source_proj = source.projected.remove(&key).expect("source projection should exist");
        let Some(target_raw) = target.raw.remove(&key) else {
            added.push(DataCompareRow {
                key,
                key_values: key_values_for_row(&source_raw, &options.key_columns, &column_indexes),
                values: row_object_owned(&options.columns, source_raw),
            });
            continue;
        };
        let target_proj = target.projected.remove(&key).expect("target projection should exist");

        // A row whose differences all disappear under normalization is a
        // representation-only row. Counted in both modes: strict also reports it as
        // modified (with per-cell flags), normalized folds it into this counter.
        let raw_differs = options
            .columns
            .iter()
            .enumerate()
            .any(|(index, _)| row_value(&source_raw, index) != row_value(&target_raw, index));
        let projected_differs = options
            .columns
            .iter()
            .enumerate()
            .any(|(index, _)| row_value(&source_proj, index) != row_value(&target_proj, index));
        if raw_differs && !projected_differs {
            representation_only_count += 1;
        }

        let mut changes = Vec::new();
        let mut ignored_difference = false;
        for &(column, index, ignored) in &compared {
            // A change is judged on the shape the current mode compares: strict uses
            // the raw values, normalized uses the projected ones.
            let (source_value, target_value) = if strict {
                (row_value(&source_raw, index), row_value(&target_raw, index))
            } else {
                (row_value(&source_proj, index), row_value(&target_proj, index))
            };
            if source_value == target_value {
                continue;
            }
            if ignored {
                ignored_difference = true;
            } else {
                changes.push(DataCompareChangedCell {
                    column: column.clone(),
                    source: row_value(&source_raw, index).clone(),
                    target: row_value(&target_raw, index).clone(),
                    representation_only: strict && row_value(&source_proj, index) == row_value(&target_proj, index),
                });
            }
        }
        if !changes.is_empty() {
            modified.push(DataCompareModifiedRow {
                key,
                key_values: key_values_for_row(&source_raw, &options.key_columns, &column_indexes),
                source_values: row_object_owned(&options.columns, source_raw),
                target_values: row_object_owned(&options.columns, target_raw),
                changes,
            });
        } else if ignored_difference {
            ignored_only_count += 1;
        }
    }

    let mut removed = Vec::new();
    for key in std::mem::take(&mut target.order) {
        if let Some(target_raw) = target.raw.remove(&key) {
            removed.push(DataCompareRow {
                key,
                key_values: key_values_for_row(&target_raw, &options.key_columns, &column_indexes),
                values: row_object_owned(&options.columns, target_raw),
            });
        }
    }

    Ok(DataCompareResult { added, removed, modified, ignored_only_count, representation_only_count })
}

/// Resolves user-supplied ignored column names against the columns being compared.
/// Matching is case-insensitive so a cross-database compare tolerates case drift;
/// names matching no compared column are dropped (they may exist only on the source
/// side or nowhere); a name that is also a key column keeps its key role, because
/// locating rows must win over ignoring a column.
fn resolve_ignored_columns(columns: &[String], ignored_columns: &[String], key_columns: &[String]) -> HashSet<String> {
    if ignored_columns.is_empty() {
        return HashSet::new();
    }
    let key_set: HashSet<&str> = key_columns.iter().map(String::as_str).collect();
    columns
        .iter()
        .filter(|column| !key_set.contains(column.as_str()))
        .filter(|column| ignored_columns.iter().any(|name| name.eq_ignore_ascii_case(column)))
        .cloned()
        .collect()
}

/// Rows per page when a compare reads a table. Keyset paging keeps each page an index seek,
/// so larger pages mostly just save round trips.
const DEFAULT_FETCH_BATCH_SIZE: usize = 10_000;

/// Bound transient pages for wide tables. Never use the byte estimate as an
/// exhaustion signal: a complete comparison must still read the full row budget.
fn compare_page_size(requested: usize, columns: usize, previous_page: &[Vec<Value>]) -> usize {
    let width = if previous_page.is_empty() {
        columns.saturating_mul(std::mem::size_of::<Value>())
    } else {
        let estimated_bytes = previous_page.iter().map(|row| super::row_payload_bytes(row)).sum::<usize>();
        log::debug!("data compare page rows={} estimated_bytes={estimated_bytes}", previous_page.len());
        estimated_bytes.div_ceil(previous_page.len())
    };
    requested.min(super::ROW_BATCH_TARGET_BYTES / width.max(1)).max(1)
}

static NULL_VALUE: Value = Value::Null;

type CompareRowValues = Vec<Value>;
type CompareRowMap = HashMap<String, CompareRowValues>;

fn column_index_map(columns: &[String]) -> HashMap<&str, usize> {
    let mut indexes = HashMap::with_capacity(columns.len());
    for (index, column) in columns.iter().enumerate() {
        indexes.insert(column.as_str(), index);
    }
    indexes
}

/// One side of a compare with both representations kept:
/// `raw` is what the driver produced (shown in the UI and used for sync SQL),
/// `projected` is the current comparison shape (identical to `raw` for strict
/// rows, canonicalized for numeric columns in normalized rows).
struct CompareSide {
    raw: CompareRowMap,
    projected: CompareRowMap,
    order: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
fn collect_compare_side(
    columns: &[String],
    key_columns: &[String],
    column_indexes: &HashMap<&str, usize>,
    strict: bool,
    raw_rows: Vec<Vec<Value>>,
    projected_rows: Vec<Vec<Value>>,
    label: &str,
) -> Result<CompareSide, String> {
    let mut raw = HashMap::with_capacity(raw_rows.len());
    let mut projected = HashMap::with_capacity(raw_rows.len());
    let mut order = Vec::with_capacity(raw_rows.len());

    for (raw_row, projected_row) in raw_rows.into_iter().zip(projected_rows) {
        // Strict pairs rows by their raw key, normalized by the projection's key.
        let key = key_for_row(if strict { &raw_row } else { &projected_row }, key_columns, column_indexes);
        use std::collections::hash_map::Entry;
        match raw.entry(key.clone()) {
            Entry::Vacant(entry) => {
                entry.insert(normalize_row_len(raw_row, columns.len()));
            }
            Entry::Occupied(entry) => return Err(duplicate_key_error(label, key_columns, entry.key())),
        }
        order.push(key.clone());
        projected.insert(key, normalize_row_len(projected_row, columns.len()));
    }

    Ok(CompareSide { raw, projected, order })
}

/// Marks the columns that must be compared numerically.
///
/// A column is numeric when at least one side reports a numeric database type;
/// unknown types (missing/shorter type vectors) keep the strict, representation-based
/// comparison so a driver that cannot report types never silently changes verdicts.
fn numeric_column_flags(columns: &[String], source_types: &[String], target_types: &[String]) -> Vec<bool> {
    (0..columns.len())
        .map(|index| {
            let numeric = |types: &[String]| types.get(index).is_some_and(|data_type| is_numeric_type(data_type));
            numeric(source_types) || numeric(target_types)
        })
        .collect()
}

/// Canonical decimal form: `(-1)^negative * digits * 10^exponent`.
///
/// `digits` has no leading or trailing zeros (and `"0"` for zero), so numerically
/// equal values produce the same triple: `1504`, `1504.00`, `1.504e3` and `"1504"`
/// all canonicalize to `4 digits 1504e0`. Equality is therefore exact decimal
/// comparison with no f64 round-trip and no epsilon.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CanonicalNumber {
    negative: bool,
    digits: String,
    exponent: i64,
}

impl CanonicalNumber {
    fn parse(text: &str) -> Option<Self> {
        // Numeric cells never carry surrounding whitespace; rejecting it keeps a
        // padded string from silently equaling a number.
        if text.is_empty() || text.trim() != text {
            return None;
        }
        let bytes = text.as_bytes();
        let mut index = 0usize;
        let mut negative = false;
        match bytes[0] {
            b'+' => index = 1,
            b'-' => {
                negative = true;
                index = 1;
            }
            _ => {}
        }

        let mut digits = String::new();
        let mut fraction_len: i64 = 0;
        let mut seen_point = false;
        while index < bytes.len() {
            match bytes[index] {
                b'0'..=b'9' => {
                    digits.push(bytes[index] as char);
                    if seen_point {
                        fraction_len += 1;
                    }
                    index += 1;
                }
                b'.' if !seen_point => {
                    seen_point = true;
                    index += 1;
                }
                _ => break,
            }
        }
        if digits.is_empty() {
            return None;
        }

        let mut exponent: i64 = 0;
        if index < bytes.len() {
            if !matches!(bytes[index], b'e' | b'E') {
                return None;
            }
            index += 1;
            let mut exponent_negative = false;
            if index < bytes.len() {
                match bytes[index] {
                    b'+' => index += 1,
                    b'-' => {
                        exponent_negative = true;
                        index += 1;
                    }
                    _ => {}
                }
            }
            let exponent_start = index;
            let mut exponent_value: i64 = 0;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                exponent_value = exponent_value.checked_mul(10)?.checked_add(i64::from(bytes[index] - b'0'))?;
                index += 1;
            }
            if index == exponent_start || index != bytes.len() {
                return None;
            }
            exponent = if exponent_negative { -exponent_value } else { exponent_value };
        }
        exponent = exponent.checked_sub(fraction_len)?;

        let significant = digits.trim_start_matches('0');
        if significant.is_empty() {
            return Some(CanonicalNumber { negative: false, digits: "0".to_string(), exponent: 0 });
        }
        let without_trailing_zeros = significant.trim_end_matches('0');
        let trailing = significant.len() - without_trailing_zeros.len();
        exponent = exponent.checked_add(i64::try_from(trailing).ok()?)?;
        Some(CanonicalNumber { negative, digits: without_trailing_zeros.to_string(), exponent })
    }

    fn to_text(&self) -> String {
        format!("{}{}e{}", if self.negative { "-" } else { "" }, self.digits, self.exponent)
    }
}

fn canonical_number_text(value: &Value) -> Option<String> {
    let text = match value {
        // `arbitrary_precision` is enabled for this crate, so `to_string` yields the
        // raw numeric text the driver produced (e.g. "1504" or "1504.00").
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        _ => return None,
    };
    CanonicalNumber::parse(&text).map(|number| number.to_text())
}

fn project_value(value: &Value, numeric_column: bool) -> Value {
    if !numeric_column {
        return value.clone();
    }
    match canonical_number_text(value) {
        Some(canonical) => Value::String(canonical),
        // A declared numeric column holding something unparseable keeps its raw
        // value, so the difference is still reported instead of being hidden.
        None => value.clone(),
    }
}

fn project_rows(columns: &[String], numeric_columns: &[bool], rows: &[Vec<Value>]) -> Vec<Vec<Value>> {
    rows.iter()
        .map(|row| {
            (0..columns.len())
                .map(|index| project_value(row_value(row, index), numeric_columns.get(index).copied().unwrap_or(false)))
                .collect()
        })
        .collect()
}

/// Formats a duplicate-key error so the user can tell which side (source or
/// target) failed, which columns make up the key and which key value repeated.
///
/// Single-column keys render as `Duplicate source key for column(s) [id]: "1"`;
/// composite keys render as `Duplicate target key for column(s) [a, b]: ["1", "2"]`.
fn duplicate_key_error(label: &str, key_columns: &[String], key: &str) -> String {
    let columns = key_columns.join(", ");
    let key_display = if key_columns.len() > 1 {
        let values = key.split('\u{001f}').collect::<Vec<_>>();
        format!("[{}]", values.join(", "))
    } else {
        key.to_string()
    };
    format!("Duplicate {label} key for column(s) [{columns}]: {key_display}")
}

#[derive(Debug, Clone, Copy)]
struct GenerateDataSyncSqlOptions<'a> {
    table_name: &'a str,
    schema: Option<&'a str>,
    columns: &'a [String],
    key_columns: &'a [String],
    column_info: &'a [DataGridColumnInfo],
    diff: &'a DataCompareResult,
    database_type: Option<DatabaseType>,
}

fn row_object_owned(columns: &[String], row: Vec<Value>) -> HashMap<String, Value> {
    let mut values = HashMap::with_capacity(columns.len());
    let mut row_values = row.into_iter();
    for column in columns {
        values.insert(column.clone(), row_values.next().unwrap_or(Value::Null));
    }
    values
}

fn key_for(row: &HashMap<String, Value>, key_columns: &[String]) -> String {
    key_columns.iter().map(|column| json_stringify(&value_for(row, column))).collect::<Vec<_>>().join("\u{001f}")
}

fn key_for_row(row: &[Value], key_columns: &[String], column_indexes: &HashMap<&str, usize>) -> String {
    key_columns
        .iter()
        .map(|column| {
            column_indexes
                .get(column.as_str())
                .map(|index| json_stringify(row_value(row, *index)))
                .unwrap_or_else(|| json_stringify(&NULL_VALUE))
        })
        .collect::<Vec<_>>()
        .join("\u{001f}")
}

fn key_values(row: &HashMap<String, Value>, key_columns: &[String]) -> HashMap<String, Value> {
    key_columns.iter().map(|column| (column.clone(), value_for(row, column))).collect()
}

fn key_values_for_row(
    row: &[Value],
    key_columns: &[String],
    column_indexes: &HashMap<&str, usize>,
) -> HashMap<String, Value> {
    key_columns
        .iter()
        .map(|column| {
            let value =
                column_indexes.get(column.as_str()).map(|index| row_value(row, *index).clone()).unwrap_or(Value::Null);
            (column.clone(), value)
        })
        .collect()
}

fn value_for(row: &HashMap<String, Value>, column: &str) -> Value {
    row.get(column).cloned().unwrap_or(Value::Null)
}

fn row_value(row: &[Value], index: usize) -> &Value {
    row.get(index).unwrap_or(&NULL_VALUE)
}

fn normalize_row_len(mut row: Vec<Value>, column_len: usize) -> Vec<Value> {
    if row.len() < column_len {
        row.resize(column_len, Value::Null);
    }
    row
}

fn json_stringify(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

fn generate_data_sync_statements(options: &GenerateDataSyncSqlOptions<'_>) -> Vec<String> {
    let table = qualified_table_name(options.database_type, options.schema, options.table_name);
    let column_info = options.column_info;
    let added = generate_insert_sync_statements(options, &table, column_info);
    let sequence_resets = generate_sequence_reset_statements(options, &table, column_info);
    let modified = generate_update_sync_statements(options, &table, column_info);
    let removed = generate_delete_sync_statements(options, &table, column_info);

    let mut statements = Vec::with_capacity(added.len() + sequence_resets.len() + modified.len() + removed.len());
    statements.extend(added);
    statements.extend(sequence_resets);
    statements.extend(modified);
    statements.extend(removed);
    statements
}

/// Rows that share one `INSERT … VALUES (…), (…), …` statement.
///
/// Oracle-family servers take a single row per `INSERT … VALUES`, so the MySQL
/// and PostgreSQL multi-row list is a syntax error there (#15442 reports
/// `ORA-00933: SQL command not properly ended`); those dialects get one
/// statement per added row instead.
fn sync_insert_batch_size(database_type: Option<DatabaseType>) -> usize {
    if database_type.is_some_and(uses_single_row_insert_statements) {
        1
    } else {
        DATA_SYNC_INSERT_BATCH_SIZE
    }
}

fn generate_insert_sync_statements(
    options: &GenerateDataSyncSqlOptions<'_>,
    table: &str,
    column_info: &[DataGridColumnInfo],
) -> Vec<String> {
    let writable_columns = options
        .columns
        .iter()
        .filter(|column| is_writable_sync_column(options.database_type, column_info, column))
        .collect::<Vec<_>>();
    let columns = writable_columns
        .iter()
        .map(|column| quote_table_identifier(options.database_type, column))
        .collect::<Vec<_>>()
        .join(", ");
    if writable_columns.is_empty() {
        return options.diff.added.par_iter().map(|_| format!("INSERT INTO {table} DEFAULT VALUES;")).collect();
    }
    let writes_identity = |is_identity: fn(Option<&str>) -> bool| {
        writable_columns
            .iter()
            .any(|column| is_identity(column_info_for(column_info, column).and_then(|info| info.extra.as_deref())))
    };
    // SQL Server rejects explicit identity values (error 544) unless IDENTITY_INSERT is on.
    // The wrapper stays inside each statement so a per-statement retry keeps it.
    let sqlserver_identity_insert =
        options.database_type == Some(DatabaseType::SqlServer) && writes_identity(is_identity_column_extra);
    // PostgreSQL and KingbaseES reject explicit values for GENERATED ALWAYS
    // identity columns without an override.
    let overriding = if matches!(options.database_type, Some(DatabaseType::Postgres | DatabaseType::Kingbase))
        && writes_identity(is_postgres_generated_always_identity_extra)
    {
        " OVERRIDING SYSTEM VALUE"
    } else {
        ""
    };
    options
        .diff
        .added
        .par_chunks(sync_insert_batch_size(options.database_type))
        .map(|chunk| {
            let values = chunk
                .iter()
                .map(|row| {
                    let row_values = writable_columns
                        .iter()
                        .map(|column| {
                            format_grid_sql_literal(
                                row.values.get(*column).unwrap_or(&Value::Null),
                                options.database_type,
                                column_info_for(column_info, column),
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("({row_values})")
                })
                .collect::<Vec<_>>()
                .join(", ");
            let insert = format!("INSERT INTO {table} ({columns}){overriding} VALUES {values};");
            if sqlserver_identity_insert {
                wrap_dameng_identity_insert_sql_for_table(&insert, table)
            } else {
                insert
            }
        })
        .collect()
}

/// Explicit inserts into serial/identity columns do not advance PostgreSQL or
/// KingbaseES sequences, so the next default value can collide with a synchronized
/// row. Move each sequence past the column's current maximum once the inserts have
/// run.
///
/// PostgreSQL keeps its existing `setval` shape (like pg_dump it can also move a
/// sequence backward when it sits above the table maximum). KingbaseES uses the
/// forward-only `DO` block from `transfer.rs` instead, so a sequence that is already
/// ahead of the synchronized rows is never rolled back.
fn generate_sequence_reset_statements(
    options: &GenerateDataSyncSqlOptions<'_>,
    table: &str,
    column_info: &[DataGridColumnInfo],
) -> Vec<String> {
    let database_type = match options.database_type {
        Some(database_type @ (DatabaseType::Postgres | DatabaseType::Kingbase)) if !options.diff.added.is_empty() => {
            database_type
        }
        _ => return Vec::new(),
    };
    options
        .columns
        .iter()
        .filter(|column| is_postgres_sequence_backed_column(column_info_for(column_info, column)))
        .map(|column| {
            let statement = if database_type == DatabaseType::Kingbase {
                kingbase_sequence_sync_statement(table, column)
            } else {
                postgres_sequence_sync_statement(table, column)
            };
            format!("{statement};")
        })
        .collect()
}

fn is_postgres_sequence_backed_column(column_info: Option<&DataGridColumnInfo>) -> bool {
    let Some(column_info) = column_info else {
        return false;
    };
    let extra = column_info.extra.as_deref().unwrap_or("").trim().to_ascii_lowercase();
    let default = column_info.column_default.as_deref().unwrap_or("").trim_start().to_ascii_lowercase();
    extra.contains("identity") || extra.ends_with("serial") || default.starts_with("nextval(")
}

fn generate_update_sync_statements(
    options: &GenerateDataSyncSqlOptions<'_>,
    table: &str,
    column_info: &[DataGridColumnInfo],
) -> Vec<String> {
    let writable_rows = options
        .diff
        .modified
        .iter()
        .filter(|row| has_writable_changes(options.database_type, row, column_info))
        .collect::<Vec<_>>();
    writable_rows
        .par_chunks(DATA_SYNC_CONDITION_BATCH_SIZE)
        .flat_map_iter(|chunk| {
            if chunk.len() == 1 {
                return vec![generate_single_update_statement(options, table, column_info, chunk[0])];
            }
            let changed_columns = options
                .columns
                .iter()
                .filter(|column| is_writable_sync_column(options.database_type, column_info, column))
                .filter(|column| chunk.iter().any(|row| row.changes.iter().any(|change| change.column == **column)))
                .collect::<Vec<_>>();
            if changed_columns.is_empty() {
                return Vec::new();
            }
            let assignments = changed_columns
                .iter()
                .map(|column| {
                    let quoted_column = quote_table_identifier(options.database_type, column);
                    let cases = chunk
                        .iter()
                        .filter_map(|row| {
                            let change = row.changes.iter().find(|change| change.column == **column)?;
                            Some(format!(
                                "WHEN {} THEN {}",
                                where_by_key(&row.key_values, options.key_columns, options.database_type, column_info),
                                format_grid_sql_literal(
                                    &change.source,
                                    options.database_type,
                                    column_info_for(column_info, column),
                                )
                            ))
                        })
                        .collect::<Vec<_>>()
                        .join(" ");
                    format!("{quoted_column} = CASE {cases} ELSE {quoted_column} END")
                })
                .collect::<Vec<_>>()
                .join(", ");
            let where_clause = chunk
                .iter()
                .map(|row| {
                    format!(
                        "({})",
                        where_by_key(&row.key_values, options.key_columns, options.database_type, column_info)
                    )
                })
                .collect::<Vec<_>>()
                .join(" OR ");
            vec![format!("UPDATE {table} SET {assignments} WHERE {where_clause};")]
        })
        .collect()
}

fn generate_single_update_statement(
    options: &GenerateDataSyncSqlOptions<'_>,
    table: &str,
    column_info: &[DataGridColumnInfo],
    row: &DataCompareModifiedRow,
) -> String {
    let assignments = row
        .changes
        .iter()
        .filter(|change| is_writable_sync_column(options.database_type, column_info, &change.column))
        .map(|change| {
            format!(
                "{} = {}",
                quote_table_identifier(options.database_type, &change.column),
                format_grid_sql_literal(
                    &change.source,
                    options.database_type,
                    column_info_for(column_info, &change.column),
                )
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "UPDATE {table} SET {assignments} WHERE {};",
        where_by_key(&row.key_values, options.key_columns, options.database_type, column_info)
    )
}

fn generate_delete_sync_statements(
    options: &GenerateDataSyncSqlOptions<'_>,
    table: &str,
    column_info: &[DataGridColumnInfo],
) -> Vec<String> {
    options
        .diff
        .removed
        .par_chunks(DATA_SYNC_CONDITION_BATCH_SIZE)
        .map(|chunk| {
            if chunk.len() == 1 {
                return format!(
                    "DELETE FROM {table} WHERE {};",
                    where_by_key(&chunk[0].key_values, options.key_columns, options.database_type, column_info)
                );
            }
            let where_clause = chunk
                .iter()
                .map(|row| {
                    format!(
                        "({})",
                        where_by_key(&row.key_values, options.key_columns, options.database_type, column_info)
                    )
                })
                .collect::<Vec<_>>()
                .join(" OR ");
            format!("DELETE FROM {table} WHERE {where_clause};")
        })
        .collect()
}

async fn connection_database_type(state: &AppState, connection_id: &str) -> Result<DatabaseType, String> {
    state
        .configs
        .read()
        .await
        .get(connection_id)
        .map(super::table_read_dialect)
        .ok_or_else(|| format!("Connection config not found: {connection_id}"))
}

fn ensure_data_compare_supported(database_type: DatabaseType, endpoint: &str) -> Result<(), String> {
    if dbx_types::database_manifest::supports_compare_mode(
        &database_type,
        dbx_types::database_manifest::DatabaseCompareMode::Data,
    ) {
        return Ok(());
    }
    Err(format!("{endpoint} database {} does not support data comparison", database_type.as_str()))
}

fn first_count(rows: &[Vec<Value>]) -> Result<u64, String> {
    let value = rows.first().and_then(|row| row.first()).ok_or_else(|| "COUNT query returned no rows".to_string())?;
    match value {
        Value::Number(number) => {
            number.as_u64().or_else(|| number.as_i64().and_then(|value| u64::try_from(value).ok()))
        }
        Value::String(text) => text.parse::<u64>().ok(),
        _ => None,
    }
    .ok_or_else(|| format!("COUNT query returned non-numeric value: {value}"))
}

/// Data compare matches columns case-insensitively across databases that store
/// identifiers with different case conventions (e.g. SQL Server keeps the created
/// case while Oracle stores upper case). `columns` carries target-side names, so
/// the source side is queried with its own names in the same positional order.
fn aligned_source_column_names(columns: &[String], source_columns: Option<&Vec<String>>) -> Vec<String> {
    match source_columns {
        Some(source_columns) if source_columns.len() == columns.len() => source_columns.clone(),
        _ => columns.to_vec(),
    }
}

fn aligned_source_key_columns(columns: &[String], source_columns: &[String], key_columns: &[String]) -> Vec<String> {
    key_columns
        .iter()
        .map(|key| match columns.iter().position(|column| column == key) {
            Some(index) => source_columns[index].clone(),
            None => key.clone(),
        })
        .collect()
}

fn build_data_compare_select_sql(
    database_type: DatabaseType,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    row_limit: usize,
    offset: usize,
) -> String {
    let table = if database_type == DatabaseType::Iris {
        table_data_qualified_table_name(Some(database_type), Some(schema), table_name, None)
    } else {
        qualified_table_name(Some(database_type), Some(schema), table_name)
    };
    let quote_column = |column: &str| {
        if database_type == DatabaseType::Iris {
            quote_iris_identifier(column, None)
        } else {
            quote_table_identifier(Some(database_type), column)
        }
    };
    let select_columns = if columns.is_empty() {
        "*".to_string()
    } else {
        columns.iter().map(|column| quote_column(column)).collect::<Vec<_>>().join(", ")
    };
    let order_by = if key_columns.is_empty() {
        String::new()
    } else {
        format!(
            " ORDER BY {}",
            key_columns.iter().map(|column| format!("{} ASC", quote_column(column))).collect::<Vec<_>>().join(", ")
        )
    };
    let order_expression = if key_columns.is_empty() {
        "(SELECT NULL)".to_string()
    } else {
        key_columns.iter().map(|column| format!("{} ASC", quote_column(column))).collect::<Vec<_>>().join(", ")
    };

    match pagination_strategy(Some(database_type), PaginationContext::BoundedRead) {
        TablePaginationStrategy::Db2FetchFirst | TablePaginationStrategy::FetchFirst => {
            let offset_sql = if offset > 0 { format!(" OFFSET {offset} ROWS") } else { String::new() };
            format!("SELECT {select_columns} FROM {table}{order_by}{offset_sql} FETCH FIRST {row_limit} ROWS ONLY")
        }
        // Trino/PrestoDB clause order: `OFFSET` precedes the row limit, and
        // `FETCH FIRST` is missing from PrestoDB releases older than 0.280
        // (#16800).
        TablePaginationStrategy::OffsetLimit => {
            let offset_sql = if offset > 0 { format!(" OFFSET {offset}") } else { String::new() };
            format!("SELECT {select_columns} FROM {table}{order_by}{offset_sql} LIMIT {row_limit}")
        }
        TablePaginationStrategy::Rownum => build_rownum_data_compare_select_sql(
            database_type,
            &table,
            &select_columns,
            &order_by,
            columns,
            row_limit,
            offset,
        ),
        TablePaginationStrategy::SqlServerTop => {
            if offset == 0 {
                return format!(
                    "SELECT {} {select_columns} FROM {table}{order_by}",
                    sqlserver_select_top_clause(row_limit)
                );
            }
            let page_alias = quote_table_identifier(Some(DatabaseType::SqlServer), "dbx_page");
            let row_number_alias = quote_table_identifier(Some(DatabaseType::SqlServer), "__dbx_row_num");
            let end = offset + row_limit;
            format!(
                "WITH {page_alias} AS (SELECT {select_columns}, ROW_NUMBER() OVER (ORDER BY {order_expression}) AS {row_number_alias} FROM {table}) SELECT {select_columns} FROM {page_alias} WHERE {row_number_alias} > {offset} AND {row_number_alias} <= {end} ORDER BY {row_number_alias}"
            )
        }
        TablePaginationStrategy::TeradataTop => {
            if offset == 0 {
                return format!("SELECT TOP {row_limit} {select_columns} FROM {table}{order_by}");
            }
            // The window specification needs an ORDER BY. Compares select key columns
            // before paging, so `order_by` is normally ` ORDER BY ...`; `ORDER BY 1`
            // keeps the SQL valid if a keyless compare ever reaches this arm.
            let window = if order_by.is_empty() { "ORDER BY 1" } else { order_by.trim() };
            let end = offset + row_limit;
            format!(
                "SELECT * FROM (SELECT {select_columns}, ROW_NUMBER() OVER ({window}) AS \"__dbx_row_num\" FROM {table}) \"dbx_page\" WHERE \"__dbx_row_num\" > {offset} AND \"__dbx_row_num\" <= {end} ORDER BY \"__dbx_row_num\""
            )
        }
        TablePaginationStrategy::IrisTop => {
            build_iris_table_select_sql(&select_columns, &table, "", &order_by, row_limit, offset as u64)
        }
        TablePaginationStrategy::InformixFirst => {
            let row_limit_clause =
                if offset > 0 { format!("SKIP {offset} FIRST {row_limit}") } else { format!("FIRST {row_limit}") };
            format!("SELECT {row_limit_clause} {select_columns} FROM {table}{order_by}")
        }
        TablePaginationStrategy::FirebirdRows => {
            let rows = firebird_rows_clause(row_limit, offset);
            format!("SELECT {select_columns} FROM {table}{order_by} {rows}")
        }
        TablePaginationStrategy::AgentMaxRows => format!("SELECT {select_columns} FROM {table}{order_by};"),
        TablePaginationStrategy::Unbounded => format!("SELECT {select_columns} FROM {table}{order_by}"),
        TablePaginationStrategy::QuestDbLimit => {
            if offset > 0 {
                let upper_bound = offset + row_limit;
                format!("SELECT {select_columns} FROM {table}{order_by} LIMIT {offset}, {upper_bound}")
            } else {
                format!("SELECT {select_columns} FROM {table}{order_by} LIMIT {row_limit}")
            }
        }
        TablePaginationStrategy::LimitOffset => {
            let offset_sql = if offset > 0 { format!(" OFFSET {offset}") } else { String::new() };
            format!("SELECT {select_columns} FROM {table}{order_by} LIMIT {row_limit}{offset_sql};")
        }
    }
}

fn build_rownum_data_compare_select_sql(
    database_type: DatabaseType,
    table: &str,
    select_columns: &str,
    order_by: &str,
    columns: &[String],
    row_limit: usize,
    offset: usize,
) -> String {
    let base = format!("SELECT {select_columns} FROM {table}{order_by}");
    if offset == 0 {
        return format!("SELECT {select_columns} FROM ({base}) WHERE ROWNUM <= {row_limit}");
    }

    let row_number_alias = quote_table_identifier(Some(database_type), "__dbx_row_num");
    let end = offset + row_limit;
    let outer_columns = if columns.is_empty() {
        "*".to_string()
    } else {
        columns.iter().map(|column| quote_table_identifier(Some(database_type), column)).collect::<Vec<_>>().join(", ")
    };
    format!(
        "SELECT {outer_columns} FROM (SELECT dbx_inner.*, ROWNUM AS {row_number_alias} FROM ({base}) dbx_inner WHERE ROWNUM <= {end}) WHERE {row_number_alias} > {offset}"
    )
}

/// Rows read for one side of a compare plus the database type names the driver
/// reported for the projection. The types are what lets normalization tell a numeric
/// column from a textual one without re-reading table metadata.
#[derive(Debug, Default)]
struct FetchedCompareRows {
    rows: Vec<Vec<Value>>,
    column_types: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
/// Fetches the rows a comparison needs, stopping after `row_budget` rows.
///
/// A compare reads both sides into memory and ships the diff to the UI, so an unbounded
/// fetch turns a large table into an out-of-memory freeze on the client. Callers derive
/// `source_truncated` / `target_truncated` from the table's row count versus `row_budget`
/// so a partial diff is never mistaken for a complete one.
///
/// SQL Server and PostgreSQL page by key (seek) instead of by offset: an offset page
/// re-reads every earlier row, which makes a full read quadratic in the table size.
/// `expected_rows` is the table's counted size; when a keyset read ends with a different
/// number of rows (NULL or non-unique keys, a key literal that does not round-trip), the
/// table is re-read with offset paging so the result is never silently incomplete.
async fn fetch_compare_rows(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    database_type: DatabaseType,
    fetch_batch_size: usize,
    row_budget: usize,
    expected_rows: u64,
) -> Result<FetchedCompareRows, String> {
    if let Some(key_indexes) = keyset_key_indexes(database_type, columns, key_columns) {
        // A keyset page error (e.g. a key column whose rendered text literal does
        // not implicitly cast in a `>` predicate, such as PostgreSQL money/bytea)
        // falls back to offset paging instead of failing a compare that the
        // offset path can still serve.
        let fetched = match fetch_compare_rows_by_key(
            state,
            connection_id,
            database,
            schema,
            table_name,
            columns,
            key_columns,
            &key_indexes,
            database_type,
            fetch_batch_size,
            row_budget,
        )
        .await
        {
            Ok(fetched) => fetched,
            Err(error) => {
                log::warn!(
                    "[data-compare:keyset-fallback] database_type={database_type:?} table={table_name} error={error}"
                );
                None
            }
        };
        if let Some(fetched) = fetched {
            let expected = expected_rows.min(row_budget as u64);
            if fetched.rows.len() as u64 == expected {
                return Ok(fetched);
            }
        }
    }

    fetch_compare_rows_by_offset(
        state,
        connection_id,
        database,
        schema,
        table_name,
        columns,
        key_columns,
        database_type,
        fetch_batch_size,
        row_budget,
        0,
        Vec::new(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn fetch_compare_rows_by_offset(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    database_type: DatabaseType,
    fetch_batch_size: usize,
    row_budget: usize,
    mut offset: usize,
    mut rows: Vec<Vec<Value>>,
) -> Result<FetchedCompareRows, String> {
    let mut column_types: Vec<String> = Vec::new();
    let mut page_size = compare_page_size(fetch_batch_size, columns.len(), &[]);
    while rows.len() < row_budget {
        let batch_size = page_size.min(row_budget - rows.len());
        let started = std::time::Instant::now();
        let sql =
            build_data_compare_select_sql(database_type, schema, table_name, columns, key_columns, batch_size, offset);
        let result = execute_sql_statement_with_options(
            state,
            connection_id,
            database,
            &sql,
            Some(schema),
            None,
            compare_query_options(state, connection_id, Some(batch_size)).await,
        )
        .await?;
        if column_types.is_empty() {
            column_types = result.column_types;
        }
        let fetched = result.rows.len();
        if fetched == 0 {
            break;
        }
        log::debug!(
            "data compare page offset={} requested={batch_size} fetched={fetched} elapsed_ms={}",
            rows.len(),
            started.elapsed().as_millis()
        );
        if fetched == batch_size && rows.len() + fetched < row_budget {
            page_size = compare_page_size(fetch_batch_size, columns.len(), &result.rows);
        }
        rows.extend(result.rows);
        if fetched < batch_size {
            break;
        }
        offset += fetched;
    }

    Ok(FetchedCompareRows { rows, column_types })
}

/// Reads pages by key. Returns `None` when a page boundary cannot be expressed as a key
/// predicate (a NULL or structured key value), so the caller falls back to offset paging.
#[allow(clippy::too_many_arguments)]
async fn fetch_compare_rows_by_key(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    key_indexes: &[usize],
    database_type: DatabaseType,
    fetch_batch_size: usize,
    row_budget: usize,
) -> Result<Option<FetchedCompareRows>, String> {
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut column_types: Vec<String> = Vec::new();
    let mut after: Option<Vec<String>> = None;

    let mut page_size = compare_page_size(fetch_batch_size, columns.len(), &[]);
    while rows.len() < row_budget {
        let batch_size = page_size.min(row_budget - rows.len());
        let started = std::time::Instant::now();
        let sql = build_keyset_data_compare_select_sql(
            database_type,
            schema,
            table_name,
            columns,
            key_columns,
            batch_size,
            after.as_deref(),
        );
        let result = execute_sql_statement_with_options(
            state,
            connection_id,
            database,
            &sql,
            Some(schema),
            None,
            compare_query_options(state, connection_id, Some(batch_size)).await,
        )
        .await?;
        if column_types.is_empty() {
            column_types = result.column_types;
        }
        let fetched = result.rows.len();
        if fetched == 0 {
            break;
        }
        log::debug!(
            "data compare page offset={} requested={batch_size} fetched={fetched} elapsed_ms={}",
            rows.len(),
            started.elapsed().as_millis()
        );
        if fetched == batch_size && rows.len() + fetched < row_budget {
            page_size = compare_page_size(fetch_batch_size, columns.len(), &result.rows);
        }
        rows.extend(result.rows);
        if fetched < batch_size {
            break;
        }
        let Some(last_row) = rows.last() else { break };
        let Some(boundary) = keyset_boundary_literals(database_type, last_row, key_indexes) else {
            return Ok(None);
        };
        after = Some(boundary);
    }

    Ok(Some(FetchedCompareRows { rows, column_types }))
}

/// Positions of the key columns in `columns`, when this database pages compares by key.
fn keyset_key_indexes(database_type: DatabaseType, columns: &[String], key_columns: &[String]) -> Option<Vec<usize>> {
    if !matches!(database_type, DatabaseType::SqlServer | DatabaseType::Postgres) || key_columns.is_empty() {
        return None;
    }
    key_columns.iter().map(|key| columns.iter().position(|column| column == key)).collect()
}

/// SQL literals for the last row's key values; `None` when one cannot bound a key range.
fn keyset_boundary_literals(database_type: DatabaseType, row: &[Value], key_indexes: &[usize]) -> Option<Vec<String>> {
    key_indexes
        .iter()
        .map(|&index| {
            let value = row.get(index)?;
            matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
                .then(|| format_grid_sql_literal(value, Some(database_type), None))
        })
        .collect()
}

/// Builds one keyset page: rows ordered by key, strictly after the `after` key literals.
fn build_keyset_data_compare_select_sql(
    database_type: DatabaseType,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    row_limit: usize,
    after: Option<&[String]>,
) -> String {
    let table = qualified_table_name(Some(database_type), Some(schema), table_name);
    let quote_column = |column: &str| quote_table_identifier(Some(database_type), column);
    let select_columns = columns.iter().map(|column| quote_column(column)).collect::<Vec<_>>().join(", ");
    let quoted_keys = key_columns.iter().map(|column| quote_column(column)).collect::<Vec<_>>();
    let order_by = quoted_keys.iter().map(|column| format!("{column} ASC")).collect::<Vec<_>>().join(", ");
    let where_sql = after
        .map(|literals| format!(" WHERE {}", keyset_after_predicate(database_type, &quoted_keys, literals)))
        .unwrap_or_default();

    if database_type == DatabaseType::SqlServer {
        format!(
            "SELECT {} {select_columns} FROM {table}{where_sql} ORDER BY {order_by}",
            sqlserver_select_top_clause(row_limit)
        )
    } else {
        format!(
            "SELECT {select_columns} FROM {table}{where_sql} ORDER BY {order_by} {};",
            row_limit_clause(Some(database_type), row_limit, None)
        )
    }
}

/// `(k1, k2) > (v1, v2)` - PostgreSQL compares row values natively (and seeks a composite
/// index with it); SQL Server needs the expanded `k1 > v1 OR (k1 = v1 AND k2 > v2)` form.
fn keyset_after_predicate(database_type: DatabaseType, quoted_keys: &[String], literals: &[String]) -> String {
    if quoted_keys.len() == 1 {
        return format!("{} > {}", quoted_keys[0], literals[0]);
    }
    if database_type == DatabaseType::Postgres {
        return format!("({}) > ({})", quoted_keys.join(", "), literals.join(", "));
    }
    (0..quoted_keys.len())
        .map(|position| {
            let mut terms = (0..position)
                .map(|earlier| format!("{} = {}", quoted_keys[earlier], literals[earlier]))
                .collect::<Vec<_>>();
            terms.push(format!("{} > {}", quoted_keys[position], literals[position]));
            format!("({})", terms.join(" AND "))
        })
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn where_by_key(
    key_values: &HashMap<String, Value>,
    key_columns: &[String],
    database_type: Option<DatabaseType>,
    column_info: &[DataGridColumnInfo],
) -> String {
    key_columns
        .iter()
        .map(|column| {
            format!(
                "{} = {}",
                quote_table_identifier(database_type, column),
                format_grid_sql_literal(
                    key_values.get(column).unwrap_or(&Value::Null),
                    database_type,
                    column_info_for(column_info, column),
                )
            )
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn format_grid_sql_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_info: Option<&DataGridColumnInfo>,
) -> String {
    format_data_grid_sql_literal(value, database_type, column_info)
}

fn column_info_for<'a>(columns: &'a [DataGridColumnInfo], name: &str) -> Option<&'a DataGridColumnInfo> {
    let normalized = name.to_ascii_lowercase();
    columns.iter().find(|column| column.name.to_ascii_lowercase() == normalized)
}

// ROWVERSION values come from the target database's counter and cannot carry
// the source match key into a synced row.
fn has_rowversion_sync_key(
    database_type: Option<DatabaseType>,
    key_columns: &[String],
    column_info: &[DataGridColumnInfo],
) -> bool {
    database_type == Some(DatabaseType::SqlServer)
        && key_columns
            .iter()
            .any(|column| is_sqlserver_rowversion_column(database_type, column_info_for(column_info, column)))
}

/// Whether a sync statement can give the column a value. Generated, computed and rowversion columns are the
/// server's own, by the rule an edit in the grid follows.
fn is_writable_sync_column(
    database_type: Option<DatabaseType>,
    column_info: &[DataGridColumnInfo],
    column: &str,
) -> bool {
    !is_grid_insert_omitted_column(database_type, column_info_for(column_info, column), Some(column), false)
}

fn has_writable_changes(
    database_type: Option<DatabaseType>,
    row: &DataCompareModifiedRow,
    column_info: &[DataGridColumnInfo],
) -> bool {
    row.changes.iter().any(|change| is_writable_sync_column(database_type, column_info, &change.column))
}

fn data_grid_column_info(column: crate::types::ColumnInfo) -> DataGridColumnInfo {
    DataGridColumnInfo {
        name: column.name,
        data_type: column.data_type,
        is_nullable: column.is_nullable,
        is_primary_key: column.is_primary_key,
        column_default: column.column_default,
        extra: column.extra,
        collation: column.collation,
    }
}

/// Rows per side a compare may read for a given degradation level.
fn rows_read_budget(level: &DegradationLevel, threshold: &DegradationThreshold) -> usize {
    match level {
        DegradationLevel::Full => threshold.full_compare_max_rows.max(1) as usize,
        DegradationLevel::Sample => threshold.sample_size,
        DegradationLevel::SkipWithRisk => 0,
    }
}

fn should_degrade(source_row_count: u64, target_row_count: u64, threshold: &DegradationThreshold) -> DegradationLevel {
    let max_count = source_row_count.max(target_row_count);
    if max_count <= threshold.full_compare_max_rows {
        DegradationLevel::Full
    } else if max_count <= threshold.sample_max_rows {
        DegradationLevel::Sample
    } else {
        DegradationLevel::SkipWithRisk
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DegradationEvent {
    pub source_row_count: u64,
    pub target_row_count: u64,
    pub decided_level: String,
    pub sample_rate: f64,
    pub confidence: f64,
    pub auto_decision: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DegradationChain {
    pub threshold: DegradationThreshold,
    pub events: Vec<DegradationEvent>,
    pub auto_upgrade_enabled: bool,
    pub auto_downgrade_enabled: bool,
}

impl DegradationChain {
    pub fn new(threshold: DegradationThreshold) -> Self {
        Self { threshold, events: Vec::new(), auto_upgrade_enabled: true, auto_downgrade_enabled: true }
    }

    pub fn decide(
        &mut self,
        source_row_count: u64,
        target_row_count: u64,
        metrics: Option<&crate::risk_metrics::DegradationMetrics>,
    ) -> DegradationLevel {
        let max_count = source_row_count.max(target_row_count);
        let new_level = if max_count <= self.threshold.full_compare_max_rows {
            DegradationLevel::Full
        } else if max_count <= self.threshold.sample_max_rows {
            DegradationLevel::Sample
        } else {
            DegradationLevel::SkipWithRisk
        };

        let (sample_rate, confidence) = match &new_level {
            DegradationLevel::Full => (1.0, 1.0),
            DegradationLevel::Sample => {
                let rate = self.threshold.sample_size as f64 / max_count as f64;
                let conf = 0.95 * rate;
                (rate, conf.clamp(0.5, 0.95))
            }
            DegradationLevel::SkipWithRisk => (0.0, 0.0),
        };

        if self.auto_upgrade_enabled {
            if let Some(last) = self.events.last() {
                let auto_upgrade = matches!(
                    (last.decided_level.as_str(), &new_level),
                    ("skip_with_risk", DegradationLevel::Sample) | ("sample", DegradationLevel::Full)
                );
                if auto_upgrade {
                    if let Some(m) = metrics {
                        m.record_auto_upgrade();
                    }
                }
            }
        }

        if self.auto_downgrade_enabled {
            if let Some(last) = self.events.last() {
                let auto_downgrade = matches!(
                    (last.decided_level.as_str(), &new_level),
                    ("full", DegradationLevel::Sample | DegradationLevel::SkipWithRisk)
                        | ("sample", DegradationLevel::SkipWithRisk)
                );
                if auto_downgrade {
                    if let Some(m) = metrics {
                        m.record_auto_downgrade();
                    }
                }
            }
        }

        if let Some(m) = metrics {
            m.record_degradation(&new_level.to_string(), sample_rate, confidence);
        }

        let auto_decision = if new_level == DegradationLevel::Full {
            "auto".to_string()
        } else if new_level == DegradationLevel::Sample {
            "auto_degraded".to_string()
        } else {
            "auto_skipped".to_string()
        };

        self.events.push(DegradationEvent {
            source_row_count,
            target_row_count,
            decided_level: new_level.to_string(),
            sample_rate,
            confidence,
            auto_decision,
            timestamp: chrono::Utc::now().to_rfc3339(),
        });

        new_level
    }

    pub fn event_count(&self) -> usize {
        self.events.len()
    }

    pub fn last_event(&self) -> Option<&DegradationEvent> {
        self.events.last()
    }
}

impl Default for DegradationChain {
    fn default() -> Self {
        Self::new(DegradationThreshold::default())
    }
}

fn uses_oracle_rownum_sampling(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng)
}

fn build_limited_sampling_select_sql(
    database_type: DatabaseType,
    table: &str,
    select_columns: &str,
    order_by: Option<&str>,
    row_limit: usize,
) -> String {
    match pagination_strategy(Some(database_type), PaginationContext::BoundedRead) {
        TablePaginationStrategy::Rownum if uses_oracle_rownum_sampling(database_type) => {
            if let Some(order_by) = order_by {
                format!(
                    "SELECT {select_columns} FROM (SELECT {select_columns} FROM {table} ORDER BY {order_by}) WHERE ROWNUM <= {row_limit}"
                )
            } else {
                format!("SELECT {select_columns} FROM {table} WHERE ROWNUM <= {row_limit}")
            }
        }
        TablePaginationStrategy::SqlServerTop => {
            let order = order_by.map(|order_by| format!(" ORDER BY {order_by}")).unwrap_or_default();
            format!("SELECT {} {select_columns} FROM {table}{order}", sqlserver_select_top_clause(row_limit))
        }
        TablePaginationStrategy::InformixFirst => {
            let order = order_by.map(|order_by| format!(" ORDER BY {order_by}")).unwrap_or_default();
            format!("SELECT FIRST {row_limit} {select_columns} FROM {table}{order}")
        }
        _ => {
            let order = order_by.map(|order_by| format!(" ORDER BY {order_by}")).unwrap_or_default();
            format!(
                "SELECT {select_columns} FROM {table}{order} {}",
                row_limit_clause(Some(database_type), row_limit, None)
            )
        }
    }
}

fn build_sampling_union_sql(parts: &[String]) -> String {
    parts
        .iter()
        .enumerate()
        .map(|(branch, sql)| format!("SELECT dbx_sample.*, '{branch}' AS dbx_sample_branch FROM ({sql}) dbx_sample"))
        .collect::<Vec<_>>()
        .join(" UNION ALL ")
}

/// Returns the rows fetched for a sampling strategy, collapsing duplicates
/// that multi-branch sampling can fabricate.
///
/// `Hybrid` and `ExtremeValues` sampling merge several independent SELECT
/// branches with `UNION ALL` (random + key ASC extremes + key DESC extremes
/// for Hybrid, ASC + DESC extremes for ExtremeValues). The same physical row
/// can be picked by more than one branch - for example the random branch
/// hitting a key that the head/tail extreme branches already selected. That
/// branch overlap is an artifact of sampling and must not be mistaken for a
/// duplicate key in the compared table. The trailing internal branch marker
/// lets us retain the largest occurrence count within any single branch before
/// `collect_compare_rows` runs, then remove the marker from the returned rows.
///
/// Both identical rows within a branch and rows sharing a key but differing
/// in other columns are kept for the duplicate-key check. The `Random` strategy cannot
/// fabricate duplicates, so its rows pass through untouched and genuine
/// duplicates stay visible.
fn sampled_rows_for(strategy: &SamplingStrategy, rows: Vec<Vec<Value>>) -> Vec<Vec<Value>> {
    match strategy {
        SamplingStrategy::Random => rows,
        SamplingStrategy::ExtremeValues | SamplingStrategy::Hybrid => dedupe_sampled_rows(rows),
    }
}

fn dedupe_sampled_rows(rows: Vec<Vec<Value>>) -> Vec<Vec<Value>> {
    let mut counts: HashMap<Vec<Value>, (HashMap<Value, usize>, usize)> = HashMap::with_capacity(rows.len());
    let mut sampled_rows = Vec::with_capacity(rows.len());
    for mut row in rows {
        let Some(branch) = row.pop() else {
            sampled_rows.push(row);
            continue;
        };
        let (branch_counts, retained_count) = counts.entry(row.clone()).or_default();
        let branch_count = branch_counts.entry(branch).or_default();
        *branch_count += 1;
        if *branch_count > *retained_count {
            *retained_count = *branch_count;
            sampled_rows.push(row);
        }
    }
    sampled_rows
}

fn build_sampling_select_sql(
    database_type: DatabaseType,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    strategy: &SamplingStrategy,
    sample_size: usize,
) -> String {
    let table = qualified_table_name(Some(database_type), Some(schema), table_name);
    let select_columns = if columns.is_empty() {
        "*".to_string()
    } else {
        columns.iter().map(|column| quote_table_identifier(Some(database_type), column)).collect::<Vec<_>>().join(", ")
    };

    match strategy {
        SamplingStrategy::Random => match database_type {
            DatabaseType::Postgres | DatabaseType::Redshift | DatabaseType::DuckDb | DatabaseType::Databricks => {
                format!("SELECT {select_columns} FROM {table} TABLESAMPLE SYSTEM (1) LIMIT {sample_size}")
            }
            DatabaseType::SqlServer => {
                format!(
                    "SELECT {} {select_columns} FROM {table} TABLESAMPLE ({sample_size} ROWS)",
                    sqlserver_select_top_clause(sample_size)
                )
            }
            DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::Goldendb => {
                format!("SELECT {select_columns} FROM {table} ORDER BY RAND() LIMIT {sample_size}")
            }
            DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso => {
                format!("SELECT {select_columns} FROM {table} ORDER BY RANDOM() LIMIT {sample_size}")
            }
            DatabaseType::ClickHouse => {
                format!("SELECT {select_columns} FROM {table} ORDER BY rand() LIMIT {sample_size}")
            }
            DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => {
                format!("SELECT {select_columns} FROM (SELECT {select_columns} FROM {table} ORDER BY DBMS_RANDOM.VALUE) WHERE ROWNUM <= {sample_size}")
            }
            DatabaseType::Iris => {
                format!("SELECT TOP {sample_size} {select_columns} FROM {table} ORDER BY RAND()")
            }
            DatabaseType::Questdb => {
                format!("SELECT {select_columns} FROM {table} ORDER BY RAND() LIMIT {sample_size}")
            }
            DatabaseType::Informix | DatabaseType::Gbase8s => {
                format!("SELECT FIRST {sample_size} {select_columns} FROM {table} ORDER BY RAND()")
            }
            _ => {
                if key_columns.is_empty() {
                    format!(
                        "SELECT {select_columns} FROM {table} {}",
                        row_limit_clause(Some(database_type), sample_size, None)
                    )
                } else {
                    let order_by = key_columns
                        .iter()
                        .map(|column| format!("{} ASC", quote_table_identifier(Some(database_type), column)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(
                        "SELECT {select_columns} FROM {table} ORDER BY {order_by} {}",
                        row_limit_clause(Some(database_type), sample_size, None)
                    )
                }
            }
        },
        SamplingStrategy::ExtremeValues => {
            if key_columns.is_empty() {
                return build_limited_sampling_select_sql(database_type, &table, &select_columns, None, sample_size);
            }
            let order_keys = key_columns
                .iter()
                .map(|column| format!("{} ASC", quote_table_identifier(Some(database_type), column)))
                .collect::<Vec<_>>();
            let asc_order = order_keys.join(", ");
            let desc_order = key_columns
                .iter()
                .map(|column| format!("{} DESC", quote_table_identifier(Some(database_type), column)))
                .collect::<Vec<_>>()
                .join(", ");

            let head_count = sample_size / 2;
            let tail_count = sample_size - head_count;
            let head =
                build_limited_sampling_select_sql(database_type, &table, &select_columns, Some(&asc_order), head_count);
            let tail = build_limited_sampling_select_sql(
                database_type,
                &table,
                &select_columns,
                Some(&desc_order),
                tail_count,
            );

            build_sampling_union_sql(&[head, tail])
        }
        SamplingStrategy::Hybrid => {
            if key_columns.is_empty() {
                return build_limited_sampling_select_sql(database_type, &table, &select_columns, None, sample_size);
            }
            let order_keys = key_columns
                .iter()
                .map(|column| format!("{} ASC", quote_table_identifier(Some(database_type), column)))
                .collect::<Vec<_>>();
            let asc_order = order_keys.join(", ");
            let desc_order = key_columns
                .iter()
                .map(|column| format!("{} DESC", quote_table_identifier(Some(database_type), column)))
                .collect::<Vec<_>>()
                .join(", ");

            let random_count = sample_size / 2;
            let head_count = (sample_size - random_count) / 2;
            let tail_count = sample_size - random_count - head_count;

            let random_part = match database_type {
                DatabaseType::Postgres | DatabaseType::Redshift | DatabaseType::DuckDb | DatabaseType::Databricks => {
                    format!("SELECT {select_columns} FROM {table} TABLESAMPLE SYSTEM (1) LIMIT {random_count}")
                }
                DatabaseType::SqlServer => {
                    format!(
                        "SELECT {} {select_columns} FROM {table} TABLESAMPLE ({random_count} ROWS)",
                        sqlserver_select_top_clause(random_count)
                    )
                }
                DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::Goldendb => {
                    format!("SELECT {select_columns} FROM {table} ORDER BY RAND() LIMIT {random_count}")
                }
                DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso => {
                    format!("SELECT {select_columns} FROM {table} ORDER BY RANDOM() LIMIT {random_count}")
                }
                DatabaseType::ClickHouse => {
                    format!("SELECT {select_columns} FROM {table} ORDER BY rand() LIMIT {random_count}")
                }
                DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng => {
                    build_limited_sampling_select_sql(
                        database_type,
                        &table,
                        &select_columns,
                        Some("DBMS_RANDOM.VALUE"),
                        random_count,
                    )
                }
                DatabaseType::Iris => {
                    format!("SELECT TOP {random_count} {select_columns} FROM {table} ORDER BY RAND()")
                }
                DatabaseType::Questdb => {
                    format!("SELECT {select_columns} FROM {table} ORDER BY RAND() LIMIT {random_count}")
                }
                DatabaseType::Informix | DatabaseType::Gbase8s => {
                    format!("SELECT FIRST {random_count} {select_columns} FROM {table} ORDER BY RAND()")
                }
                _ => {
                    format!(
                        "SELECT {select_columns} FROM {table} {}",
                        row_limit_clause(Some(database_type), random_count, None)
                    )
                }
            };
            let head =
                build_limited_sampling_select_sql(database_type, &table, &select_columns, Some(&asc_order), head_count);
            let tail = build_limited_sampling_select_sql(
                database_type,
                &table,
                &select_columns,
                Some(&desc_order),
                tail_count,
            );

            build_sampling_union_sql(&[random_part, head, tail])
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_sampled_compare_rows(
    state: &AppState,
    connection_id: &str,
    database: &str,
    schema: &str,
    table_name: &str,
    columns: &[String],
    key_columns: &[String],
    database_type: DatabaseType,
    strategy: &SamplingStrategy,
    sample_size: usize,
) -> Result<FetchedCompareRows, String> {
    if sample_size == 0 {
        return Ok(FetchedCompareRows::default());
    }

    let sql = build_sampling_select_sql(database_type, schema, table_name, columns, key_columns, strategy, sample_size);

    let result = execute_sql_statement_with_options(
        state,
        connection_id,
        database,
        sql.as_str(),
        Some(schema),
        None,
        compare_query_options(state, connection_id, Some(sample_size)).await,
    )
    .await?;

    let rows = if key_columns.is_empty() { result.rows } else { sampled_rows_for(strategy, result.rows) };
    Ok(FetchedCompareRows { rows, column_types: result.column_types })
}

/// Column checksums over a set of rows.
///
/// `columns` is the full projection of the rows (the rows are full width) while
/// `checksum_columns` lists the columns that participate; indexing is done against
/// the full list so an ignored column never shifts another column's values.
fn compute_column_checksums(
    columns: &[String],
    checksum_columns: &[String],
    rows: &[Vec<Value>],
) -> HashMap<String, String> {
    let column_indexes = column_index_map(columns);
    let mut column_hashers: Vec<_> = checksum_columns
        .iter()
        .filter_map(|name| column_indexes.get(name.as_str()).map(|&index| (name.clone(), index, Sha256::new())))
        .collect();

    for row in rows {
        for (_, index, hasher) in &mut column_hashers {
            let value_str = json_stringify(row_value(row, *index));
            hasher.update(value_str.as_bytes());
            hasher.update(b"\n");
        }
    }

    column_hashers.into_iter().map(|(name, _, hasher)| (name, format!("{:x}", hasher.finalize()))).collect()
}

fn compute_confidence(
    sampling_rate: f64,
    degradation_level: &DegradationLevel,
    row_count_match: bool,
    source_row_count: u64,
    target_row_count: u64,
) -> f64 {
    match degradation_level {
        DegradationLevel::Full => {
            if row_count_match {
                1.0
            } else {
                0.99
            }
        }
        DegradationLevel::Sample => {
            let count_ratio =
                source_row_count.min(target_row_count) as f64 / source_row_count.max(target_row_count).max(1) as f64;
            let base = if row_count_match { 0.95 } else { 0.85 };
            let adjusted = base * sampling_rate * count_ratio.sqrt();
            adjusted.clamp(0.5, 0.95)
        }
        DegradationLevel::SkipWithRisk => 0.0,
    }
}

pub async fn verify_data(state: &AppState, options: VerifyDataOptions) -> Result<VerifyDataResult, String> {
    let degradation_threshold = options.degradation_threshold.unwrap_or_default();
    let sampling_strategy = options.sampling_strategy.unwrap_or(SamplingStrategy::Hybrid);
    let enable_checksum = options.enable_checksum.unwrap_or(true);

    let from_tables_options = DataCompareFromTablesOptions {
        value_comparison: Default::default(),
        source_connection_id: options.source_connection_id,
        source_database: options.source_database,
        source_schema: options.source_schema,
        source_table: options.source_table,
        target_connection_id: options.target_connection_id,
        target_database: options.target_database,
        target_schema: options.target_schema,
        target_table: options.target_table,
        columns: options.columns,
        key_columns: options.key_columns,
        ignored_columns: options.ignored_columns,
        source_columns: None,
        fetch_batch_size: options.fetch_batch_size,
        degradation_threshold: Some(degradation_threshold),
        sampling_strategy: Some(sampling_strategy),
        enable_checksum: Some(enable_checksum),
    };

    let preparation = prepare_data_compare_from_tables(state, from_tables_options).await?;

    let degradation_level = preparation
        .degradation_level
        .as_deref()
        .and_then(|s| DegradationLevel::try_from(s).ok())
        .unwrap_or(DegradationLevel::SkipWithRisk);
    let sampling_rate = preparation.sampling_rate.unwrap_or(1.0);
    let confidence_score = preparation.confidence_score.unwrap_or(0.0);
    let row_count_match = preparation.source_row_count == preparation.target_row_count;

    let checksums_match = match (&preparation.source_checksums, &preparation.target_checksums) {
        (Some(src), Some(tgt)) => Some(src == tgt),
        _ => None,
    };
    let verification_method = preparation.verification_method.clone().unwrap_or_else(|| "unknown".to_string());

    Ok(VerifyDataResult {
        preparation,
        degradation_level,
        sampling_rate,
        confidence_score,
        row_count_match,
        checksums_match,
        verification_method,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compare_pages_adapt_to_width_without_exceeding_the_requested_size() {
        assert_eq!(compare_page_size(1000, 2, &[]), 1000);
        assert!(compare_page_size(10_000, 200, &[]) < 10_000);
        let wide = vec![Value::String("x".repeat(super::super::ROW_BATCH_TARGET_BYTES / 2))];
        assert_eq!(compare_page_size(1000, 1, &[wide]), 1);
        assert_eq!(compare_page_size(10, 1, &[vec![Value::Null]]), 10);
    }
    use crate::models::connection::DatabaseType;
    use serde_json::json;

    fn data_compare_column(name: &str, data_type: &str) -> DataGridColumnInfo {
        DataGridColumnInfo {
            name: name.to_string(),
            data_type: data_type.to_string(),
            is_nullable: true,
            is_primary_key: false,
            column_default: None,
            extra: None,
            collation: None,
        }
    }

    fn data_compare_column_with_extra(name: &str, data_type: &str, extra: &str) -> DataGridColumnInfo {
        DataGridColumnInfo { extra: Some(extra.to_string()), ..data_compare_column(name, data_type) }
    }

    #[tokio::test]
    async fn compare_query_options_follows_connection_query_timeout() {
        // #13330: compare queries used to run on the 30-second default regardless of
        // the connection's configured query timeout, so large tables could never
        // finish. The compare options must carry the connection's setting, with an
        // explicit 0 meaning "no limit".
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("state.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "compare-timeout",
            "name": "compare timeout",
            "db_type": DatabaseType::Mysql,
            "host": "localhost",
            "port": 3306,
            "username": "root",
            "password": "",
            "query_timeout_secs": 0,
        }))
        .unwrap();
        state.configs.write().await.insert(config.id.clone(), config);

        let unlimited = compare_query_options(&state, "compare-timeout", Some(500)).await;
        assert_eq!(unlimited.timeout_secs, Some(0));

        state.configs.write().await.get_mut("compare-timeout").unwrap().query_timeout_secs = 120;
        let configured = compare_query_options(&state, "compare-timeout", Some(500)).await;
        assert_eq!(configured.timeout_secs, Some(120));

        // An unknown connection keeps the historical 30-second default instead of
        // silently dropping the timeout.
        let unknown = compare_query_options(&state, "missing", Some(500)).await;
        assert_eq!(unknown.timeout_secs, None);
    }

    #[tokio::test]
    async fn verification_checksums_use_original_positions_after_ignored_columns() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("storage.db")).await.unwrap();
        let state = AppState::new_with_plugin_dir(storage, directory.path().join("plugins"));
        let path = directory.path().join("compare.db");
        crate::db::sqlite::connect_path_create_if_missing(path.to_str().unwrap()).await.unwrap();
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "compare", "name": "compare", "db_type": "sqlite", "host": path.to_str().unwrap(),
            "port": 0, "username": "", "password": "", "database": null,
            "one_time": false, "save_password": false, "read_only": false,
        }))
        .unwrap();
        state.configs.write().await.insert(config.id.clone(), config);

        for sql in [
            "CREATE TABLE source (note TEXT, id INTEGER PRIMARY KEY, stamp TEXT, amount INTEGER)",
            "CREATE TABLE target (note TEXT, id INTEGER PRIMARY KEY, stamp TEXT, amount INTEGER)",
            "INSERT INTO source VALUES ('before', 1, 'older', 9007199254740995)",
            "INSERT INTO target VALUES ('after', 1, 'newer', 9007199254740995)",
        ] {
            execute_sql_statement_with_options(&state, "compare", "main", sql, None, None, Default::default())
                .await
                .unwrap();
        }

        let options: VerifyDataOptions = serde_json::from_value(json!({
            "sourceConnectionId": "compare", "sourceDatabase": "main", "sourceSchema": "main", "sourceTable": "source",
            "targetConnectionId": "compare", "targetDatabase": "main", "targetSchema": "main", "targetTable": "target",
            "columns": ["note", "id", "stamp", "amount"], "keyColumns": ["id"], "ignoredColumns": ["NOTE", "id", "stamp"],
        }))
        .unwrap();
        let ignored_change = verify_data(&state, options.clone()).await.unwrap();

        execute_sql_statement_with_options(
            &state,
            "compare",
            "main",
            "UPDATE target SET note = 'before', stamp = 'older', amount = 9007199254740996",
            None,
            None,
            Default::default(),
        )
        .await
        .unwrap();
        let amount_change = verify_data(&state, options).await.unwrap();

        assert_eq!((ignored_change.checksums_match, amount_change.checksums_match), (Some(true), Some(false)));
        let checksums = ignored_change.preparation.source_checksums.unwrap();
        assert_eq!(checksums.len(), 2);
        assert!(checksums.contains_key("id"));
        assert!(checksums.contains_key("amount"));
        assert_eq!(ignored_change.preparation.result.ignored_only_count, 1);
        let changes = &amount_change.preparation.result.modified[0].changes;
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].column, "amount");
        assert_eq!(changes[0].source, json!("9007199254740995"));
        assert_eq!(changes[0].target, json!("9007199254740996"));
    }

    #[test]
    fn checksums_distinguish_adjacent_full_width_unsigned_integers() {
        let columns = vec!["amount".to_string()];
        let checksums = |amount: u64| compute_column_checksums(&columns, &columns, &[vec![json!(amount)]]);
        assert_ne!(checksums(u64::MAX - 1), checksums(u64::MAX));
    }

    #[test]
    fn compares_rows_by_primary_key_and_reports_added_removed_and_modified_rows() {
        let diff = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string(), "active".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![
                vec![json!(1), json!("Ada"), json!(true)],
                vec![json!(2), json!("Bob"), json!(false)],
                vec![json!(4), json!("Dora"), json!(true)],
            ],
            target_rows: vec![
                vec![json!(1), json!("Ada"), json!(true)],
                vec![json!(2), json!("Bobby"), json!(false)],
                vec![json!(3), json!("Cara"), json!(true)],
            ],
        })
        .expect("data comparison should succeed");

        assert_eq!(
            diff.added.iter().map(|row| row.key_values.get("id").cloned()).collect::<Vec<_>>(),
            vec![Some(json!(4))]
        );
        assert_eq!(
            diff.removed.iter().map(|row| row.key_values.get("id").cloned()).collect::<Vec<_>>(),
            vec![Some(json!(3))]
        );
        assert_eq!(diff.modified[0].changes[0].column, "name");
        assert_eq!(diff.modified[0].changes[0].source, json!("Bob"));
        assert_eq!(diff.modified[0].changes[0].target, json!("Bobby"));
    }

    #[test]
    fn ignored_columns_do_not_mark_rows_modified_and_are_counted_separately() {
        let diff = compare_data_rows(CompareDataRowsOptions {
            columns: vec!["id".to_string(), "name".to_string(), "updated_at".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: vec!["updated_at".to_string()],
            source_rows: vec![
                vec![json!(1), json!("Ada"), json!("2026-01-01 08:00")],
                vec![json!(2), json!("Bob"), json!("2026-01-01 09:00")],
            ],
            target_rows: vec![
                vec![json!(1), json!("Ada"), json!("2026-01-01 09:00")],
                vec![json!(2), json!("Bobby"), json!("2026-01-01 09:00")],
            ],
        })
        .expect("data comparison should succeed");

        // Row 1 differs only in the ignored column: identical for the diff, counted
        // separately. Row 2 is still modified, but only by the compared column.
        assert!(diff.added.is_empty() && diff.removed.is_empty());
        assert_eq!(diff.ignored_only_count, 1);
        assert_eq!(diff.modified.len(), 1);
        assert_eq!(diff.modified[0].changes.len(), 1);
        assert_eq!(diff.modified[0].changes[0].column, "name");
    }

    #[test]
    fn ignored_column_names_match_case_insensitively_and_keys_win_over_ignore() {
        let diff = compare_data_rows(CompareDataRowsOptions {
            columns: vec!["id".to_string(), "name".to_string(), "Version".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: vec!["VERSION".to_string(), "ID".to_string()],
            source_rows: vec![vec![json!(1), json!("Ada"), json!(2)]],
            target_rows: vec![vec![json!(1), json!("Ada"), json!(3)]],
        })
        .expect("data comparison should succeed");

        // "VERSION" ignores the "Version" column despite the case drift; "ID" cannot
        // demote the key column, so the row is still located by it.
        assert!(diff.added.is_empty() && diff.removed.is_empty() && diff.modified.is_empty());
        assert_eq!(diff.ignored_only_count, 1);
    }

    #[test]
    fn unknown_ignored_columns_are_dropped_without_error() {
        let diff = compare_data_rows(CompareDataRowsOptions {
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: vec!["nope".to_string(), "also_missing".to_string()],
            source_rows: vec![vec![json!(1), json!("Ada")]],
            target_rows: vec![vec![json!(1), json!("Bobby")]],
        })
        .expect("data comparison should succeed");

        assert_eq!(diff.modified.len(), 1);
        assert_eq!(diff.modified[0].changes.len(), 1);
        assert_eq!(diff.ignored_only_count, 0);
    }

    #[test]
    fn ignored_columns_stay_in_row_values_for_display_and_sync() {
        let diff = compare_data_rows(CompareDataRowsOptions {
            columns: vec!["id".to_string(), "name".to_string(), "version".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: vec!["version".to_string()],
            source_rows: vec![vec![json!(1), json!("Ada"), json!(7)]],
            target_rows: Vec::new(),
        })
        .expect("data comparison should succeed");

        // The added row carries the ignored column's real value so generated INSERTs
        // keep it and NOT NULL columns without defaults do not break the sync.
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].values.get("version"), Some(&json!(7)));
    }

    #[test]
    fn sync_sql_skips_ignored_columns_on_update_but_keeps_them_on_insert() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            table_name: "items".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "name".to_string(), "version".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: vec!["version".to_string()],
            column_info: Vec::new(),
            source_rows: vec![
                vec![json!(1), json!("Ada"), json!(9)],
                vec![json!(2), json!("Bob"), json!(3)],
                vec![json!(3), json!("Cara"), json!(5)],
            ],
            target_rows: vec![vec![json!(1), json!("Ada Lovelace"), json!(4)], vec![json!(2), json!("Bob"), json!(8)]],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        // Row 1 is modified by "name" only: the UPDATE must not rewrite "version".
        // Row 2 differs only in the ignored "version" column: no statement at all.
        // Row 3 is missing on the target: the INSERT keeps "version" with its value.
        assert_eq!(
            preparation.sync_statements,
            vec![
                "INSERT INTO \"public\".\"items\" (\"id\", \"name\", \"version\") VALUES (3, 'Cara', 5);",
                "UPDATE \"public\".\"items\" SET \"name\" = 'Ada' WHERE \"id\" = 1;",
            ]
        );
        assert_eq!(preparation.result.ignored_only_count, 1);
        assert_eq!(preparation.result.modified.len(), 1);
    }

    #[test]
    fn oracle_family_inserts_one_added_row_per_statement() {
        // Oracle-family servers accept a single row per `INSERT … VALUES`, so the
        // batched list raised `ORA-00933: SQL command not properly ended` (#15442).
        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let preparation = prepare_data_compare(DataComparePreparationOptions {
                source_column_types: Vec::new(),
                target_column_types: Vec::new(),
                value_comparison: Default::default(),
                table_name: "role_oper_func".to_string(),
                schema: Some("HOPS".to_string()),
                columns: vec!["ROLE_ID".to_string(), "OPER_ID".to_string(), "FUNC_ID".to_string()],
                key_columns: vec!["ROLE_ID".to_string(), "OPER_ID".to_string(), "FUNC_ID".to_string()],
                ignored_columns: Vec::new(),
                column_info: Vec::new(),
                source_rows: vec![
                    vec![json!(1), json!(2), json!(10)],
                    vec![json!(1), json!(2), json!(11)],
                    vec![json!(1), json!(2), json!(12)],
                ],
                target_rows: Vec::new(),
                database_type: Some(database_type),
            })
            .expect("data compare preparation should succeed");

            assert_eq!(
                preparation.sync_statements,
                vec![
                    "INSERT INTO \"HOPS\".\"role_oper_func\" (\"ROLE_ID\", \"OPER_ID\", \"FUNC_ID\") \
                     VALUES (1, 2, 10);",
                    "INSERT INTO \"HOPS\".\"role_oper_func\" (\"ROLE_ID\", \"OPER_ID\", \"FUNC_ID\") \
                     VALUES (1, 2, 11);",
                    "INSERT INTO \"HOPS\".\"role_oper_func\" (\"ROLE_ID\", \"OPER_ID\", \"FUNC_ID\") \
                     VALUES (1, 2, 12);",
                ],
                "{database_type:?}"
            );
        }
    }

    #[test]
    fn generates_data_synchronization_sql() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "users".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "name".to_string(), "active".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: Vec::new(),
            source_rows: vec![vec![json!(1), json!("Ada"), json!(true)], vec![json!(2), json!("Bob"), json!(false)]],
            target_rows: vec![
                vec![json!(1), json!("Ada Lovelace"), json!(true)],
                vec![json!(3), json!("Cara"), json!(true)],
            ],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_sql,
            [
                "INSERT INTO \"public\".\"users\" (\"id\", \"name\", \"active\") VALUES (2, 'Bob', FALSE);",
                "UPDATE \"public\".\"users\" SET \"name\" = 'Ada' WHERE \"id\" = 1;",
                "DELETE FROM \"public\".\"users\" WHERE \"id\" = 3;",
            ]
            .join("\n")
        );
        assert_eq!(preparation.sync_statements.len(), 3);
    }

    #[test]
    fn sqlserver_sync_writes_no_rowversion_or_computed_columns() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "t".to_string(),
            schema: Some("dbo".to_string()),
            columns: ["id", "name", "version", "total"].map(String::from).to_vec(),
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column("id", "int"),
                data_compare_column("name", "nvarchar"),
                data_compare_column("version", "timestamp"),
                data_compare_column_with_extra("total", "int", "computed"),
            ],
            // Row 2 differs only in what the server fills in; row 3 differs in a writable column too.
            source_rows: vec![
                vec![json!(1), json!("a"), json!("0x01"), json!(1)],
                vec![json!(2), json!("b"), json!("0x02"), json!(2)],
                vec![json!(3), json!("new"), json!("0x03"), json!(3)],
            ],
            target_rows: vec![
                vec![json!(2), json!("b"), json!("0xff"), json!(9)],
                vec![json!(3), json!("old"), json!("0xff"), json!(9)],
            ],
            database_type: Some(DatabaseType::SqlServer),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_sql,
            "INSERT INTO [dbo].[t] ([id], [name]) VALUES (1, N'a');\nUPDATE [dbo].[t] SET [name] = N'new' WHERE [id] = 3;"
        );
    }

    #[test]
    fn sqlserver_rowversion_match_keys_keep_compare_read_only() {
        for data_type in ["timestamp", "rowversion"] {
            let columns = vec!["version".to_string(), "name".to_string()];
            let key_columns = vec!["version".to_string()];
            let column_info = vec![data_compare_column("version", data_type), data_compare_column("name", "nvarchar")];
            let preparation = prepare_data_compare(DataComparePreparationOptions {
                source_column_types: Vec::new(),
                target_column_types: Vec::new(),
                value_comparison: Default::default(),
                ignored_columns: Vec::new(),
                table_name: "t".to_string(),
                schema: Some("dbo".to_string()),
                columns: columns.clone(),
                key_columns: key_columns.clone(),
                column_info: column_info.clone(),
                source_rows: vec![vec![json!("0x0000000000000001"), json!("Ada")]],
                target_rows: vec![vec![json!("0x0000000000000002"), json!("Ada")]],
                database_type: Some(DatabaseType::SqlServer),
            })
            .unwrap();

            assert_eq!(preparation.result.added.len(), 1);
            assert_eq!(preparation.result.removed.len(), 1);
            assert!(preparation.sync_statements.is_empty());

            let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
                tables: vec![DataCompareSyncPlanTableOptions {
                    table_name: "t".to_string(),
                    schema: Some("dbo".to_string()),
                    columns,
                    key_columns,
                    column_info,
                    diff: preparation.result,
                    database_type: Some(DatabaseType::SqlServer),
                    pre_sync_statements: Vec::new(),
                    sync_eligible: true,
                }],
            });
            assert_eq!((plan.insert_count, plan.delete_count, plan.statement_count), (0, 0, 0));
        }
    }

    #[test]
    fn kingbase_sync_omits_generated_columns_and_overrides_identity_columns() {
        // #17542: KingbaseES shares PostgreSQL's OVERRIDING SYSTEM VALUE
        // requirement for GENERATED ALWAYS AS IDENTITY columns.
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "generated_column_sync_test".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "quantity".to_string(), "total_price".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "bigint", "generated always as identity"),
                data_compare_column("quantity", "integer"),
                data_compare_column_with_extra(
                    "total_price",
                    "numeric(12,2)",
                    "generated always as (quantity * 3.50) stored",
                ),
            ],
            source_rows: vec![vec![json!(1), json!(2), json!(7.0)], vec![json!(2), json!(3), json!(10.5)]],
            target_rows: vec![vec![json!(2), json!(1), json!(3.5)]],
            database_type: Some(DatabaseType::Kingbase),
        })
        .expect("data compare preparation should succeed");

        let expected_sequence_sync =
            kingbase_sequence_sync_statement("\"public\".\"generated_column_sync_test\"", "id");
        assert!(
            expected_sequence_sync
                .contains("pg_catalog.pg_get_serial_sequence('\"public\".\"generated_column_sync_test\"', 'id')"),
            "{expected_sequence_sync}"
        );
        assert!(expected_sequence_sync.contains("ALTER SEQUENCE "), "{expected_sequence_sync}");
        assert!(!expected_sequence_sync.contains("setval("), "{expected_sequence_sync}");
        assert_eq!(
            preparation.sync_sql,
            format!(
                "{}\n{};\n{}",
                "INSERT INTO \"public\".\"generated_column_sync_test\" (\"id\", \"quantity\") OVERRIDING SYSTEM VALUE VALUES (1, 2);",
                expected_sequence_sync,
                "UPDATE \"public\".\"generated_column_sync_test\" SET \"quantity\" = 3 WHERE \"id\" = 2;"
            )
        );
    }

    #[test]
    fn kingbase_sync_sequence_sync_is_forward_only_for_serial_and_identity_columns() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "migration".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "legacy_id".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "integer", "generated always as identity"),
                DataGridColumnInfo {
                    column_default: Some("nextval('legacy_seq'::regclass)".to_string()),
                    ..data_compare_column("legacy_id", "bigint")
                },
            ],
            source_rows: vec![vec![json!(5), json!(9)]],
            target_rows: Vec::new(),
            database_type: Some(DatabaseType::Kingbase),
        })
        .expect("data compare preparation should succeed");

        let reset_statements: Vec<&String> =
            preparation.sync_statements.iter().filter(|statement| statement.starts_with("DO ")).collect();
        assert_eq!(reset_statements.len(), 2);
        for statement in reset_statements {
            assert!(statement.starts_with("DO $dbx_seq$\n"), "{statement}");
            assert!(statement.contains("ALTER SEQUENCE "), "{statement}");
            assert!(statement.contains("RESTART WITH "), "{statement}");
            assert!(statement.contains("PERFORM pg_catalog.nextval(dbx_sequence)"), "{statement}");
            assert!(!statement.contains("setval("), "{statement}");
            assert!(statement.contains("dbx_increment > 0 AND dbx_edge >= dbx_next"), "{statement}");
            assert!(statement.contains("dbx_increment < 0 AND dbx_edge <= dbx_next"), "{statement}");
            assert!(statement.ends_with("$dbx_seq$;"), "{statement}");
        }
    }

    #[test]
    fn postgres_sync_omits_generated_columns_but_keeps_identity_columns() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "generated_column_sync_test".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "quantity".to_string(), "total_price".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "bigint", "generated always as identity"),
                data_compare_column("quantity", "integer"),
                data_compare_column_with_extra(
                    "total_price",
                    "numeric(12,2)",
                    "generated always as (quantity * 3.50) stored",
                ),
            ],
            source_rows: vec![vec![json!(1), json!(2), json!(7.0)], vec![json!(2), json!(3), json!(10.5)]],
            target_rows: vec![vec![json!(2), json!(1), json!(3.5)]],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_sql,
            [
                "INSERT INTO \"public\".\"generated_column_sync_test\" (\"id\", \"quantity\") OVERRIDING SYSTEM VALUE VALUES (1, 2);",
                "SELECT setval(pg_get_serial_sequence('\"public\".\"generated_column_sync_test\"', 'id')::regclass, GREATEST(COALESCE(MAX(\"id\"::bigint), 0), 1), MAX(\"id\"::bigint) IS NOT NULL) FROM \"public\".\"generated_column_sync_test\";",
                "UPDATE \"public\".\"generated_column_sync_test\" SET \"quantity\" = 3 WHERE \"id\" = 2;",
            ]
            .join("\n")
        );
    }

    #[test]
    fn postgres_sync_resets_serial_sequences_after_inserts() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "migration".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "legacy_id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "integer", "serial"),
                DataGridColumnInfo {
                    column_default: Some("nextval('legacy_seq'::regclass)".to_string()),
                    ..data_compare_column("legacy_id", "bigint")
                },
                data_compare_column("name", "text"),
            ],
            source_rows: vec![vec![json!(5), json!(9), json!("add_column")]],
            target_rows: Vec::new(),
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_statements,
            vec![
                "INSERT INTO \"public\".\"migration\" (\"id\", \"legacy_id\", \"name\") VALUES (5, 9, 'add_column');",
                "SELECT setval(pg_get_serial_sequence('\"public\".\"migration\"', 'id')::regclass, GREATEST(COALESCE(MAX(\"id\"::bigint), 0), 1), MAX(\"id\"::bigint) IS NOT NULL) FROM \"public\".\"migration\";",
                "SELECT setval(pg_get_serial_sequence('\"public\".\"migration\"', 'legacy_id')::regclass, GREATEST(COALESCE(MAX(\"legacy_id\"::bigint), 0), 1), MAX(\"legacy_id\"::bigint) IS NOT NULL) FROM \"public\".\"migration\";",
            ]
        );
    }

    #[test]
    fn postgres_sync_sequence_reset_casts_non_integer_columns_to_bigint() {
        // A nextval-backed column does not have to be an integer column; without the
        // ::bigint cast COALESCE(MAX(text), 0) fails to resolve types at run time.
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "legacy_shapes".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "legacy_ref".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "integer", "serial"),
                DataGridColumnInfo {
                    column_default: Some("nextval('legacy_ref_seq'::regclass)::text".to_string()),
                    ..data_compare_column("legacy_ref", "text")
                },
            ],
            source_rows: vec![vec![json!(1), json!("7")]],
            target_rows: Vec::new(),
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        let reset = preparation
            .sync_statements
            .iter()
            .find(|statement| statement.contains("setval") && statement.contains("\"legacy_ref\""))
            .expect("sequence reset for legacy_ref");
        assert_eq!(
            *reset,
            "SELECT setval(pg_get_serial_sequence('\"public\".\"legacy_shapes\"', 'legacy_ref')::regclass, GREATEST(COALESCE(MAX(\"legacy_ref\"::bigint), 0), 1), MAX(\"legacy_ref\"::bigint) IS NOT NULL) FROM \"public\".\"legacy_shapes\";"
        );
    }

    #[test]
    fn postgres_sync_skips_sequence_reset_without_inserts() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "migration".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "integer", "serial"),
                data_compare_column("name", "text"),
            ],
            source_rows: vec![vec![json!(1), json!("new")]],
            target_rows: vec![vec![json!(1), json!("old")], vec![json!(2), json!("gone")]],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        assert!(preparation.sync_statements.iter().all(|statement| !statement.contains("setval")));
    }

    #[test]
    fn sqlserver_sync_wraps_identity_inserts_with_identity_insert() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "migration".to_string(),
            schema: Some("dbo".to_string()),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column_with_extra("id", "int", "identity(1,1)"),
                data_compare_column("name", "nvarchar(100)"),
            ],
            source_rows: vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Bob")]],
            target_rows: vec![vec![json!(2), json!("Bobby")]],
            database_type: Some(DatabaseType::SqlServer),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_statements[0],
            "SET IDENTITY_INSERT [dbo].[migration] ON;\nINSERT INTO [dbo].[migration] ([id], [name]) VALUES (1, N'Ada');\nSET IDENTITY_INSERT [dbo].[migration] OFF;"
        );
        assert!(!preparation.sync_statements[1].contains("IDENTITY_INSERT"));
    }

    #[test]
    fn sqlserver_sync_skips_identity_insert_without_identity_columns() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "migration".to_string(),
            schema: Some("dbo".to_string()),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![data_compare_column("id", "int"), data_compare_column("name", "nvarchar(100)")],
            source_rows: vec![vec![json!(1), json!("Ada")]],
            target_rows: Vec::new(),
            database_type: Some(DatabaseType::SqlServer),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(
            preparation.sync_statements,
            vec!["INSERT INTO [dbo].[migration] ([id], [name]) VALUES (1, N'Ada');"]
        );
    }

    #[test]
    fn inserts_default_values_when_all_compared_columns_are_generated() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "generated_only_projection".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["computed_value".to_string()],
                key_columns: Vec::new(),
                column_info: vec![data_compare_column_with_extra(
                    "computed_value",
                    "integer",
                    "generated always as (base_value + 1) stored",
                )],
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![
                        DataCompareRow {
                            key: "0".to_string(),
                            key_values: HashMap::new(),
                            values: HashMap::from([(String::from("computed_value"), json!(2))]),
                        },
                        DataCompareRow {
                            key: "1".to_string(),
                            key_values: HashMap::new(),
                            values: HashMap::from([(String::from("computed_value"), json!(3))]),
                        },
                    ],
                    removed: Vec::new(),
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.insert_count, 2);
        assert_eq!(plan.statement_count, 2);
        assert_eq!(
            plan.sync_statements,
            vec![
                "INSERT INTO \"public\".\"generated_only_projection\" DEFAULT VALUES;",
                "INSERT INTO \"public\".\"generated_only_projection\" DEFAULT VALUES;",
            ]
        );
    }

    #[test]
    fn generated_only_changes_do_not_create_updates_or_increment_counts() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "generated_column_sync_test".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "total_price".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: vec![
                    data_compare_column("id", "bigint"),
                    data_compare_column_with_extra(
                        "total_price",
                        "numeric(12,2)",
                        "generated always as (quantity * unit_price) stored",
                    ),
                ],
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: Vec::new(),
                    removed: Vec::new(),
                    modified: vec![DataCompareModifiedRow {
                        key: "1".to_string(),
                        key_values: HashMap::from([(String::from("id"), json!(1))]),
                        source_values: HashMap::new(),
                        target_values: HashMap::new(),
                        changes: vec![DataCompareChangedCell {
                            column: "total_price".to_string(),
                            source: json!(7.0),
                            target: json!(8.0),
                            representation_only: false,
                        }],
                    }],
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.update_count, 0);
        assert_eq!(plan.statement_count, 0);
        assert!(plan.sync_sql.is_empty());
    }

    #[test]
    fn generated_only_changes_do_not_enter_batch_update_where_clauses() {
        let mut modified = (1..=200)
            .map(|id| DataCompareModifiedRow {
                key: id.to_string(),
                key_values: HashMap::from([(String::from("id"), json!(id))]),
                source_values: HashMap::new(),
                target_values: HashMap::new(),
                changes: vec![DataCompareChangedCell {
                    column: "quantity".to_string(),
                    source: json!(id + 1),
                    target: json!(id),
                    representation_only: false,
                }],
            })
            .collect::<Vec<_>>();
        modified.push(DataCompareModifiedRow {
            key: "999".to_string(),
            key_values: HashMap::from([(String::from("id"), json!(999))]),
            source_values: HashMap::new(),
            target_values: HashMap::new(),
            changes: vec![DataCompareChangedCell {
                column: "total_price".to_string(),
                source: json!(7.0),
                target: json!(8.0),
                representation_only: false,
            }],
        });
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "generated_column_sync_test".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "quantity".to_string(), "total_price".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: vec![
                    data_compare_column("id", "bigint"),
                    data_compare_column("quantity", "integer"),
                    data_compare_column_with_extra(
                        "total_price",
                        "numeric(12,2)",
                        "generated always as (quantity * unit_price) stored",
                    ),
                ],
                diff: DataCompareResult {
                    added: Vec::new(),
                    removed: Vec::new(),
                    modified,
                    ignored_only_count: 0,
                    representation_only_count: 0,
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.update_count, 200);
        assert_eq!(plan.statement_count, 1);
        assert!(!plan.sync_sql.contains("\"id\" = 999"));
        assert!(!plan.sync_sql.contains("\"total_price\""));
    }

    #[test]
    fn sync_keeps_legacy_writes_when_column_metadata_is_missing() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "generated_column_sync_test".to_string(),
            schema: Some("public".to_string()),
            columns: vec!["id".to_string(), "total_price".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: Vec::new(),
            source_rows: vec![vec![json!(1), json!(7.0)], vec![json!(2), json!(10.5)]],
            target_rows: vec![vec![json!(2), json!(9.0)]],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("data compare preparation should succeed");

        assert!(preparation.sync_sql.contains("(\"id\", \"total_price\") VALUES (1, 7.0)"));
        assert!(preparation.sync_sql.contains("SET \"total_price\" = 10.5 WHERE \"id\" = 2"));
    }

    #[test]
    fn generates_mysql_bit_synchronization_literals_without_string_quotes() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            value_comparison: Default::default(),
            ignored_columns: Vec::new(),
            table_name: "users".to_string(),
            schema: None,
            columns: vec!["id".to_string(), "enabled".to_string(), "flags".to_string()],
            key_columns: vec!["id".to_string()],
            column_info: vec![
                data_compare_column("id", "int"),
                data_compare_column("enabled", "bit(1)"),
                data_compare_column("flags", "bit(8)"),
            ],
            source_rows: vec![vec![json!(1), json!("0"), json!("10101010")]],
            target_rows: vec![vec![json!(1), json!("1"), json!("00000001")]],
            database_type: Some(DatabaseType::Mysql),
        })
        .expect("data compare preparation should succeed");

        assert_eq!(preparation.sync_sql, "UPDATE `users` SET `enabled` = 0, `flags` = b'10101010' WHERE `id` = 1;");
    }

    #[test]
    fn builds_batch_sync_plan_from_selected_diffs() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![DataCompareRow {
                        key: "1".to_string(),
                        key_values: HashMap::from([(String::from("id"), json!(1))]),
                        values: HashMap::from([(String::from("id"), json!(1)), (String::from("name"), json!("Ada"))]),
                    }],
                    removed: Vec::new(),
                    modified: vec![DataCompareModifiedRow {
                        key: "2".to_string(),
                        key_values: HashMap::from([(String::from("id"), json!(2))]),
                        source_values: HashMap::from([
                            (String::from("id"), json!(2)),
                            (String::from("name"), json!("Bob")),
                        ]),
                        target_values: HashMap::from([
                            (String::from("id"), json!(2)),
                            (String::from("name"), json!("Bobby")),
                        ]),
                        changes: vec![DataCompareChangedCell {
                            column: "name".to_string(),
                            source: json!("Bob"),
                            target: json!("Bobby"),
                            representation_only: false,
                        }],
                    }],
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.insert_count, 1);
        assert_eq!(plan.update_count, 1);
        assert_eq!(plan.delete_count, 0);
        assert_eq!(plan.statement_count, 2);
    }

    #[test]
    fn incomplete_comparisons_cannot_build_sync_statements() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![DataCompareRow {
                        key: "1".to_string(),
                        key_values: HashMap::from([(String::from("id"), json!(1))]),
                        values: HashMap::from([(String::from("id"), json!(1))]),
                    }],
                    removed: Vec::new(),
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: false,
            }],
        });

        assert_eq!(plan.statement_count, 0);
        assert!(plan.sync_statements.is_empty());
        assert!(plan.sync_sql.is_empty());
    }

    #[test]
    fn batches_added_rows_into_multi_value_insert_statements() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![
                        DataCompareRow {
                            key: "1".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(1))]),
                            values: HashMap::from([
                                (String::from("id"), json!(1)),
                                (String::from("name"), json!("Ada")),
                            ]),
                        },
                        DataCompareRow {
                            key: "2".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(2))]),
                            values: HashMap::from([
                                (String::from("id"), json!(2)),
                                (String::from("name"), json!("Bob")),
                            ]),
                        },
                    ],
                    removed: Vec::new(),
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.insert_count, 2);
        assert_eq!(plan.statement_count, 1);
        assert_eq!(plan.sync_sql, "INSERT INTO \"public\".\"users\" (\"id\", \"name\") VALUES (1, 'Ada'), (2, 'Bob');");
    }

    #[test]
    fn batches_modified_rows_into_case_update_statements() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: None,
                columns: vec!["id".to_string(), "name".to_string(), "active".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: Vec::new(),
                    removed: Vec::new(),
                    modified: vec![
                        DataCompareModifiedRow {
                            key: "1".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(1))]),
                            source_values: HashMap::new(),
                            target_values: HashMap::new(),
                            changes: vec![DataCompareChangedCell {
                                column: "name".to_string(),
                                source: json!("Ada"),
                                target: json!("Ada old"),
                                representation_only: false,
                            }],
                        },
                        DataCompareModifiedRow {
                            key: "2".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(2))]),
                            source_values: HashMap::new(),
                            target_values: HashMap::new(),
                            changes: vec![
                                DataCompareChangedCell {
                                    column: "name".to_string(),
                                    source: json!("Bob"),
                                    target: json!("Bob old"),
                                    representation_only: false,
                                },
                                DataCompareChangedCell {
                                    column: "active".to_string(),
                                    source: json!(false),
                                    target: json!(true),
                                    representation_only: false,
                                },
                            ],
                        },
                    ],
                },
                database_type: Some(DatabaseType::Mysql),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.update_count, 2);
        assert_eq!(plan.statement_count, 1);
        assert_eq!(
            plan.sync_sql,
            "UPDATE `users` SET `name` = CASE WHEN `id` = 1 THEN 'Ada' WHEN `id` = 2 THEN 'Bob' ELSE `name` END, `active` = CASE WHEN `id` = 2 THEN FALSE ELSE `active` END WHERE (`id` = 1) OR (`id` = 2);"
        );
    }

    #[test]
    fn batches_removed_rows_into_or_delete_statements() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: vec!["id".to_string()],
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: Vec::new(),
                    removed: vec![
                        DataCompareRow {
                            key: "1".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(1))]),
                            values: HashMap::new(),
                        },
                        DataCompareRow {
                            key: "2".to_string(),
                            key_values: HashMap::from([(String::from("id"), json!(2))]),
                            values: HashMap::new(),
                        },
                    ],
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.delete_count, 2);
        assert_eq!(plan.statement_count, 1);
        assert_eq!(plan.sync_sql, "DELETE FROM \"public\".\"users\" WHERE (\"id\" = 1) OR (\"id\" = 2);");
    }

    #[test]
    fn borrowed_sync_plan_builder_matches_owned_plan() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let key_columns = vec!["id".to_string()];
        let column_info = Vec::new();
        let pre_sync_statements = vec!["CREATE TABLE \"public\".\"users\" (\"id\" integer);".to_string()];
        let diff = DataCompareResult {
            ignored_only_count: 0,
            representation_only_count: 0,
            added: vec![DataCompareRow {
                key: "1".to_string(),
                key_values: HashMap::from([(String::from("id"), json!(1))]),
                values: HashMap::from([(String::from("id"), json!(1)), (String::from("name"), json!("Ada"))]),
            }],
            removed: vec![DataCompareRow {
                key: "3".to_string(),
                key_values: HashMap::from([(String::from("id"), json!(3))]),
                values: HashMap::from([(String::from("id"), json!(3)), (String::from("name"), json!("Cara"))]),
            }],
            modified: vec![DataCompareModifiedRow {
                key: "2".to_string(),
                key_values: HashMap::from([(String::from("id"), json!(2))]),
                source_values: HashMap::from([(String::from("id"), json!(2)), (String::from("name"), json!("Bob"))]),
                target_values: HashMap::from([(String::from("id"), json!(2)), (String::from("name"), json!("Bobby"))]),
                changes: vec![DataCompareChangedCell {
                    column: "name".to_string(),
                    source: json!("Bob"),
                    target: json!("Bobby"),
                    representation_only: false,
                }],
            }],
        };

        let owned_plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: columns.clone(),
                key_columns: key_columns.clone(),
                column_info: column_info.clone(),
                diff: diff.clone(),
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: pre_sync_statements.clone(),
                sync_eligible: true,
            }],
        });
        let borrowed_plan = build_data_compare_sync_plan_from_refs(&[DataCompareSyncPlanTableRef {
            table_name: "users",
            schema: Some("public"),
            columns: &columns,
            key_columns: &key_columns,
            column_info: &column_info,
            diff: &diff,
            database_type: Some(DatabaseType::Postgres),
            pre_sync_statements: &pre_sync_statements,
        }]);

        assert_eq!(borrowed_plan.insert_count, owned_plan.insert_count);
        assert_eq!(borrowed_plan.update_count, owned_plan.update_count);
        assert_eq!(borrowed_plan.delete_count, owned_plan.delete_count);
        assert_eq!(borrowed_plan.statement_count, owned_plan.statement_count);
        assert_eq!(borrowed_plan.sync_statements, owned_plan.sync_statements);
        assert_eq!(borrowed_plan.sync_sql, owned_plan.sync_sql);
    }

    #[test]
    fn build_sync_plan_keeps_missing_target_create_table_statement() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "users".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: Vec::new(),
                column_info: Vec::new(),
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![DataCompareRow {
                        key: "0".to_string(),
                        key_values: HashMap::new(),
                        values: HashMap::from([(String::from("id"), json!(1)), (String::from("name"), json!("Ada"))]),
                    }],
                    removed: Vec::new(),
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: vec!["CREATE TABLE \"public\".\"users\" (\"id\" integer);".to_string()],
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.insert_count, 1);
        assert_eq!(plan.statement_count, 2);
        assert!(plan.sync_sql.starts_with("CREATE TABLE"));
        assert!(plan.sync_sql.contains("INSERT INTO \"public\".\"users\""));
    }

    #[test]
    fn missing_target_plan_omits_generated_columns_from_followup_insert() {
        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "generated_column_sync_test".to_string(),
                schema: Some("public".to_string()),
                columns: vec!["id".to_string(), "quantity".to_string(), "total_price".to_string()],
                key_columns: Vec::new(),
                column_info: vec![
                    data_compare_column("id", "bigint"),
                    data_compare_column("quantity", "integer"),
                    data_compare_column_with_extra(
                        "total_price",
                        "numeric(12,2)",
                        "generated always as (quantity * unit_price) stored",
                    ),
                ],
                diff: DataCompareResult {
                    ignored_only_count: 0,
                    representation_only_count: 0,
                    added: vec![DataCompareRow {
                        key: "0".to_string(),
                        key_values: HashMap::new(),
                        values: HashMap::from([
                            (String::from("id"), json!(1)),
                            (String::from("quantity"), json!(2)),
                            (String::from("total_price"), json!(7.0)),
                        ]),
                    }],
                    removed: Vec::new(),
                    modified: Vec::new(),
                },
                database_type: Some(DatabaseType::Postgres),
                pre_sync_statements: vec![
                    "CREATE TABLE \"public\".\"generated_column_sync_test\" (\"id\" bigint);".to_string()
                ],
                sync_eligible: true,
            }],
        });

        assert_eq!(plan.insert_count, 1);
        assert_eq!(plan.statement_count, 2);
        assert!(plan.sync_sql.starts_with("CREATE TABLE"));
        assert!(plan.sync_sql.contains("(\"id\", \"quantity\") VALUES (1, 2)"));
        assert!(!plan.sync_sql.contains("\"total_price\") VALUES"));
    }

    #[test]
    fn requires_at_least_one_key_column() {
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string()],
            key_columns: Vec::new(),
            source_rows: vec![vec![json!(1)]],
            target_rows: vec![vec![json!(1)]],
        })
        .expect_err("missing key columns should fail");

        assert!(err.contains("At least one key column"));
    }

    #[test]
    fn rejects_duplicate_row_keys_with_key_column_context() {
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![vec![json!(1), json!("Ada")], vec![json!(1), json!("Ada Clone")]],
            target_rows: vec![vec![json!(1), json!("Ada")]],
        })
        .expect_err("duplicate source keys should fail");

        assert!(err.contains("Duplicate source key for column(s) [id]: 1"), "{err}");
    }

    #[test]
    fn rejects_duplicate_target_keys_with_key_column_context() {
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![vec![json!(1), json!("Ada")]],
            target_rows: vec![vec![json!(1), json!("Ada")], vec![json!(1), json!("Ada Clone")]],
        })
        .expect_err("duplicate target keys should fail");

        assert!(err.contains("Duplicate target key for column(s) [id]: 1"), "{err}");
    }

    #[test]
    fn rejects_duplicate_composite_keys_with_both_columns_named() {
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["tenant_id".to_string(), "user_id".to_string(), "name".to_string()],
            key_columns: vec!["tenant_id".to_string(), "user_id".to_string()],
            source_rows: vec![
                vec![json!("A"), json!(1001), json!("Ada")],
                vec![json!("A"), json!(1001), json!("Ada Clone")],
            ],
            target_rows: vec![vec![json!("A"), json!(1001), json!("Ada")]],
        })
        .expect_err("duplicate composite source keys should fail");

        assert!(err.contains("Duplicate source key"), "{err}");
        assert!(err.contains("[tenant_id, user_id]"), "{err}");
        assert!(err.contains("[\"A\", 1001]"), "{err}");
    }

    #[test]
    fn sampled_rows_preserve_identical_duplicates_within_each_branch() {
        for strategy in [SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
            for label in ["source", "target"] {
                let branch_count = if strategy == SamplingStrategy::Hybrid { 3 } else { 2 };
                for branch in 0..branch_count {
                    let row = vec![json!(1), json!("Ada"), json!(branch.to_string())];
                    let kept = sampled_rows_for(&strategy, vec![row.clone(), row]);
                    assert_eq!(kept, vec![vec![json!(1), json!("Ada")]; 2]);
                    let unique = vec![vec![json!(1), json!("Ada")]];
                    let (source_rows, target_rows) = if label == "source" { (kept, unique) } else { (unique, kept) };
                    let result = compare_data_rows(CompareDataRowsOptions {
                        ignored_columns: Vec::new(),
                        columns: vec!["id".to_string(), "name".to_string()],
                        key_columns: vec!["id".to_string()],
                        source_rows,
                        target_rows,
                    });
                    assert!(
                        result.as_ref().is_err_and(|error| error.contains(&format!("Duplicate {label} key"))),
                        "{strategy:?} {label} branch {branch}: {result:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn sampled_rows_keep_maximum_branch_multiplicity_in_any_order() {
        let row = vec![json!(1), json!(null), json!({"nested": [1, 2]})];
        for strategy in [SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
            for branches in [["0", "1", "1", "0", "1"], ["1", "0", "1", "1", "0"]] {
                let tagged = branches
                    .into_iter()
                    .map(|branch| {
                        let mut tagged_row = row.clone();
                        tagged_row.push(json!(branch));
                        tagged_row
                    })
                    .collect();
                assert_eq!(sampled_rows_for(&strategy, tagged), vec![row.clone(); 3]);
            }
        }
    }

    #[test]
    fn sampled_rows_overlap_compares_on_either_side_without_internal_columns() {
        let rows = vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Bob")]];
        for strategy in [SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
            let branch_count = if strategy == SamplingStrategy::Hybrid { 3 } else { 2 };
            let mut tagged = Vec::new();
            for branch in 0..branch_count {
                for row in &rows {
                    let mut tagged_row = row.clone();
                    tagged_row.push(json!(branch.to_string()));
                    tagged.push(tagged_row);
                }
            }
            let kept = sampled_rows_for(&strategy, tagged);
            assert_eq!(kept, rows);
            for (source_rows, target_rows) in [(kept.clone(), rows.clone()), (rows.clone(), kept)] {
                let diff = compare_data_rows(CompareDataRowsOptions {
                    ignored_columns: Vec::new(),
                    columns: vec!["id".to_string(), "name".to_string()],
                    key_columns: vec!["id".to_string()],
                    source_rows,
                    target_rows,
                })
                .unwrap();
                assert!(diff.added.is_empty() && diff.removed.is_empty() && diff.modified.is_empty());
            }
        }
    }

    #[test]
    fn sampled_equal_row_counts_do_not_hide_identical_duplicates() {
        for strategy in [SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
            let source_rows = sampled_rows_for(
                &strategy,
                vec![
                    vec![json!(1), json!("Ada"), json!("0")],
                    vec![json!(1), json!("Ada"), json!("0")],
                    vec![json!(2), json!("Bob"), json!("0")],
                ],
            );
            let target_rows = sampled_rows_for(
                &strategy,
                vec![
                    vec![json!(1), json!("Ada"), json!("0")],
                    vec![json!(2), json!("Bob"), json!("0")],
                    vec![json!(2), json!("Bob"), json!("0")],
                ],
            );
            assert_eq!(source_rows.len(), target_rows.len());
            let error = compare_data_rows(CompareDataRowsOptions {
                ignored_columns: Vec::new(),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: vec!["id".to_string()],
                source_rows,
                target_rows,
            })
            .unwrap_err();
            assert!(error.contains("Duplicate source key"), "{error}");
        }
    }

    #[test]
    fn sampled_empty_rows_and_full_compare_keep_existing_behavior() {
        for strategy in [SamplingStrategy::Random, SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
            assert!(sampled_rows_for(&strategy, Vec::new()).is_empty());
        }
        for label in ["source", "target"] {
            let rows = vec![vec![json!(1), json!("Ada")]; 2];
            let (source_rows, target_rows) = if label == "source" { (rows, Vec::new()) } else { (Vec::new(), rows) };
            let error = compare_data_rows(CompareDataRowsOptions {
                ignored_columns: Vec::new(),
                columns: vec!["id".to_string(), "name".to_string()],
                key_columns: vec!["id".to_string()],
                source_rows,
                target_rows,
            })
            .unwrap_err();
            assert!(error.contains(&format!("Duplicate {label} key")), "{error}");
        }
    }

    #[test]
    fn sampling_sql_marks_only_multi_branch_queries() {
        use sqlparser::dialect::{
            Dialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect,
        };
        use sqlparser::parser::Parser;

        for database_type in [
            DatabaseType::Oracle,
            DatabaseType::OceanbaseOracle,
            DatabaseType::Dameng,
            DatabaseType::SqlServer,
            DatabaseType::Postgres,
            DatabaseType::Mysql,
            DatabaseType::Sqlite,
        ] {
            let dialect: Box<dyn Dialect> = match database_type {
                DatabaseType::SqlServer => Box::new(MsSqlDialect {}),
                DatabaseType::Mysql => Box::new(MySqlDialect {}),
                DatabaseType::Postgres => Box::new(PostgreSqlDialect {}),
                DatabaseType::Sqlite => Box::new(SQLiteDialect {}),
                _ => Box::new(GenericDialect {}),
            };
            for strategy in [SamplingStrategy::Random, SamplingStrategy::Hybrid, SamplingStrategy::ExtremeValues] {
                for columns in [Vec::new(), vec!["id".to_string(), "dbx_sample_branch".to_string()]] {
                    let sql = build_sampling_select_sql(
                        database_type,
                        "APP",
                        "EVENTS",
                        &columns,
                        &["id".to_string()],
                        &strategy,
                        10,
                    );
                    let branch_count = match strategy {
                        SamplingStrategy::Random => 0,
                        SamplingStrategy::Hybrid => 3,
                        SamplingStrategy::ExtremeValues => 2,
                    };
                    assert!(Parser::parse_sql(dialect.as_ref(), &sql).is_ok(), "{database_type:?}: {sql}");
                    assert_eq!(sql.matches("AS dbx_sample_branch").count(), branch_count, "{sql}");
                    for branch in 0..branch_count {
                        assert!(sql.contains(&format!("'{branch}' AS dbx_sample_branch")), "{sql}");
                    }
                    let keyless =
                        build_sampling_select_sql(database_type, "APP", "EVENTS", &columns, &[], &strategy, 10);
                    assert!(!keyless.contains("AS dbx_sample_branch"), "{keyless}");
                }
            }
        }
    }

    #[test]
    fn sampling_branch_overlap_is_not_reported_as_duplicate_key() {
        // Hybrid sampling merges three independent branches with UNION ALL:
        // random + head (key ASC extremes) + tail (key DESC extremes). The
        // random branch can pick the same physical row that the head/tail
        // branch already selected. Without deduplication the compare pipeline
        // mistakes the resulting duplicate row for a duplicate key in the
        // source table (issue #9095).
        let overlapped = vec![
            vec![json!(1), json!("Ada")],  // random branch
            vec![json!(2), json!("Bob")],  // random branch
            vec![json!(1), json!("Ada")],  // head branch - same physical row
            vec![json!(4), json!("Dora")], // tail branch
        ];
        let target_rows =
            vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Bob")], vec![json!(4), json!("Dora")]];

        // The raw multi-branch sampling result currently trips the duplicate
        // check - this is the #9095 false positive.
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: overlapped.clone(),
            target_rows: target_rows.clone(),
        })
        .expect_err("raw sampling overlap currently fails the duplicate check");
        assert!(err.contains("Duplicate source key for column(s) [id]: 1"), "{err}");

        // The sampled path must collapse identical rows (branch overlap) but
        // still compare the remaining sample successfully.
        let tagged = overlapped
            .into_iter()
            .zip(["0", "0", "1", "2"])
            .map(|(mut row, branch)| {
                row.push(json!(branch));
                row
            })
            .collect();
        let deduped = sampled_rows_for(&SamplingStrategy::Hybrid, tagged);
        assert_eq!(
            deduped,
            vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Bob")], vec![json!(4), json!("Dora")]]
        );

        let diff = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: deduped,
            target_rows,
        })
        .expect("deduplicated sampling overlap must compare successfully");
        assert!(diff.added.is_empty(), "{:?}", diff.added);
        assert!(diff.removed.is_empty(), "{:?}", diff.removed);
        assert!(diff.modified.is_empty(), "{:?}", diff.modified);
    }

    #[test]
    fn sampled_rows_dedupe_keeps_real_duplicate_rows() {
        // Two different rows sharing the key are a real duplicate in the
        // table - deduplication must keep both so the duplicate-key check
        // can still reject them.
        let rows = vec![vec![json!(100), json!("Row A")], vec![json!(100), json!("Row B")]];
        let tagged = rows
            .iter()
            .cloned()
            .map(|mut row| {
                row.push(json!("0"));
                row
            })
            .collect();
        let kept = sampled_rows_for(&SamplingStrategy::Hybrid, tagged);
        assert_eq!(kept, rows);

        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: kept,
            target_rows: vec![vec![json!(100), json!("Row A")]],
        })
        .expect_err("real duplicate keys must still be rejected after dedupe");
        assert!(err.contains("Duplicate source key for column(s) [id]: 100"), "{err}");
    }

    #[test]
    fn random_sampling_rows_are_not_deduplicated() {
        // A single-branch random sample cannot fabricate duplicates, so two
        // identical rows in its result are a real duplicate in the table and
        // must not be hidden by the sampled path.
        let rows = vec![vec![json!(7), json!("Same")], vec![json!(7), json!("Same")]];
        let kept = sampled_rows_for(&SamplingStrategy::Random, rows.clone());
        assert_eq!(kept, rows);

        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: rows,
            target_rows: vec![vec![json!(7), json!("Same")]],
        })
        .expect_err("random sampling must keep real duplicates visible");
        assert!(err.contains("Duplicate source key"), "{err}");
    }

    #[test]
    fn bigint_keys_beyond_js_safe_range_remain_distinct() {
        // BIGINT values outside the JS safe integer range arrive as exact
        // strings (safe_i64_to_json). Two adjacent values must stay two
        // different keys - collapsing them would corrupt the compare.
        let big_a = json!("-9222269855922960743");
        let big_b = json!("-9222269855922960742");

        let no_diff = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![vec![big_a.clone(), json!("Alpha")]],
            target_rows: vec![vec![big_a.clone(), json!("Alpha")]],
        })
        .expect("identical bigint keys must not produce differences");
        assert!(no_diff.added.is_empty() && no_diff.removed.is_empty() && no_diff.modified.is_empty());

        let diff = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![vec![big_b.clone(), json!("Beta")]],
            target_rows: vec![vec![big_a, json!("Alpha")]],
        })
        .expect("adjacent bigint keys must compare successfully");
        assert_eq!(diff.added.len(), 1, "adjacent key must be a different key");
        assert_eq!(diff.removed.len(), 1, "adjacent key must be a different key");
    }

    /// `JSON.parse` in the webview reads every number as a double.
    fn through_webview(diff: &DataCompareResult) -> DataCompareResult {
        fn read(value: &mut Value) {
            match value {
                Value::Number(number) => {
                    let parsed = number.as_f64().unwrap();
                    if parsed.fract() != 0.0 || parsed.abs() > 9_007_199_254_740_991.0 {
                        *value = json!(parsed);
                    }
                }
                Value::Array(values) => values.iter_mut().for_each(read),
                Value::Object(entries) => entries.values_mut().for_each(read),
                _ => {}
            }
        }

        let mut wire = serde_json::to_value(diff).unwrap();
        read(&mut wire);
        serde_json::from_value(wire).unwrap()
    }

    #[test]
    fn numbers_beyond_double_precision_survive_the_webview() {
        let row = |id: &str, amount: &str| -> Vec<Value> {
            vec![serde_json::from_str(id).unwrap(), serde_json::from_str(amount).unwrap()]
        };
        let diff = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["ID".to_string(), "AMOUNT".to_string()],
            key_columns: vec!["ID".to_string()],
            source_rows: vec![row("37261125100000006601", "12345678901234567.89"), row("37261125100000006602", "1.50")],
            target_rows: vec![
                row("37261125100000006602", "12345678901234567.88"),
                row("37261125100000006678", "0.5"),
                row("37261125100000006679", "7"),
            ],
        })
        .unwrap();

        let plan = build_data_compare_sync_plan(DataCompareSyncPlanOptions {
            tables: vec![DataCompareSyncPlanTableOptions {
                table_name: "ZER3".to_string(),
                schema: None,
                columns: vec!["ID".to_string(), "AMOUNT".to_string()],
                key_columns: vec!["ID".to_string()],
                column_info: vec![
                    data_compare_column("ID", "NUMBER(20)"),
                    data_compare_column("AMOUNT", "NUMBER(20,2)"),
                ],
                diff: through_webview(&diff),
                database_type: Some(DatabaseType::OceanbaseOracle),
                pre_sync_statements: Vec::new(),
                sync_eligible: true,
            }],
        });

        assert_eq!(
            plan.sync_statements,
            [
                "INSERT INTO \"ZER3\" (\"ID\", \"AMOUNT\") VALUES (37261125100000006601, 12345678901234567.89);",
                "UPDATE \"ZER3\" SET \"AMOUNT\" = 1.5 WHERE \"ID\" = 37261125100000006602;",
                "DELETE FROM \"ZER3\" WHERE (\"ID\" = 37261125100000006678) OR (\"ID\" = 37261125100000006679);",
            ]
        );
    }

    #[test]
    fn bigint_duplicate_error_reports_exact_string_key() {
        let err = compare_data_rows(CompareDataRowsOptions {
            ignored_columns: Vec::new(),
            columns: vec!["id".to_string(), "name".to_string()],
            key_columns: vec!["id".to_string()],
            source_rows: vec![
                vec![json!("-9222269855922960743"), json!("A")],
                vec![json!("-9222269855922960743"), json!("B")],
            ],
            target_rows: vec![vec![json!("-9222269855922960743"), json!("A")]],
        })
        .expect_err("duplicate bigint keys should fail");
        assert!(err.contains("Duplicate source key for column(s) [id]: \"-9222269855922960743\""), "{err}");
    }

    #[test]
    fn builds_keyset_page_sql_for_sqlserver() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let keys = vec!["id".to_string()];
        assert_eq!(
            build_keyset_data_compare_select_sql(DatabaseType::SqlServer, "dbo", "users", &columns, &keys, 500, None),
            "SELECT TOP 500 [id], [name] FROM [dbo].[users] ORDER BY [id] ASC"
        );
        let boundary = keyset_boundary_literals(DatabaseType::SqlServer, &[json!(42), json!("x")], &[0]).unwrap();
        assert_eq!(
            build_keyset_data_compare_select_sql(
                DatabaseType::SqlServer,
                "dbo",
                "users",
                &columns,
                &keys,
                500,
                Some(&boundary)
            ),
            "SELECT TOP 500 [id], [name] FROM [dbo].[users] WHERE [id] > 42 ORDER BY [id] ASC"
        );
    }

    #[test]
    fn builds_keyset_page_sql_for_composite_keys() {
        let columns = vec!["a".to_string(), "b".to_string(), "v".to_string()];
        let keys = vec!["a".to_string(), "b".to_string()];
        let row = [json!(1), json!("o'k"), json!("v")];
        let mssql = keyset_boundary_literals(DatabaseType::SqlServer, &row, &[0, 1]).unwrap();
        assert_eq!(
            build_keyset_data_compare_select_sql(DatabaseType::SqlServer, "dbo", "t", &columns, &keys, 10, Some(&mssql)),
            "SELECT TOP 10 [a], [b], [v] FROM [dbo].[t] WHERE ([a] > 1) OR ([a] = 1 AND [b] > N'o''k') ORDER BY [a] ASC, [b] ASC"
        );
        let pg = keyset_boundary_literals(DatabaseType::Postgres, &row, &[0, 1]).unwrap();
        assert_eq!(
            build_keyset_data_compare_select_sql(DatabaseType::Postgres, "public", "t", &columns, &keys, 10, Some(&pg)),
            "SELECT \"a\", \"b\", \"v\" FROM \"public\".\"t\" WHERE (\"a\", \"b\") > (1, 'o''k') ORDER BY \"a\" ASC, \"b\" ASC LIMIT 10;"
        );
    }

    #[test]
    fn keyset_paging_only_applies_to_supported_databases_with_selected_keys() {
        let columns = vec!["id".to_string(), "name".to_string()];
        let keys = vec!["id".to_string()];
        assert_eq!(keyset_key_indexes(DatabaseType::Postgres, &columns, &keys), Some(vec![0]));
        assert_eq!(keyset_key_indexes(DatabaseType::SqlServer, &columns, &keys), Some(vec![0]));
        assert_eq!(keyset_key_indexes(DatabaseType::Mysql, &columns, &keys), None);
        assert_eq!(keyset_key_indexes(DatabaseType::Postgres, &columns, &[]), None);
        assert_eq!(keyset_key_indexes(DatabaseType::Postgres, &[], &keys), None);
    }

    #[test]
    fn keyset_boundary_rejects_null_and_structured_keys() {
        assert_eq!(keyset_boundary_literals(DatabaseType::Postgres, &[Value::Null], &[0]), None);
        assert_eq!(keyset_boundary_literals(DatabaseType::Postgres, &[json!({"a": 1})], &[0]), None);
        assert_eq!(keyset_boundary_literals(DatabaseType::Postgres, &[json!(1)], &[3]), None);
    }

    #[tokio::test]
    async fn tdengine_jdbc_comparison_uses_the_selected_database() {
        let directory = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&directory.path().join("state.db")).await.unwrap();
        let state = AppState::new(storage);
        let config: crate::models::connection::ConnectionConfig = serde_json::from_value(json!({
            "id": "compare", "name": "compare", "db_type": "jdbc", "driver_profile": "tdengine",
            "host": "localhost", "port": 6041, "username": "", "password": "", "database": ""
        }))
        .unwrap();
        state.configs.write().await.insert(config.id.clone(), config);
        let dialect = connection_database_type(&state, "compare").await.unwrap();
        assert_eq!(dialect, DatabaseType::Tdengine);
        ensure_data_compare_supported(dialect, "source").unwrap();
        let schema = compare_table_schema(dialect, "metrics", String::new());
        for sql in [
            build_count_table_sql(Some(dialect), Some(&schema), "meters"),
            build_data_compare_select_sql(dialect, &schema, "meters", &[], &[], 20, 0),
            build_sampling_select_sql(dialect, &schema, "meters", &[], &[], &SamplingStrategy::Hybrid, 20),
        ] {
            assert!(sql.contains("FROM `metrics`.`meters`"), "{sql}");
        }
        assert_eq!(compare_table_schema(DatabaseType::Postgres, "metrics", "public".into()), "public");
    }

    #[test]
    fn builds_backend_table_select_sql_with_explicit_columns_and_key_order() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Postgres,
                "public",
                "users",
                &["id".to_string(), "name".to_string()],
                &["id".to_string()],
                1000,
                0,
            ),
            "SELECT \"id\", \"name\" FROM \"public\".\"users\" ORDER BY \"id\" ASC LIMIT 1000;"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_sqlserver_limit_syntax() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::SqlServer,
                "dbo",
                "users",
                &["id".to_string(), "name".to_string()],
                &["id".to_string()],
                50,
                0,
            ),
            "SELECT TOP 50 [id], [name] FROM [dbo].[users] ORDER BY [id] ASC"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_teradata_top_and_row_number_pages() {
        // #14604: Teradata rejects `LIMIT`; bounded reads cap with `TOP n` and page
        // past the first batch through a `ROW_NUMBER()` derived table.
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Teradata,
                "sales",
                "orders",
                &["id".to_string(), "name".to_string()],
                &["id".to_string()],
                500,
                0,
            ),
            "SELECT TOP 500 \"id\", \"name\" FROM \"sales\".\"orders\" ORDER BY \"id\" ASC"
        );
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Teradata,
                "sales",
                "orders",
                &["id".to_string(), "name".to_string()],
                &["id".to_string()],
                500,
                500,
            ),
            "SELECT * FROM (SELECT \"id\", \"name\", ROW_NUMBER() OVER (ORDER BY \"id\" ASC) AS \"__dbx_row_num\" FROM \"sales\".\"orders\") \"dbx_page\" WHERE \"__dbx_row_num\" > 500 AND \"__dbx_row_num\" <= 1000 ORDER BY \"__dbx_row_num\""
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_firebird_rows_syntax() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Firebird,
                "ignored",
                "USERS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                50,
            ),
            "SELECT \"ID\", \"NAME\" FROM \"USERS\" ORDER BY \"ID\" ASC ROWS 51 TO 75"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_iris_offset_pages() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Iris,
                "APP",
                "USERS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                50,
            ),
            "SELECT * FROM (SELECT TOP 75 ID, NAME FROM APP.USERS ORDER BY ID ASC) WHERE %VID > 50"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_iris_first_page() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Iris,
                "SQLUser",
                "Users",
                &["ID".to_string(), "Name".to_string()],
                &["ID".to_string()],
                25,
                0,
            ),
            "SELECT TOP 25 ID, Name FROM SQLUser.Users ORDER BY ID ASC"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_iris_delimited_names() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Iris,
                "My Schema",
                "User\"Events",
                &["Event ID".to_string(), "User\"Name".to_string()],
                &["Event ID".to_string(), "User\"Name".to_string()],
                25,
                50,
            ),
            "SELECT * FROM (SELECT TOP 75 \"Event ID\", \"User\"\"Name\" FROM \"My Schema\".\"User\"\"Events\" ORDER BY \"Event ID\" ASC, \"User\"\"Name\" ASC) WHERE %VID > 50"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_jdbc_without_schema_qualification() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Jdbc,
                "APP",
                "USERS",
                &["ID".to_string()],
                &["ID".to_string()],
                25,
                0,
            ),
            "SELECT ID FROM USERS ORDER BY ID ASC;"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_oceanbase_oracle_rownum_pages() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::OceanbaseOracle,
                "APP",
                "EVENTS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                0,
            ),
            "SELECT \"ID\", \"NAME\" FROM (SELECT \"ID\", \"NAME\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC) WHERE ROWNUM <= 25"
        );
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::OceanbaseOracle,
                "APP",
                "EVENTS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                50,
            ),
            "SELECT \"ID\", \"NAME\" FROM (SELECT dbx_inner.*, ROWNUM AS \"__dbx_row_num\" FROM (SELECT \"ID\", \"NAME\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC) dbx_inner WHERE ROWNUM <= 75) WHERE \"__dbx_row_num\" > 50"
        );
    }

    #[test]
    fn shared_sql_dialect_helpers_build_data_compare_table_sql() {
        use crate::sql_dialect::build_count_table_sql as build_shared_count_table_sql;

        assert_eq!(
            build_shared_count_table_sql(Some(DatabaseType::Postgres), Some("public"), "users"),
            "SELECT COUNT(*) AS row_count FROM \"public\".\"users\""
        );
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Oracle,
                "APP",
                "EVENTS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                0,
            ),
            "SELECT \"ID\", \"NAME\" FROM (SELECT \"ID\", \"NAME\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC) WHERE ROWNUM <= 25"
        );
    }

    #[test]
    fn builds_backend_table_select_sql_for_oracle11g_rownum_offset_pages() {
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Oracle,
                "APP",
                "EVENTS",
                &["ID".to_string(), "NAME".to_string()],
                &["ID".to_string()],
                25,
                50,
            ),
            "SELECT \"ID\", \"NAME\" FROM (SELECT dbx_inner.*, ROWNUM AS \"__dbx_row_num\" FROM (SELECT \"ID\", \"NAME\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC) dbx_inner WHERE ROWNUM <= 75) WHERE \"__dbx_row_num\" > 50"
        );
    }

    #[test]
    fn builds_oracle_rownum_pages_with_composite_key_and_long_projection() {
        let columns = ["ID".to_string(), "TENANT_ID".to_string(), "NAME".to_string(), "CREATED_AT".to_string()];
        let key_columns = ["ID".to_string(), "TENANT_ID".to_string()];

        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Oracle,
                "APP",
                "EVENTS",
                &columns,
                &key_columns,
                25,
                0,
            ),
            "SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC, \"TENANT_ID\" ASC) WHERE ROWNUM <= 25"
        );
        assert_eq!(
            build_data_compare_select_sql(
                DatabaseType::Oracle,
                "APP",
                "EVENTS",
                &columns,
                &key_columns,
                25,
                50,
            ),
            "SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM (SELECT dbx_inner.*, ROWNUM AS \"__dbx_row_num\" FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC, \"TENANT_ID\" ASC) dbx_inner WHERE ROWNUM <= 75) WHERE \"__dbx_row_num\" > 50"
        );
    }

    #[test]
    fn builds_oracle_hybrid_sampling_sql_without_limit_or_as_alias() {
        let sql = build_sampling_select_sql(
            DatabaseType::Oracle,
            "APP",
            "EVENTS",
            &["ID".to_string(), "TENANT_ID".to_string(), "NAME".to_string(), "CREATED_AT".to_string()],
            &["ID".to_string(), "TENANT_ID".to_string()],
            &SamplingStrategy::Hybrid,
            10,
        );

        assert_eq!(
            sql,
            "SELECT dbx_sample.*, '0' AS dbx_sample_branch FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM \"APP\".\"EVENTS\" ORDER BY DBMS_RANDOM.VALUE) WHERE ROWNUM <= 5) dbx_sample UNION ALL SELECT dbx_sample.*, '1' AS dbx_sample_branch FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" ASC, \"TENANT_ID\" ASC) WHERE ROWNUM <= 2) dbx_sample UNION ALL SELECT dbx_sample.*, '2' AS dbx_sample_branch FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM (SELECT \"ID\", \"TENANT_ID\", \"NAME\", \"CREATED_AT\" FROM \"APP\".\"EVENTS\" ORDER BY \"ID\" DESC, \"TENANT_ID\" DESC) WHERE ROWNUM <= 3) dbx_sample"
        );
        assert!(!sql.contains(" LIMIT "));
        assert!(!sql.contains(") AS "));
    }

    #[test]
    fn builds_oracle_family_hybrid_sampling_sql_with_rownum() {
        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle, DatabaseType::Dameng] {
            let sql = build_sampling_select_sql(
                database_type,
                "APP",
                "EVENTS",
                &["ID".to_string(), "TENANT_ID".to_string()],
                &["ID".to_string(), "TENANT_ID".to_string()],
                &SamplingStrategy::Hybrid,
                10,
            );

            assert!(!sql.contains(" LIMIT "), "{database_type:?}: {sql}");
            assert!(!sql.contains(") AS "), "{database_type:?}: {sql}");
            assert_eq!(sql.matches("ROWNUM <= ").count(), 3, "{database_type:?}: {sql}");
        }
    }

    #[test]
    fn builds_sqlserver_hybrid_sampling_sql_with_top_for_cross_database_source() {
        let sql = build_sampling_select_sql(
            DatabaseType::SqlServer,
            "dbo",
            "EVENTS",
            &["id".to_string(), "tenant_id".to_string(), "name".to_string()],
            &["id".to_string(), "tenant_id".to_string()],
            &SamplingStrategy::Hybrid,
            10,
        );

        assert!(sql.contains("TABLESAMPLE (5 ROWS)"));
        assert!(sql
            .contains("SELECT TOP 2 [id], [tenant_id], [name] FROM [dbo].[EVENTS] ORDER BY [id] ASC, [tenant_id] ASC"));
        assert!(sql.contains(
            "SELECT TOP 3 [id], [tenant_id], [name] FROM [dbo].[EVENTS] ORDER BY [id] DESC, [tenant_id] DESC"
        ));
        assert!(!sql.contains(" LIMIT "));
    }

    #[test]
    fn builds_gbase8s_hybrid_sampling_sql_with_first() {
        for database_type in [DatabaseType::Informix, DatabaseType::Gbase8s] {
            let sql = build_sampling_select_sql(
                database_type,
                "gbasedbt",
                "events",
                &["id".to_string(), "name".to_string()],
                &["id".to_string()],
                &SamplingStrategy::Hybrid,
                10,
            );

            assert!(sql.contains("SELECT FIRST 5 id, name FROM"));
            assert!(sql.contains("SELECT FIRST 2 id, name FROM"));
            assert!(sql.contains("SELECT FIRST 3 id, name FROM"));
            assert!(!sql.contains(" LIMIT "));
        }
    }

    #[test]
    fn degradation_chain_full_for_small_table() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        let level = chain.decide(1000, 1000, None);
        assert_eq!(level, DegradationLevel::Full);
        assert_eq!(chain.event_count(), 1);
        let last = chain.last_event().unwrap();
        assert_eq!(last.decided_level, "full");
        assert!((last.sample_rate - 1.0).abs() < f64::EPSILON);
        assert!((last.confidence - 1.0).abs() < f64::EPSILON);
    }

    #[test]
    fn degradation_chain_sample_for_large_table() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        let level = chain.decide(500_000, 500_000, None);
        assert_eq!(level, DegradationLevel::Sample);
        let last = chain.last_event().unwrap();
        assert_eq!(last.decided_level, "sample");
        assert!(last.sample_rate < 1.0);
        assert!(last.confidence >= 0.5);
    }

    #[test]
    fn degradation_chain_skip_for_huge_table() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        let level = chain.decide(20_000_000, 20_000_000, None);
        assert_eq!(level, DegradationLevel::SkipWithRisk);
        let last = chain.last_event().unwrap();
        assert_eq!(last.decided_level, "skip_with_risk");
        assert!((last.sample_rate - 0.0).abs() < f64::EPSILON);
        assert!((last.confidence - 0.0).abs() < f64::EPSILON);
    }

    #[test]
    fn degradation_chain_records_multiple_events() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        chain.decide(1000, 1000, None);
        chain.decide(500_000, 500_000, None);
        chain.decide(20_000_000, 20_000_000, None);
        assert_eq!(chain.event_count(), 3);
    }

    #[test]
    fn degradation_chain_with_metrics_integration() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        let metrics = crate::risk_metrics::DegradationMetrics::new();

        chain.decide(1000, 1000, Some(&metrics));
        chain.decide(500_000, 500_000, Some(&metrics));
        chain.decide(20_000_000, 20_000_000, Some(&metrics));

        let snapshot = metrics.snapshot();
        let total = snapshot.iter().find(|e| e.name == "dbx_degradation_total").unwrap();
        assert_eq!(total.value, crate::risk_metrics::MetricValue::Counter(3));
    }

    #[test]
    fn degradation_chain_auto_chain_detection() {
        let threshold = DegradationThreshold::default();
        let mut chain = DegradationChain::new(threshold);
        let metrics = crate::risk_metrics::DegradationMetrics::new();

        chain.decide(20_000_000, 20_000_000, Some(&metrics));
        chain.decide(500_000, 500_000, Some(&metrics));

        let snapshot = metrics.snapshot();
        let up = snapshot.iter().find(|e| e.name == "dbx_auto_upgrade_total").unwrap();
        assert_eq!(up.value, crate::risk_metrics::MetricValue::Counter(1));
    }

    #[test]
    fn aligned_source_column_names_keep_source_case_in_positional_order() {
        let columns = vec!["SNID".to_string(), "NAME".to_string()];
        let source_columns = vec!["snid".to_string(), "name".to_string()];

        let aligned = aligned_source_column_names(&columns, Some(&source_columns));
        assert_eq!(aligned, source_columns);

        let fallback = aligned_source_column_names(&columns, None);
        assert_eq!(fallback, columns);

        let mismatched = aligned_source_column_names(&columns, Some(&vec!["snid".to_string()]));
        assert_eq!(mismatched, columns);
    }

    #[test]
    fn aligned_source_key_columns_map_keys_by_position() {
        let columns = vec!["SNID".to_string(), "NAME".to_string()];
        let source_columns = vec!["snid".to_string(), "name".to_string()];

        let keys = aligned_source_key_columns(&columns, &source_columns, &["NAME".to_string()]);
        assert_eq!(keys, vec!["name".to_string()]);

        let unknown = aligned_source_key_columns(&columns, &source_columns, &["missing".to_string()]);
        assert_eq!(unknown, vec!["missing".to_string()]);
    }

    fn value_semantics(mode: ValueComparison, types: &[&str]) -> CompareSemantics {
        CompareSemantics {
            value_comparison: mode,
            source_column_types: types.iter().map(|data_type| data_type.to_string()).collect(),
            target_column_types: types.iter().map(|data_type| data_type.to_string()).collect(),
        }
    }

    fn compare_rows(
        columns: &[&str],
        key_columns: &[&str],
        semantics: &CompareSemantics,
        source_rows: Vec<Vec<Value>>,
        target_rows: Vec<Vec<Value>>,
    ) -> DataCompareResult {
        compare_data_rows_with_semantics(
            CompareDataRowsOptions {
                columns: columns.iter().map(|column| column.to_string()).collect(),
                key_columns: key_columns.iter().map(|column| column.to_string()).collect(),
                ignored_columns: Vec::new(),
                source_rows,
                target_rows,
            },
            semantics,
        )
        .expect("data comparison should succeed")
    }

    #[test]
    fn normalized_mode_pairs_rows_whose_numeric_key_representation_differs() {
        // MySQL's text protocol reports the same integer as a JSON string while a JDBC
        // agent reports a JSON number. Normalized mode must still see one row, strict
        // mode keeps reporting the pair as added + removed (no row identity).
        let columns = ["id", "priority"];
        let source = vec![vec![json!("1"), json!("1504")]];
        let target = vec![vec![json!(1), json!(1504)]];

        let normalized = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &["bigint", "integer"]),
            source.clone(),
            target.clone(),
        );
        assert_eq!(normalized.added.len(), 0);
        assert_eq!(normalized.removed.len(), 0);
        assert_eq!(normalized.modified.len(), 0);
        assert_eq!(normalized.representation_only_count, 1);

        let strict = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Strict, &["bigint", "integer"]),
            source,
            target,
        );
        assert_eq!(strict.added.len(), 1);
        assert_eq!(strict.removed.len(), 1);
        assert_eq!(strict.modified.len(), 0);
    }

    #[test]
    fn strict_mode_reports_equal_numbers_as_representation_only_changes() {
        let columns = ["id", "priority", "level", "is_master"];
        let source = vec![vec![json!(1), json!("1504"), json!("5"), json!("1")]];
        let target = vec![vec![json!(1), json!(1504), json!(5), json!(1)]];
        let types = ["bigint", "integer", "integer", "smallint"];

        let strict = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Strict, &types),
            source.clone(),
            target.clone(),
        );
        assert_eq!(strict.modified.len(), 1);
        assert_eq!(strict.modified[0].changes.len(), 3);
        assert!(strict.modified[0].changes.iter().all(|change| change.representation_only));
        assert_eq!(strict.modified[0].changes[0].source, json!("1504"));
        assert_eq!(strict.modified[0].changes[0].target, json!(1504));
        // One row, three representation-only cells: counted once per row.
        assert_eq!(strict.representation_only_count, 1);

        let normalized =
            compare_rows(&columns, &["id"], &value_semantics(ValueComparison::Normalized, &types), source, target);
        assert_eq!(normalized.modified.len(), 0);
        assert_eq!(normalized.representation_only_count, 1);
    }

    #[test]
    fn normalized_mode_compares_decimals_exactly_without_float_round_trips() {
        let columns = ["id", "amount"];
        let types = ["bigint", "numeric(12,2)"];
        let source = vec![
            vec![json!(1), json!("1504.00")],
            vec![json!(2), json!("1e3")],
            vec![json!(3), json!("-0.0")],
            vec![json!(4), json!("9007199254740993")],
        ];
        let target = vec![
            vec![json!(1), json!(1504)],
            vec![json!(2), json!(1000)],
            vec![json!(3), json!(0)],
            vec![json!(4), json!("9007199254740993.0")],
        ];

        let normalized =
            compare_rows(&columns, &["id"], &value_semantics(ValueComparison::Normalized, &types), source, target);
        assert_eq!(normalized.modified.len(), 0, "{:?}", normalized.modified);
        assert_eq!(normalized.representation_only_count, 4);
    }

    #[test]
    fn text_columns_stay_strict_even_when_one_side_looks_numeric() {
        let columns = ["id", "code"];
        let source = vec![vec![json!(1), json!("007")]];
        let target = vec![vec![json!(1), json!(7)]];

        let text = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &["bigint", "varchar"]),
            source.clone(),
            target.clone(),
        );
        assert_eq!(text.modified.len(), 1);
        assert!(!text.modified[0].changes[0].representation_only);
        assert_eq!(text.representation_only_count, 0);

        // A numeric column holding "007" is a number: that is the intended trade-off of
        // comparing by declared column type.
        let numeric = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &["bigint", "integer"]),
            source,
            target,
        );
        assert_eq!(numeric.modified.len(), 0);
    }

    #[test]
    fn unparseable_numeric_values_fall_back_to_strict_comparison() {
        let columns = ["id", "amount"];
        let types = ["bigint", "numeric"];
        let equal = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &types),
            vec![vec![json!(1), json!("abc")]],
            vec![vec![json!(1), json!("abc")]],
        );
        assert_eq!(equal.modified.len(), 0);

        let different = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &types),
            vec![vec![json!(1), json!("abc")]],
            vec![vec![json!(1), json!("abd")]],
        );
        assert_eq!(different.modified.len(), 1);
        assert!(!different.modified[0].changes[0].representation_only);
    }

    #[test]
    fn null_values_stay_distinct_from_zero_after_normalization() {
        let columns = ["id", "amount"];
        let types = ["bigint", "numeric"];
        let null_equal = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &types),
            vec![vec![json!(1), Value::Null]],
            vec![vec![json!(1), Value::Null]],
        );
        assert_eq!(null_equal.modified.len(), 0);

        let null_vs_zero = compare_rows(
            &columns,
            &["id"],
            &value_semantics(ValueComparison::Normalized, &types),
            vec![vec![json!(1), Value::Null]],
            vec![vec![json!(1), json!(0)]],
        );
        assert_eq!(null_vs_zero.modified.len(), 1);
    }

    #[test]
    fn ignored_columns_do_not_swallow_representation_only_rows() {
        let semantics = value_semantics(ValueComparison::Normalized, &["bigint", "integer"]);
        let diff = compare_data_rows_with_semantics(
            CompareDataRowsOptions {
                columns: vec!["id".to_string(), "priority".to_string()],
                key_columns: vec!["id".to_string()],
                ignored_columns: vec!["priority".to_string()],
                source_rows: vec![vec![json!(1), json!("1504")]],
                target_rows: vec![vec![json!(1), json!(1504)]],
            },
            &semantics,
        )
        .expect("compare should succeed");
        assert_eq!(diff.modified.len(), 0);
        assert_eq!(diff.ignored_only_count, 0);
        assert_eq!(diff.representation_only_count, 1);
    }

    #[test]
    fn normalized_checksums_agree_across_representations() {
        let columns = vec!["id".to_string(), "amount".to_string()];
        let types = ["bigint", "numeric"];
        let source = vec![vec![json!("1"), json!("1504.00")]];
        let target = vec![vec![json!(1), json!(1504)]];
        let numeric_columns = numeric_column_flags(&columns, &types.map(str::to_string), &types.map(str::to_string));

        let projected_source = project_rows(&columns, &numeric_columns, &source);
        let projected_target = project_rows(&columns, &numeric_columns, &target);
        assert_eq!(
            compute_column_checksums(&columns, &columns, &projected_source),
            compute_column_checksums(&columns, &columns, &projected_target)
        );
        // Strict (raw) checksums still disagree: the modes are genuinely different.
        assert_ne!(
            compute_column_checksums(&columns, &columns, &source),
            compute_column_checksums(&columns, &columns, &target)
        );
    }

    #[test]
    fn checksums_index_full_width_rows_when_columns_are_skipped() {
        // Regression: the checksum column list used to build indices against the
        // filtered list while reading full-width rows, hashing the wrong column.
        let columns = vec!["name".to_string(), "amount".to_string()];
        let rows = vec![vec![json!("alice"), json!(7)]];
        let checksums = compute_column_checksums(&columns, &["amount".to_string()], &rows);
        let expected = compute_column_checksums(&["amount".to_string()], &["amount".to_string()], &[vec![json!(7)]]);
        assert_eq!(checksums, expected);
    }

    #[test]
    fn value_comparison_defaults_to_normalized_on_the_wire() {
        let options: DataCompareFromTablesOptions = serde_json::from_value(json!({
            "sourceConnectionId": "a",
            "sourceDatabase": "d",
            "sourceSchema": "s",
            "sourceTable": "t",
            "targetConnectionId": "b",
            "targetDatabase": "d",
            "targetSchema": "s",
            "targetTable": "t",
            "columns": ["id"],
            "keyColumns": ["id"],
        }))
        .expect("options without valueComparison should deserialize");
        assert_eq!(options.value_comparison, ValueComparison::Normalized);
    }

    #[test]
    fn rows_entry_compare_uses_column_info_types_as_fallback() {
        let preparation = prepare_data_compare(DataComparePreparationOptions {
            table_name: "t".to_string(),
            schema: None,
            columns: vec!["id".to_string(), "priority".to_string()],
            key_columns: vec!["id".to_string()],
            ignored_columns: Vec::new(),
            value_comparison: ValueComparison::Normalized,
            source_column_types: Vec::new(),
            target_column_types: Vec::new(),
            column_info: vec![data_compare_column("id", "bigint"), data_compare_column("priority", "integer")],
            source_rows: vec![vec![json!("1"), json!("1504")]],
            target_rows: vec![vec![json!(1), json!(1504)]],
            database_type: Some(DatabaseType::Postgres),
        })
        .expect("compare should succeed");
        assert_eq!(preparation.result.modified.len(), 0);
        assert_eq!(preparation.result.representation_only_count, 1);
    }
}
