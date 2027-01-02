use super::iotdb_export;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::{BufRead, BufWriter, Read, Seek, Write};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use flate2::write::GzEncoder;
use flate2::Compression;

use crate::connection::{task_client_session_id, PoolKind};
use crate::data_grid_sql::{extra_is_auto_generated, DataGridPrimaryKeyMode};
use crate::models::connection::DatabaseType;
use crate::mysql_ddl_normalize::DdlNormalizeOptions;
use crate::object_source_sql::build_export_object_source_sql;
use crate::sql::{SqlParsingOptions, SqlStatementSplitter};
use crate::sql_dialect::{qualified_table_name, row_limit_clause, uses_single_row_insert_statements};
use crate::transfer::{
    format_ch_array_sql_literal, format_pg_array_sql_literal, format_postgres_vector_sql_literal,
    is_identity_column_extra, is_mysql_generated_column_extra, is_postgres_computed_column_extra,
    is_postgres_generated_always_identity_extra, is_postgres_generated_column_extra, is_postgres_vector_type,
    qualified_table_with_explicit_quote, quote_identifier, quote_identifier_with_explicit_quote,
    quote_postgres_string_literal, wrap_dameng_identity_insert_sql_for_table,
};
use crate::types::{ObjectSourceKind, SpatialColumn, SqlExportColumnSelection, SQLITE_TEXT_CELL_KEY};
use dbx_sql::value_literals::format_pg_array_text;
use dbx_sql::value_literals::{is_postgres_bytea_hex_payload, strip_postgres_bytea_hex_prefix};

static EXPORT_CANCELLED: std::sync::LazyLock<RwLock<HashSet<String>>> =
    std::sync::LazyLock::new(|| RwLock::new(HashSet::new()));

pub const EXPORT_CANCELLED_ERROR: &str = "Export cancelled";
const EXPORT_CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(50);
// This sentinel is written only to temporary PostgreSQL/openGauss schema files. The NUL
// bytes keep it distinct from user SQL comments, literals, and DDL text that the phase
// combiner must preserve.
const DATABASE_EXPORT_TABLE_BOUNDARY_MARKER: &str = "\0DBX table export boundary\0";
const POSTGRES_EXPORT_NAMED_TABLE_MARKER: &str = "\0DBX named table export boundary\0";

/// MySQL scripts written by the exporter are always UTF-8: values are decoded off the
/// wire and reformatted into Rust strings before they are written, so the file encoding
/// never follows the connection charset. Declaring that encoding in the script keeps the
/// importing client's default out of the decoding decision -- a `latin1` `mysql` CLI (a
/// docker entrypoint initializing a container, for example) would otherwise re-encode
/// every non-ASCII value into mojibake (#10242). `mysqldump` writes the same statement
/// for the same reason.
const MYSQL_EXPORT_CHARSET_STATEMENT: &str = "SET NAMES utf8mb4;";

pub fn database_export_client_session_id(export_id: &str) -> String {
    task_client_session_id("database-export", export_id)
}

async fn database_export_query_options(
    state: &crate::connection::AppState,
    connection_id: &str,
    client_session_id: &str,
    max_rows: Option<usize>,
) -> crate::query::QueryExecutionOptions {
    let timeout_secs =
        state.configs.read().await.get(connection_id).map(|config| config.effective_query_timeout_secs()).unwrap_or(0);
    database_export_query_options_for_timeout(timeout_secs, client_session_id, max_rows)
}

fn database_export_query_options_for_timeout(
    timeout_secs: u64,
    client_session_id: &str,
    max_rows: Option<usize>,
) -> crate::query::QueryExecutionOptions {
    crate::query::QueryExecutionOptions {
        max_rows,
        timeout_secs: Some(timeout_secs),
        client_session_id: Some(client_session_id.to_string()),
        ..Default::default()
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DatabaseExportOutputCompression {
    #[default]
    None,
    Gzip,
    /// Navicat `.nb3` backup archive (MySQL and PostgreSQL only).
    Nb3,
    /// ZIP archive with independently named SQL parts in replay order.
    ZipByTable,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SqlInsertMode {
    #[default]
    Batch,
    Single,
}

impl SqlInsertMode {
    pub(crate) const fn flush_each_row(self) -> bool {
        matches!(self, Self::Single)
    }

    pub(crate) const fn batch_size(self, default: usize) -> usize {
        if self.flush_each_row() || default == 0 {
            1
        } else {
            default
        }
    }
}

/// SQL dialect used to render exported INSERT statements.
///
/// `Source` preserves the database-specific output used by existing exports.
/// `Standard` emits portable SQL scalar literals and ANSI-delimited
/// identifiers while retaining the source database type for metadata rules
/// such as generated-column and synthetic-column omission.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SqlInsertDialect {
    #[default]
    Source,
    Standard,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseExportRequest {
    pub export_id: String,
    pub connection_id: String,
    pub database: String,
    pub schema: String,
    pub file_path: String,
    #[serde(default)]
    pub selected_tables: Vec<String>,
    /// Objects picked in the object browser ("export selected"). `Some` limits the
    /// export to these objects, matched by type and name (and signature for
    /// overloaded routines), and takes precedence over `selected_tables`; an empty
    /// list is rejected instead of meaning the whole schema (#13940).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_objects: Option<Vec<DatabaseExportSelectedObject>>,
    #[serde(default)]
    pub excluded_tables: Vec<String>,
    pub include_structure: bool,
    pub include_data: bool,
    pub include_objects: bool,
    /// Include a MySQL `CREATE DATABASE IF NOT EXISTS` and `USE` preamble.
    /// The option is intentionally opt-in because it needs CREATE privileges
    /// when importing into a new server.
    #[serde(default)]
    pub include_create_database: bool,
    #[serde(default)]
    pub drop_table_if_exists: bool,
    /// Omit the database qualifier from MySQL-family table references in the
    /// exported SQL (INSERT targets and views keep plain `table` names; the `USE`
    /// preamble stays the authority for the database). Defaults to `false`
    /// (preserve `db`.`table`) for callers that import into a different
    /// database than the one named by the dump (issue #13509).
    #[serde(default)]
    pub omit_database_qualifier: bool,
    /// Drop the table-level `AUTO_INCREMENT=N` clause from exported MySQL DDL,
    /// so the script can initialize a fresh database without pinning a sequence
    /// position. No-op for non-MySQL databases. Defaults to `false` (preserve).
    #[serde(default)]
    pub omit_auto_increment: bool,
    /// Decode JSON-style `\uXXXX` Unicode escapes back into literal characters
    /// in exported string literals, so values an application deliberately
    /// ASCII-escaped before storing (e.g. to keep Vietnamese text safe in a
    /// non-Unicode TEXT column) read as the original language directly in the
    /// `.sql` file. Opt-in; defaults to `false` to preserve the exact stored
    /// bytes on export/import round-trips.
    #[serde(default)]
    pub preserve_original_language: bool,
    #[serde(default)]
    pub fail_on_error: bool,
    /// Refuse to truncate an existing destination. Scheduled backups enable
    /// this because user-defined templates may resolve to a previous file.
    #[serde(default)]
    pub prevent_overwrite: bool,
    #[serde(default)]
    pub output_compression: DatabaseExportOutputCompression,
    #[serde(default)]
    pub insert_dialect: SqlInsertDialect,
    #[serde(default)]
    pub insert_mode: SqlInsertMode,
    #[serde(default)]
    pub snapshot_session_id: Option<String>,
    pub batch_size: usize,
    /// When set, the export is packaged as a `.zip` archive containing
    /// multiple `part-N.sql` entries (plus a `manifest.json`), each capped
    /// at this many megabytes, instead of one unbounded `.sql`/`.sql.gz`
    /// file. Mutually exclusive with `output_compression` -- a zip archive
    /// is its own compressed container.
    #[serde(default)]
    pub split_max_mb: Option<u32>,
    /// Cap every exported table at this many data rows (#14750). `None` keeps
    /// the unlimited behavior; zero is rejected before any read starts. The cap
    /// applies per table and never turns a table short of `N` into an error.
    #[serde(default)]
    pub row_limit_per_table: Option<u64>,
    /// Sort column for the per-table row cap (review on #14799): rows are read in
    /// `ORDER BY {column} {ASC|DESC}` order, so the cap takes the first/last `N`
    /// rows by that column (e.g. `updated_at` descending = the latest N rows).
    /// `None` or blank keeps the default read order; only effective together with
    /// `row_limit_per_table`. Tables without this column fall back to the default
    /// read order with a comment in the dump.
    #[serde(default)]
    pub row_limit_sort_column: Option<String>,
    /// Direction for `row_limit_sort_column`: `true` = descending, so the cap
    /// keeps the newest rows by that column.
    #[serde(default)]
    pub row_limit_sort_descending: bool,
}

/// One object picked in the object browser for "export selected".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseExportSelectedObject {
    /// Object browser type such as `TABLE`, `VIEW`, `PROCEDURE`, `FUNCTION`,
    /// `SEQUENCE`, `PACKAGE` or `PACKAGE_BODY`.
    pub object_type: String,
    pub name: String,
    /// Routine argument signature, for engines that list overloads separately.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum DatabaseExportObjectKind {
    /// Tables and views, which share one namespace in every engine that lists both.
    Relation,
    Sequence,
    Procedure,
    Function,
    Package,
    PackageBody,
}

impl DatabaseExportObjectKind {
    fn from_object_type(object_type: &str) -> Option<Self> {
        let object_type = object_type.trim().to_uppercase();
        match object_type.as_str() {
            "PACKAGE" => Some(Self::Package),
            "PACKAGE BODY" | "PACKAGE_BODY" => Some(Self::PackageBody),
            "SEQUENCE" => Some(Self::Sequence),
            _ if object_type.contains("PROCEDURE") => Some(Self::Procedure),
            _ if object_type.contains("FUNCTION") => Some(Self::Function),
            _ if object_type.contains("TABLE") || object_type.contains("VIEW") => Some(Self::Relation),
            _ => None,
        }
    }
}

/// Which objects of the schema a database export covers.
enum DatabaseExportSelection {
    WholeSchema,
    /// `selected_tables`: names only. They match tables and views, plus standalone
    /// sequences, which share the table namespace; routines and packages are not
    /// matched because a routine may have the same name as a table.
    TableNames(HashSet<String>),
    /// `selected_objects`, matched by kind. A routine picked with a signature only
    /// matches that overload.
    Objects {
        names: HashSet<(DatabaseExportObjectKind, String)>,
        signatures: HashSet<(DatabaseExportObjectKind, String, String)>,
    },
}

impl DatabaseExportSelection {
    fn from_request(request: &DatabaseExportRequest) -> Self {
        if let Some(objects) = &request.selected_objects {
            let mut names = HashSet::new();
            let mut signatures = HashSet::new();
            for object in objects {
                let Some(kind) = DatabaseExportObjectKind::from_object_type(&object.object_type) else {
                    continue;
                };
                match object.signature.as_deref().map(str::trim) {
                    Some(signature)
                        if matches!(kind, DatabaseExportObjectKind::Procedure | DatabaseExportObjectKind::Function) =>
                    {
                        signatures.insert((kind, object.name.clone(), signature.to_string()));
                    }
                    _ => {
                        names.insert((kind, object.name.clone()));
                    }
                }
                // A package is exported with its body so the spec does not replay alone.
                if kind == DatabaseExportObjectKind::Package {
                    names.insert((DatabaseExportObjectKind::PackageBody, object.name.clone()));
                }
            }
            return Self::Objects { names, signatures };
        }
        if request.selected_tables.is_empty() {
            Self::WholeSchema
        } else {
            Self::TableNames(request.selected_tables.iter().cloned().collect())
        }
    }

    fn includes_relation(&self, name: &str) -> bool {
        match self {
            Self::WholeSchema => true,
            Self::TableNames(names) => names.contains(name),
            Self::Objects { names, .. } => names.contains(&(DatabaseExportObjectKind::Relation, name.to_string())),
        }
    }

    /// Picked sequence names for an object browser selection; `None` otherwise.
    fn sequence_names(&self) -> Option<HashSet<String>> {
        match self {
            Self::Objects { names, .. } => Some(
                names
                    .iter()
                    .filter(|(kind, _)| *kind == DatabaseExportObjectKind::Sequence)
                    .map(|(_, name)| name.clone())
                    .collect(),
            ),
            _ => None,
        }
    }

    /// Selected table and view names; empty for a whole-schema export.
    fn relation_names(&self) -> Vec<String> {
        match self {
            Self::WholeSchema => Vec::new(),
            Self::TableNames(names) => names.iter().cloned().collect(),
            Self::Objects { names, .. } => names
                .iter()
                .filter(|(kind, _)| *kind == DatabaseExportObjectKind::Relation)
                .map(|(_, name)| name.clone())
                .collect(),
        }
    }

    fn includes_object(&self, kind: DatabaseExportObjectKind, object: &crate::types::ObjectInfo) -> bool {
        match self {
            Self::WholeSchema => true,
            Self::TableNames(names) => kind == DatabaseExportObjectKind::Sequence && names.contains(&object.name),
            Self::Objects { names, signatures } => {
                names.contains(&(kind, object.name.clone()))
                    || signatures.contains(&(
                        kind,
                        object.name.clone(),
                        object.signature.as_deref().unwrap_or_default().trim().to_string(),
                    ))
            }
        }
    }
}

enum DatabaseExportWriter {
    Plain(BufWriter<std::fs::File>),
    Gzip(Box<GzEncoder<BufWriter<std::fs::File>>>),
    SplitZip(Box<crate::export_split_zip::SplitZipExportWriter>),
    Nb3(Box<crate::navicat_nb3::Nb3ExportWriter>),
}

impl DatabaseExportWriter {
    fn begin_named_sql_part(&mut self, title: &str) {
        if let Self::SplitZip(writer) = self {
            writer.begin_named_sql_part(title);
        }
    }

    fn write_sql_unit(&mut self, unit: &[u8]) -> std::io::Result<()> {
        match self {
            Self::Plain(writer) => writer.write_all(unit),
            Self::Gzip(writer) => writer.write_all(unit),
            Self::SplitZip(writer) => writer.write_sql_unit(unit),
            Self::Nb3(writer) => writer.write_all(unit),
        }
    }
}

impl Write for DatabaseExportWriter {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(writer) => writer.write(buffer),
            Self::Gzip(writer) => writer.write(buffer),
            Self::SplitZip(writer) => writer.write(buffer),
            Self::Nb3(writer) => writer.write(buffer),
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
            Self::Gzip(writer) => writer.flush(),
            Self::SplitZip(writer) => writer.flush(),
            Self::Nb3(writer) => writer.flush(),
        }
    }
}

impl DatabaseExportWriter {
    fn finish(self, source_file_name: &str) -> Result<(), String> {
        match self {
            Self::Plain(mut writer) => {
                writer.flush().map_err(|error| format!("Failed to finalize export file: {error}"))
            }
            Self::Gzip(writer) => writer
                .finish()
                .and_then(|mut output| output.flush())
                .map_err(|error| format!("Failed to finalize export file: {error}")),
            Self::SplitZip(writer) => writer.finish(source_file_name),
            Self::Nb3(writer) => writer.finish(),
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct DatabaseExportObjectCounts {
    tables: usize,
    views: usize,
    sequences: usize,
    /// Standalone sequences, collected only when they are exported.
    standalone_sequences: usize,
    extensions: usize,
    enums: usize,
    procedures: usize,
    functions: usize,
    /// Package specs and bodies, collected only when they are exported.
    packages: usize,
    triggers: usize,
    events: usize,
}

fn exports_database_tables(request: &DatabaseExportRequest) -> bool {
    request.include_structure || request.include_data
}

fn exports_whole_schema(request: &DatabaseExportRequest) -> bool {
    request.selected_objects.is_none() && request.selected_tables.is_empty()
}

/// Routines are exported for the whole schema or for an object browser selection,
/// which carries their types. A table-name selection adds none, so a table never
/// pulls in a routine of the same name (#13940).
fn exports_database_routines(request: &DatabaseExportRequest) -> bool {
    request.include_objects && (request.selected_objects.is_some() || request.selected_tables.is_empty())
}

/// Packages are exported for engines whose package source replays as PL/SQL
/// units terminated by a `/` line (see `build_export_object_source_sql`).
fn exports_package_objects(request: &DatabaseExportRequest, db_type: DatabaseType) -> bool {
    exports_database_routines(request)
        && matches!(db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Dameng)
}

/// Schema-wide objects (MySQL triggers and events) are exported as a whole. An explicit
/// table selection must not add unrelated objects to either execution or progress.
fn exports_schema_wide_objects(request: &DatabaseExportRequest) -> bool {
    request.include_objects && exports_whole_schema(request)
}

/// MySQL lists triggers and events as schema-wide objects (see
/// `crates/dbx-driver-mysql/src/mysql.rs`), which is what the export writes out. Other
/// engines either report triggers per table (PostgreSQL) or not at all, so their export
/// stays unchanged.
fn exports_mysql_trigger_objects(db_type: DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Mysql)
}

/// Standalone sequences are exported before tables so the DDL
/// and default expressions replay properly.
fn exports_standalone_sequence_objects(request: &DatabaseExportRequest, db_type: DatabaseType) -> bool {
    if db_type == DatabaseType::Sundb {
        return if exports_whole_schema(request) {
            request.include_objects || request.include_structure
        } else {
            request.include_objects
                && request.selected_objects.as_ref().is_some_and(|objects| {
                    objects.iter().any(|object| {
                        DatabaseExportObjectKind::from_object_type(&object.object_type)
                            == Some(DatabaseExportObjectKind::Sequence)
                    })
                })
        };
    }
    if !matches!(
        db_type,
        DatabaseType::Oracle | DatabaseType::OceanbaseOracle | DatabaseType::Kingbase | DatabaseType::Vastbase
    ) {
        return false;
    }
    if request.include_objects {
        return true;
    }
    exports_oracle_sequence_objects(request, db_type)
}

fn exports_oracle_sequence_objects(request: &DatabaseExportRequest, db_type: DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Oracle) && request.include_structure && exports_whole_schema(request)
}

/// Oracle backs every identity column with a system-named `ISEQ$$_<object id>` sequence.
/// The identity clause in the table DDL recreates it, so exporting it would only add an
/// orphan sequence to the target schema.
fn is_oracle_identity_sequence(name: &str) -> bool {
    name.starts_with("ISEQ$$_")
}

fn database_export_list_object_types(
    db_type: DatabaseType,
    collects_routines: bool,
    collects_schema_wide_objects: bool,
    collects_standalone_sequences: bool,
    collects_packages: bool,
) -> Option<Vec<String>> {
    // PostgreSQL/openGauss export tables/views via `list_tables_core` and sequences via
    // `list_postgres_export_sequences`. Passing `None` forces an unneeded 3-way UNION ALL
    // over `pg_class` (including `pg_stat_file`/`pg_relation_filepath`) and `pg_type`.
    if matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss)
        && collects_routines
        && !(collects_schema_wide_objects && exports_mysql_trigger_objects(db_type))
        && !collects_standalone_sequences
        && !collects_packages
    {
        return Some(vec!["PROCEDURE".to_string(), "FUNCTION".to_string()]);
    }
    None
}

fn database_export_total_objects(request: &DatabaseExportRequest, counts: &DatabaseExportObjectCounts) -> usize {
    let mut total = 0;
    if exports_database_tables(request) {
        total += counts.tables;
    }
    if request.include_structure {
        total += counts.sequences + counts.extensions + counts.enums;
    } else if request.include_objects && (exports_whole_schema(request) || request.selected_objects.is_some()) {
        // Standalone PostgreSQL sequences exported without table structure
        // (whole-schema objects export or object browser selection).
        total += counts.sequences;
    }
    total += counts.standalone_sequences + counts.packages;
    if request.include_objects {
        total += counts.views;
    }
    if exports_database_routines(request) {
        total += counts.procedures + counts.functions;
    }
    if exports_schema_wide_objects(request) {
        total += counts.triggers + counts.events;
    }
    total
}

fn mysql_sql_string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

fn mysql_view_dependencies_sql(database: &str) -> String {
    let database = mysql_sql_string_literal(database);
    format!(
        "SELECT VIEW_NAME, TABLE_NAME FROM information_schema.VIEW_TABLE_USAGE \
         WHERE VIEW_SCHEMA = {database} AND TABLE_SCHEMA = {database} \
         ORDER BY VIEW_NAME, TABLE_NAME"
    )
}

fn mysql_view_dependencies_from_rows(rows: &[Vec<Value>]) -> Vec<(String, String)> {
    rows.iter()
        .filter_map(|row| {
            let view_name = row.first()?.as_str()?.trim();
            let referenced_name = row.get(1)?.as_str()?.trim();
            (!view_name.is_empty() && !referenced_name.is_empty())
                .then(|| (view_name.to_string(), referenced_name.to_string()))
        })
        .collect()
}

async fn list_mysql_export_view_dependencies(
    state: &crate::connection::AppState,
    connection_id: &str,
    database: &str,
    client_session_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let options = database_export_query_options(state, connection_id, client_session_id, Some(usize::MAX)).await;
    let result = crate::query::execute_sql_statement_with_options(
        state,
        connection_id,
        database,
        &mysql_view_dependencies_sql(database),
        None,
        None,
        options,
    )
    .await?;
    Ok(mysql_view_dependencies_from_rows(&result.rows))
}

/// Views and materialized views reference relations through their rewrite rules, so
/// `pg_depend` rows of the rule name every relation a view reads (#14178). The rule
/// also depends on its own view, which is excluded.
const POSTGRES_EXPORT_VIEW_DEPENDENCIES_SQL: &str = "SELECT DISTINCT src.relname, tgt.relname \
     FROM pg_catalog.pg_depend dep \
     JOIN pg_catalog.pg_rewrite rewrite ON rewrite.oid = dep.objid \
     JOIN pg_catalog.pg_class src ON src.oid = rewrite.ev_class \
     JOIN pg_catalog.pg_namespace src_ns ON src_ns.oid = src.relnamespace \
     JOIN pg_catalog.pg_class tgt ON tgt.oid = dep.refobjid \
     JOIN pg_catalog.pg_namespace tgt_ns ON tgt_ns.oid = tgt.relnamespace \
     WHERE dep.classid = 'pg_catalog.pg_rewrite'::regclass \
       AND dep.refclassid = 'pg_catalog.pg_class'::regclass \
       AND src.relkind IN ('v', 'm') \
       AND src.oid <> tgt.oid \
       AND src_ns.nspname = $1 \
       AND tgt_ns.nspname = $1 \
     ORDER BY 1, 2";

async fn list_postgres_export_view_dependencies(
    state: &crate::connection::AppState,
    pool_key: &str,
    schema: &str,
) -> Result<Vec<(String, String)>, String> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(Vec::new()),
        }
    };
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let client = crate::db::postgres::PostgresTextClient::new(&client);
    let rows = client
        .query(POSTGRES_EXPORT_VIEW_DEPENDENCIES_SQL, &[&schema])
        .await
        .map_err(crate::db::postgres::pg_error_to_string_plain)?;
    Ok(rows.into_iter().map(|row| (row.get::<_, String>(0), row.get::<_, String>(1))).collect())
}

fn sort_export_views_by_dependencies<'a>(
    views: &[&'a crate::types::TableInfo],
    dependencies: &[(String, String)],
) -> Vec<&'a crate::types::TableInfo> {
    let names = views.iter().map(|view| view.name.clone()).collect::<Vec<_>>();
    let sorted_names = crate::transfer::sort_table_names_by_dependencies(&names, dependencies, true);
    let views_by_name = views.iter().map(|view| (view.name.as_str(), *view)).collect::<HashMap<_, _>>();
    sorted_names.iter().filter_map(|name| views_by_name.get(name.as_str()).copied()).collect()
}

/// Find views that read any selected table or materialized view, including
/// dependencies through other views and schemas.
const POSTGRES_EXPORT_TABLE_DEPENDENT_VIEWS_SQL: &str = "WITH RECURSIVE seeds(relid) AS ( \
       SELECT to_regclass(ref_name) FROM unnest($1::text[]) AS ref_name \
       WHERE to_regclass(ref_name) IS NOT NULL \
     ), dependents(view_oid) AS ( \
       SELECT DISTINCT rewrite.ev_class \
       FROM pg_catalog.pg_depend dep \
       JOIN pg_catalog.pg_rewrite rewrite ON rewrite.oid = dep.objid \
       WHERE dep.classid = 'pg_catalog.pg_rewrite'::regclass \
         AND dep.refclassid = 'pg_catalog.pg_class'::regclass \
         AND dep.refobjid IN (SELECT relid FROM seeds) \
       UNION \
       SELECT DISTINCT rewrite.ev_class \
       FROM dependents \
       JOIN pg_catalog.pg_depend dep ON dep.classid = 'pg_catalog.pg_rewrite'::regclass \
         AND dep.refclassid = 'pg_catalog.pg_class'::regclass \
         AND dep.refobjid = dependents.view_oid \
       JOIN pg_catalog.pg_rewrite rewrite ON rewrite.oid = dep.objid \
     ) \
     SELECT DISTINCT src_ns.nspname, src.relname \
     FROM dependents \
     JOIN pg_catalog.pg_class src ON src.oid = dependents.view_oid \
     JOIN pg_catalog.pg_namespace src_ns ON src_ns.oid = src.relnamespace \
     WHERE src.relkind IN ('v', 'm') \
     ORDER BY src_ns.nspname, src.relname";

async fn list_postgres_export_dependent_views(
    state: &crate::connection::AppState,
    request: &DatabaseExportRequest,
    relation_refs: &[String],
) -> Result<HashSet<PostgresExportRelation>, String> {
    let session_id = database_export_client_session_id(&request.export_id);
    let pool_key = Box::pin(state.get_or_create_pool_for_session(
        &request.connection_id,
        Some(&request.database),
        Some(&session_id),
    ))
    .await?;
    let pool = {
        let pool_handle = state.pool_handle(&pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Err("PostgreSQL pool unavailable while listing export dependencies".to_string()),
        }
    };
    let client = pool.get().await.map_err(|error| error.to_string())?;
    let client = crate::db::postgres::PostgresTextClient::new(&client);
    let rows = client.query(POSTGRES_EXPORT_TABLE_DEPENDENT_VIEWS_SQL, &[&relation_refs]).await.map_err(|error| {
        format!("listing dependent views: {}", crate::db::postgres::pg_error_to_string_plain(error))
    })?;
    Ok(rows
        .into_iter()
        .map(|row| PostgresExportRelation { schema: row.get::<_, String>(0), name: row.get::<_, String>(1) })
        .collect())
}

/// One statement makes the cleanup atomic, including on an autocommit client.
/// Inspect the target's dependencies and drop only views with a definition in the
/// export. A single multi-table drop handles foreign keys within the drop set.
fn postgres_restore_cleanup_sql(tables: &[String], views: &[(String, bool, bool)]) -> Option<String> {
    if tables.is_empty() && views.is_empty() {
        return None;
    }
    let literal = |value: &str| format!("E'{}'", value.replace('\\', "\\\\").replace('\'', "''"));
    let table_names = tables.iter().map(|name| literal(name)).collect::<Vec<_>>().join(", ");
    let view_candidates = views
        .iter()
        .map(|(name, materialized, replace)| {
            let kind = if *materialized { "MATERIALIZED VIEW" } else { "VIEW" };
            let drop_sql = literal(&format!("DROP {kind} IF EXISTS {name} RESTRICT"));
            format!("({}, {drop_sql}, {replace})", literal(name))
        })
        .collect::<Vec<_>>()
        .join(",\n        ");
    let load_pending = if views.is_empty() {
        String::new()
    } else {
        format!(
            r#"    WITH RECURSIVE candidates(relation_name, statement, replace_view) AS (
        VALUES {view_candidates}
    ), seeds(relation_name) AS (
        SELECT unnest(ARRAY[{table_names}]::text[])
        UNION ALL
        SELECT relation_name FROM candidates WHERE replace_view
    ), dependents(view_oid) AS (
        SELECT pg_catalog.to_regclass(relation_name)::oid FROM seeds
        UNION
        SELECT rewrite.ev_class
        FROM dependents
        JOIN pg_catalog.pg_depend dep ON dep.refobjid = dependents.view_oid
            AND dep.classid = 'pg_catalog.pg_rewrite'::regclass
            AND dep.refclassid = 'pg_catalog.pg_class'::regclass
        JOIN pg_catalog.pg_rewrite rewrite ON rewrite.oid = dep.objid AND rewrite.rulename = '_RETURN'
        JOIN pg_catalog.pg_class view_class ON view_class.oid = rewrite.ev_class AND view_class.relkind IN ('v', 'm')
    )
    SELECT ARRAY(SELECT statement FROM candidates
        WHERE replace_view OR pg_catalog.to_regclass(relation_name)::oid IN (SELECT view_oid FROM dependents))
      INTO pending;
"#
        )
    };
    let mut body = format!(
        r#"
DECLARE
    pending text[] := ARRAY[]::text[];
    deferred text[];
    drop_sql text;
BEGIN
{load_pending}    WHILE cardinality(pending) > 0 LOOP
        deferred := ARRAY[]::text[];
        FOREACH drop_sql IN ARRAY pending LOOP
            BEGIN
                EXECUTE drop_sql;
            EXCEPTION WHEN dependent_objects_still_exist THEN
                deferred := array_append(deferred, drop_sql);
            END;
        END LOOP;
        IF cardinality(deferred) = cardinality(pending) THEN
            EXECUTE deferred[1];
        END IF;
        pending := deferred;
    END LOOP;
"#
    );
    if !tables.is_empty() {
        body.push_str(&format!("    DROP TABLE IF EXISTS {} RESTRICT;\n", tables.join(", ")));
    }
    body.push_str("END;\n");
    let mut tag = "$dbx_cleanup$".to_string();
    while body.contains(&tag) {
        tag.insert(tag.len() - 1, '_');
    }
    Some(format!("-- Clean up exported PostgreSQL objects atomically. Stop the restore if this statement fails.\nDO {tag}{body}{tag};\n"))
}

fn mysql_database_export_preamble(database: &str, charset: Option<&str>, collation: Option<&str>) -> String {
    let database = quote_identifier(database, &DatabaseType::Mysql);
    let charset = charset.map(str::trim).filter(|value| !value.is_empty());
    let collation = collation.map(str::trim).filter(|value| !value.is_empty());
    let options = match charset {
        Some(charset) => match collation {
            Some(collation) => format!(" CHARACTER SET {charset} COLLATE {collation}"),
            None => format!(" CHARACTER SET {charset}"),
        },
        None => String::new(),
    };
    format!("CREATE DATABASE IF NOT EXISTS {database}{options};\nUSE {database};\n")
}

async fn mysql_database_export_preamble_for_request(
    state: &crate::connection::AppState,
    request: &DatabaseExportRequest,
    client_session_id: &str,
) -> String {
    let metadata_sql = format!(
        "SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = {}",
        mysql_sql_string_literal(&request.database)
    );
    let options = database_export_query_options(state, &request.connection_id, client_session_id, Some(1)).await;
    let metadata = crate::query::execute_sql_statement_with_options(
        state,
        &request.connection_id,
        &request.database,
        &metadata_sql,
        None,
        None,
        options,
    )
    .await
    .ok()
    .and_then(|result| {
        result.rows.first().map(|row| {
            (
                row.first().and_then(Value::as_str).map(str::to_string),
                row.get(1).and_then(Value::as_str).map(str::to_string),
            )
        })
    });

    match metadata {
        Some((charset, collation)) => {
            mysql_database_export_preamble(&request.database, charset.as_deref(), collation.as_deref())
        }
        None => mysql_database_export_preamble(&request.database, None, None),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseBackupSnapshot {
    pub session_id: String,
    pub schemas: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    pub export_id: String,
    pub current_object: String,
    pub object_index: usize,
    pub total_objects: usize,
    pub rows_exported: u64,
    pub total_rows: Option<u64>,
    pub status: ExportStatus,
    pub error: Option<String>,
    /// True while listing schema / prefetching table metadata — before objects are written.
    #[serde(default)]
    pub preparing: bool,
    /// Per-object failures written into the file as `-- ERROR` comments in
    /// lenient mode. Strict mode fails the whole export instead, so this stays
    /// zero. Without it a partially failed export reports plain success and
    /// the errors are only discoverable by opening the file (#8184).
    #[serde(default)]
    pub error_count: u64,
    /// First lenient failure, so completion surfaces can show what went wrong
    /// without opening the exported file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
}

/// Collects lenient per-object export failures for the terminal progress.
#[derive(Default)]
struct LenientExportErrors {
    count: usize,
    first: Option<String>,
}

impl LenientExportErrors {
    fn record(&mut self, message: String) {
        if self.first.is_none() {
            self.first = Some(message.clone());
        }
        self.count += 1;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ExportStatus {
    PreparingSnapshot,
    Running,
    Writing,
    Done,
    Error,
    Cancelled,
}

pub const DATABASE_EXPORT_ROW_LIMIT: usize = 10_000;
pub const DATABASE_EXPORT_PAGE_SIZE: usize = 500;
pub const DATABASE_EXPORT_INSERT_BATCH_SIZE: usize = 100;
pub const DATABASE_EXPORT_TARGET_STATEMENT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresExportSequence {
    name: String,
    data_type: String,
    start_value: String,
    min_value: String,
    max_value: String,
    increment: String,
    cycle: bool,
    cache_value: String,
    last_value: Option<String>,
    owner_table: Option<String>,
    owner_column: Option<String>,
    created_by_table: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresExportExtension {
    name: String,
    schema: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresExportEnum {
    name: String,
    schema: String,
    labels: Vec<String>,
}

/// A domain or composite type, which tables of the export may use as a column type, or something
/// that its definition needs: a function or a sequence.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PostgresExportType {
    /// The kind (`t`, `f` or `s`) and the oid.
    key: String,
    schema: String,
    name: String,
    ddl: String,
}

/// The types of one export. A type may use a type, function or sequence of any other schema, so the
/// first schema brings the types of all of them.
#[derive(Debug, Default)]
struct PostgresTypeExport {
    /// Schemas whose types are still to be written.
    schemas: Vec<String>,
    /// Adds the constraints that are `NOT VALID`. Stored rows may break them, so they have to follow
    /// the data of every schema.
    not_valid: Vec<String>,
    last_schema: bool,
}

#[derive(Debug, Default)]
struct PostgresExtensionMembers {
    relation_names: HashSet<String>,
    function_keys: HashSet<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedTableSql {
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qualified_table_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ddl: Option<String>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub column_types: Vec<Option<String>>,
    #[serde(default)]
    pub column_extras: Vec<Option<String>>,
    #[serde(default)]
    pub spatial_columns: Vec<SpatialColumn>,
    #[serde(default)]
    pub spatial_values: Vec<Vec<Option<u32>>>,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildExportInsertStatementsOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_type: Option<DatabaseType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier_quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qualified_table_name: Option<String>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub column_types: Vec<Option<String>>,
    #[serde(default)]
    pub column_extras: Vec<Option<String>>,
    #[serde(default)]
    pub spatial_columns: Vec<SpatialColumn>,
    #[serde(default)]
    pub spatial_values: Vec<Vec<Option<u32>>>,
    #[serde(default)]
    pub rows: Vec<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_size: Option<usize>,
    /// Decode JSON-style `\uXXXX` Unicode escapes back into literal characters
    /// in exported string literals (e.g. `\u1ed0` -> `ố`). Opt-in and defaults
    /// to `false`: application code may deliberately store ASCII-escaped
    /// Unicode in a TEXT column (see `decode_unicode_escapes_for_export`), and
    /// the default export keeps that exact byte-for-byte round trip. Enable
    /// this only to make the `.sql` file itself readable in the original
    /// language. Re-importing such an export stores the decoded literal
    /// characters rather than the original ASCII-escaped form, so it is not a
    /// byte-faithful backup; any `\uXXXX`-shaped run forming a valid hex code
    /// point (e.g. `\uface`) is decoded as well, including text that merely
    /// documents such escapes.
    #[serde(default)]
    pub preserve_original_language: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildExportSqlInsertOptions {
    #[serde(flatten)]
    pub insert: BuildExportInsertStatementsOptions,
    #[serde(default)]
    pub insert_dialect: SqlInsertDialect,
    /// 生成 INSERT 时需要排除的列名（例如导出时不带主键），忽略大小写匹配。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude_columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildDatabaseSqlExportOptions {
    pub database_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported_at: Option<String>,
    #[serde(default)]
    pub tables: Vec<ExportedTableSql>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_limit_per_table: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insert_batch_size: Option<usize>,
    #[serde(default)]
    pub insert_dialect: SqlInsertDialect,
    /// Optional connection info for FK-aware table ordering.
    /// When set, the caller should sort tables by dependency before passing them
    /// to `build_database_sql_export`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Drop the table-level `AUTO_INCREMENT=N` clause from exported MySQL DDL.
    /// Defaults to `false` (preserve). See `DatabaseExportRequest::omit_auto_increment`.
    #[serde(default)]
    pub omit_auto_increment: bool,
    /// See `DatabaseExportRequest::omit_database_qualifier`.
    #[serde(default)]
    pub omit_database_qualifier: bool,
    /// See `DatabaseExportRequest::preserve_original_language`.
    #[serde(default)]
    pub preserve_original_language: bool,
}

pub fn format_export_sql_literal(value: &Value) -> String {
    format_export_sql_literal_for_database(value, None)
}

/// Scalar literal for the "Standard SQL" INSERT dialect.
///
/// Like [`standard_export_identifier`], it only leaves ANSI spelling where the
/// MySQL family cannot replay it (#16578). Those sources already get backtick
/// identifiers, so the script is MySQL-only anyway: a quoted `'1'` overflows a
/// `BIT(1)` column, an unescaped `\` is read as an escape and silently
/// changes the stored text, and a quoted `'0x00ff'` stores six text bytes
/// instead of the binary value (#17329).
fn format_standard_sql_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> String {
    if value.is_null() {
        return "NULL".to_string();
    }
    if let Some(literal) = crate::data_grid_sql::format_sqlite_export_literal(value, database_type, column_type) {
        return literal;
    }
    // bytea 的十六进制前缀在旧会话中会被当作字符串转义，沿用源方言的字节解码。
    if is_postgres_bytea_export_column(database_type, column_type) {
        return format_postgres_bytea_export_literal(value);
    }
    if database_type == Some(DatabaseType::Mysql) && column_type.is_some_and(is_mysql_bit_type) {
        return format_mysql_bit_literal(value);
    }
    if let Some(literal) = format_mysql_binary_export_column_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(number) = value.as_number() {
        return number.to_string();
    }
    if let Some(value) = value.as_bool() {
        return if value { "TRUE" } else { "FALSE" }.to_string();
    }
    if let Some(arr) = value.as_array() {
        if database_type == Some(DatabaseType::Postgres) {
            // The array text carries its own backslash escapes, which a plain
            // '...' literal keeps verbatim under PostgreSQL's default
            // `standard_conforming_strings = on`, as it does for other text.
            return quote_standard_export_sql_string(&format_pg_array_text(arr));
        }
    }

    let text = value.as_str().map_or_else(|| Cow::Owned(value.to_string()), Cow::Borrowed);
    if is_mysql_compatible_export_literal_target(database_type) {
        return quote_mysql_compatible_export_sql_string(&text);
    }
    quote_standard_export_sql_string(&text)
}

fn format_export_sql_literal_for_database(value: &Value, database_type: Option<DatabaseType>) -> String {
    if value.is_null() {
        return "NULL".to_string();
    }
    if let Some(number) = value.as_number() {
        return number.to_string();
    }
    if let Some(value) = value.as_bool() {
        if matches!(database_type, Some(DatabaseType::Dameng) | Some(DatabaseType::SqlServer)) {
            return if value { "1" } else { "0" }.to_string();
        }
        return if value { "TRUE" } else { "FALSE" }.to_string();
    }
    if let Some(arr) = value.as_array() {
        return format_pg_array_sql_literal(arr);
    }
    let text = value.as_str().map_or_else(|| Cow::Owned(value.to_string()), Cow::Borrowed);
    quote_export_sql_string_for_database(&text, database_type)
}

fn format_export_sql_literal_typed(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    sqlserver_unicode_string: bool,
) -> String {
    if let Some(literal) = crate::data_grid_sql::format_sqlite_export_literal(value, database_type, column_type) {
        return literal;
    }
    if is_postgres_bytea_export_column(database_type, column_type) {
        return format_postgres_bytea_export_literal(value);
    }
    if is_postgres_json_export_column(database_type, column_type) {
        return format_postgres_json_export_literal(value);
    }
    if database_type == Some(DatabaseType::Postgres) && is_postgres_vector_type(column_type) {
        return format_postgres_vector_sql_literal(value);
    }
    if matches!(database_type, Some(DatabaseType::Mysql)) && column_type.is_some_and(is_mysql_bit_type) {
        return format_mysql_bit_literal(value);
    }
    if database_type == Some(DatabaseType::Dameng) {
        if let Some(literal) = crate::data_grid_sql::format_dameng_geometry_literal(value, column_type) {
            return literal;
        }
    }
    if let Some(literal) = format_mysql_spatial_export_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(literal) = format_xugu_spatial_export_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(literal) = format_sqlserver_spatial_export_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(literal) = format_mysql_binary_export_column_literal(value, database_type, column_type) {
        return literal;
    }
    if is_mysql_compatible_export_literal_target(database_type) && column_type.is_some_and(is_export_numeric_type) {
        if let Some(literal) = format_export_numeric_literal(value) {
            return literal;
        }
    }
    if is_sqlserver_binary_export_column(database_type, column_type) {
        if let Some(literal) = format_sqlserver_binary_export_literal(value) {
            return literal;
        }
    }
    if let Some(arr) = value.as_array() {
        if matches!(database_type, Some(DatabaseType::ClickHouse) | Some(DatabaseType::Databend)) {
            return format_ch_array_sql_literal(arr);
        }
    }
    if let Some(literal) = format_oracle_raw_export_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(literal) = format_oracle_export_temporal_literal(value, database_type, column_type) {
        return literal;
    }
    if let Some(literal) = format_export_temporal_literal(value, database_type, column_type) {
        return literal;
    }
    if sqlserver_unicode_string {
        if let Some(text) = value.as_str() {
            return format!("N{}", quote_standard_export_sql_string(text));
        }
    }
    format_export_sql_literal_for_database(value, database_type)
}

fn format_postgres_bytea_export_literal(value: &Value) -> String {
    if value.is_null() {
        return "NULL".to_string();
    }
    if let Some(text) = value.as_str() {
        // The text protocol returns PostgreSQL's own \x prefix instead of DBX's 0x.
        if let Some(hex) = strip_postgres_bytea_hex_prefix(text).filter(|hex| is_postgres_bytea_hex_payload(hex)) {
            return format!("decode('{hex}','hex')");
        }
    }
    let text = value.as_str().map_or_else(|| value.to_string(), ToString::to_string);
    quote_postgres_string_literal(&text)
}

fn format_postgres_json_export_literal(value: &Value) -> String {
    if value.is_null() {
        return "NULL".to_string();
    }
    let text = value.as_str().map_or_else(|| value.to_string(), ToString::to_string);
    // PostgreSQL standard strings keep backslashes literal; JSON text needs its
    // own escape sequences, so only SQL-escape the surrounding string delimiter.
    quote_postgres_string_literal(&text)
}

/// Quotes a string literal for ANSI-SQL-family export targets (SQL Server,
/// SQLite, Oracle, DuckDB, and every other engine that falls through to this
/// default quoting path, plus the dialect-neutral `format_standard_sql_literal`
/// caller). These dialects do not treat backslash as an escape character --
/// only a doubled quote mark escapes an embedded `'`. Escaping backslashes
/// would corrupt any value that legitimately contains one (e.g. JSON text
/// with `\u00e9` escapes), turning `\u00e9` into `\\u00e9` on export/import
/// round-trips.
fn quote_standard_export_sql_string(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Decodes JSON-style `\uXXXX` Unicode escapes (including surrogate pairs)
/// into their literal characters, leaving every other backslash sequence
/// untouched. Used only by the opt-in "preserve original language" export
/// option: application code (e.g. `encodeJsonValuesForDb`-style helpers) may
/// deliberately store ASCII-escaped Unicode in a TEXT column so the value
/// survives non-Unicode-aware storage; this renders that text human-readable
/// directly in the exported `.sql` file without touching the stored bytes in
/// the source database or breaking the round-trip for any other backslash
/// usage (e.g. a literal `\n`, a Windows path, or a doubled SQL quote).
fn decode_unicode_escapes_for_export(text: &str) -> String {
    if !text.contains("\\u") {
        return text.to_string();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut result = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && chars.get(i + 1) == Some(&'u') {
            if let Some(high) = parse_hex4(&chars, i + 2) {
                if (0xD800..=0xDBFF).contains(&high) {
                    // Possible surrogate pair: look for a trailing \uDC00-\uDFFF.
                    let low = if chars.get(i + 6) == Some(&'\\') && chars.get(i + 7) == Some(&'u') {
                        parse_hex4(&chars, i + 8).filter(|low| (0xDC00..=0xDFFF).contains(low))
                    } else {
                        None
                    };
                    if let Some(low) = low {
                        let combined = 0x10000u32 + ((high - 0xD800) << 10) + (low - 0xDC00);
                        if let Some(decoded) = char::from_u32(combined) {
                            result.push(decoded);
                            i += 12;
                            continue;
                        }
                    }
                    // Lone high surrogate: not representable as a char, keep as-is.
                    result.push(chars[i]);
                    i += 1;
                    continue;
                }
                if let Some(decoded) = char::from_u32(high) {
                    result.push(decoded);
                    i += 6;
                    continue;
                }
            }
        }
        result.push(chars[i]);
        i += 1;
    }
    result
}

fn parse_hex4(chars: &[char], start: usize) -> Option<u32> {
    let slice = chars.get(start..start + 4)?;
    let hex: String = slice.iter().collect();
    u32::from_str_radix(&hex, 16).ok()
}

/// SQL Server binary column types. The driver exposes their values as
/// `0x`-prefixed hex text, and T-SQL only accepts that text as an unquoted
/// binary literal: exporting it as a quoted string makes the import fail with
/// SQL Server error 257 ("Implicit conversion from data type varchar to
/// varbinary(max) is not allowed. Use the CONVERT function to run this query.").
fn is_sqlserver_binary_export_column(database_type: Option<DatabaseType>, column_type: Option<&str>) -> bool {
    if database_type != Some(DatabaseType::SqlServer) {
        return false;
    }
    column_type.is_some_and(|column_type| {
        let normalized = column_type.trim().to_ascii_lowercase();
        let base = normalized.split(['(', ' ', '\t', '\n']).next().unwrap_or("").trim();
        matches!(base, "binary" | "varbinary" | "image" | "timestamp" | "rowversion")
    })
}

/// SQL Server columns that can never take an explicit `INSERT` value:
/// `timestamp`/`rowversion` counters and computed columns both reject supplied
/// values ("Cannot insert an explicit value into a timestamp column" / "Cannot
/// insert a value into the computed column"), so INSERT scripts (grid copy, SQL
/// export) must omit them, the same way generated columns are omitted for
/// PostgreSQL and MySQL (issue #10764).
fn is_sqlserver_non_insertable_export_column(
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    column_extra: Option<&str>,
) -> bool {
    if database_type != Some(DatabaseType::SqlServer) {
        return false;
    }
    if column_extra.is_some_and(|extra| {
        let lower = extra.trim().to_ascii_lowercase();
        lower == "computed" || lower.starts_with("computed ") || lower.starts_with("as (")
    }) {
        return true;
    }
    column_type.is_some_and(|column_type| {
        let normalized = column_type.trim().to_ascii_lowercase();
        let base = normalized.split(['(', ' ', '\t', '\n']).next().unwrap_or("").trim();
        matches!(base, "timestamp" | "rowversion")
    })
}

/// Renders a SQL Server binary value as a T-SQL binary literal (`0x..`). Values
/// that are not `0x`-prefixed hex text keep the previous string quoting, so an
/// unexpected driver encoding is not silently reinterpreted.
fn format_sqlserver_binary_export_literal(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    let hex = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X"))?;
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("0x{hex}"))
}

fn format_oracle_raw_export_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    if !matches!(database_type, Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle)) {
        return None;
    }
    let column_type = column_type?.trim().to_ascii_lowercase();
    if column_type.split('(').next().map(str::trim) != Some("raw") && column_type != "long raw" {
        return None;
    }
    crate::data_grid_sql::format_oracle_raw_literal_text(value.as_str()?)
}

fn is_sqlserver_unicode_export_type(column_type: &str) -> bool {
    let base = column_type.trim().split(|ch: char| ch == '(' || ch.is_whitespace()).next().unwrap_or("");
    ["nchar", "nvarchar", "ntext", "sysname"].iter().any(|candidate| base.eq_ignore_ascii_case(candidate))
}

fn quote_export_sql_string_for_database(text: &str, database_type: Option<DatabaseType>) -> String {
    match database_type {
        Some(DatabaseType::Dameng) => quote_dameng_export_sql_string(text),
        Some(DatabaseType::Postgres) => quote_postgres_string_literal(text),
        Some(DatabaseType::OpenGauss) => quote_standard_export_sql_string(text),
        database_type if is_mysql_compatible_export_literal_target(database_type) => {
            quote_mysql_compatible_export_sql_string(text)
        }
        // Not MySQL-wire targets, but both engines interpret backslash escape
        // sequences in string literals, so they must keep backslash escaping for
        // round-trip correctness. Neither has MySQL's `\Z`, though, so the SUB
        // byte is spelled `\x1a` (see [`SubControlEscape`]).
        Some(DatabaseType::ClickHouse | DatabaseType::Snowflake) => {
            quote_backslash_escaped_export_sql_string(text, SubControlEscape::Hex)
        }
        // TDengine also interprets `\` escape sequences in string literals
        // (verified against 3.4.2.8: `SELECT LENGTH('a\\b')` is 3), so `\` must
        // double for the export→import round trip (#15456). Its escape table is
        // smaller than MySQL's — `\0`, `\b`, `\f`, `\Z` and `\xhh` are not
        // spelled there — so other control bytes stay raw instead of borrowing
        // the MySQL spellings.
        Some(DatabaseType::Tdengine) => quote_tdengine_export_sql_string(text),
        _ => quote_standard_export_sql_string(text),
    }
}

/// TDengine string quoting: `\` doubles (TDengine parses backslash escapes in
/// single-quoted literals) and `'` doubles as usual; every other byte stays
/// raw (#15456).
fn quote_tdengine_export_sql_string(text: &str) -> String {
    format!("'{}'", text.replace('\\', "\\\\").replace('\'', "''"))
}

fn quote_dameng_export_sql_string(text: &str) -> String {
    if !text.contains('\0') {
        return quote_standard_export_sql_string(text);
    }

    let mut parts = Vec::new();
    for (index, segment) in text.split('\0').enumerate() {
        if index > 0 {
            parts.push("CHR(0)".to_string());
        }
        if !segment.is_empty() {
            parts.push(quote_standard_export_sql_string(segment));
        }
    }
    parts.join(" || ")
}

/// How a backslash-escaping dialect spells the 0x1A (SUB / Ctrl-Z) byte.
///
/// `\Z` is a MySQL-family escape. ClickHouse has no `\Z` in its escape table and
/// reads the sequence as a literal backslash followed by `Z`; Snowflake has none
/// either and drops the backslash, yielding `Z`. Both therefore corrupt a stored
/// SUB byte. Both accept the `\xhh` hexadecimal escape, which spells the byte the
/// value actually holds.
#[derive(Clone, Copy)]
enum SubControlEscape {
    /// The MySQL-family `\Z`.
    BackslashZ,
    /// `\x1a`, for dialects whose escape table has no `\Z`.
    Hex,
}

fn quote_mysql_compatible_export_sql_string(text: &str) -> String {
    quote_backslash_escaped_export_sql_string(text, SubControlEscape::BackslashZ)
}

fn quote_backslash_escaped_export_sql_string(text: &str, sub_control: SubControlEscape) -> String {
    let mut escaped = String::with_capacity(text.len() + 2);
    escaped.push('\'');
    for ch in text.chars() {
        match ch {
            // Keep control characters out of the physical script layout while
            // relying on the dialect's escapes.
            '\0' => escaped.push_str("\\0"),
            '\x08' => escaped.push_str("\\b"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\x0c' => escaped.push_str("\\f"),
            '\x1a' => escaped.push_str(match sub_control {
                SubControlEscape::BackslashZ => "\\Z",
                SubControlEscape::Hex => "\\x1a",
            }),
            '\\' => escaped.push_str("\\\\"),
            '\'' => escaped.push_str("''"),
            _ => escaped.push(ch),
        }
    }
    escaped.push('\'');
    escaped
}

fn is_mysql_compatible_export_literal_target(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(DatabaseType::Mysql | DatabaseType::Doris | DatabaseType::StarRocks | DatabaseType::Goldendb)
    )
}

fn format_oracle_export_temporal_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    if !matches!(database_type, Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle)) {
        return None;
    }
    let column_type = column_type?;
    let lower = column_type.trim().trim_matches('"').to_ascii_lowercase();
    let base = lower.split(['(', ' ', '\t', '\n']).next().unwrap_or("");
    let kind = match base {
        "timestampdty" => ExportTemporalKind::DateTime,
        "timestamptz_dty" => ExportTemporalKind::DateTimeWithTimeZone,
        _ => export_temporal_column_kind(database_type, column_type)?,
    };
    let text = value.as_str()?;
    let Some(parts) = parse_export_date_parts(text) else {
        let (datetime, _) = text.rsplit_once(' ')?;
        parse_export_local_temporal_parts(datetime)?;
        let normalized_type = match base {
            "timestampdty" => "TIMESTAMP",
            "timestamptz_dty" => "TIMESTAMP WITH TIME ZONE",
            _ => column_type,
        };
        return crate::data_grid_sql::format_oracle_temporal_literal(text, Some(normalized_type));
    };
    if base == "date" {
        return Some(format_oracle_export_date_parts_literal(&parts));
    }

    let fraction = parts.fraction.as_deref().unwrap_or_default();
    let datetime = format!("{} {}{fraction}", parts.date, parts.time);
    let mask = if fraction.is_empty() { "YYYY-MM-DD HH24:MI:SS" } else { "YYYY-MM-DD HH24:MI:SS.FF" };
    if kind == ExportTemporalKind::DateTimeWithTimeZone && !parts.zone.is_empty() {
        let zone = normalize_export_timezone(&parts.zone);
        return Some(format!("TO_TIMESTAMP_TZ('{datetime} {zone}', '{mask} TZH:TZM')"));
    }
    Some(format!("TO_TIMESTAMP('{datetime}', '{mask}')"))
}

fn format_oracle_export_date_parts_literal(parts: &ExportRfc3339Parts) -> String {
    if export_temporal_parts_are_midnight(parts) {
        format!("DATE '{}'", parts.date)
    } else {
        format!("TO_DATE('{} {}', 'YYYY-MM-DD HH24:MI:SS')", parts.date, parts.time)
    }
}

fn export_temporal_parts_are_midnight(parts: &ExportRfc3339Parts) -> bool {
    parts.time == "00:00:00"
        && parts
            .fraction
            .as_deref()
            .map(|fraction| fraction.trim_start_matches('.').chars().all(|ch| ch == '0'))
            .unwrap_or(true)
}

fn format_export_temporal_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    let text = value.as_str()?;
    let column_type = column_type?;
    if database_type == Some(DatabaseType::SqlServer) {
        return crate::sqlserver_temporal::normalize_sqlserver_temporal_literal(text, Some(column_type))
            .map(|text| quote_standard_export_sql_string(&text));
    }
    let kind = export_temporal_column_kind(database_type, column_type)?;
    format_rfc3339_export_temporal_text(text, kind, database_type).map(|text| quote_standard_export_sql_string(&text))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExportTemporalKind {
    Date,
    Time,
    DateTime,
    DateTimeWithTimeZone,
}

fn export_temporal_column_kind(database_type: Option<DatabaseType>, column_type: &str) -> Option<ExportTemporalKind> {
    let lower = column_type.trim().trim_matches('"').to_ascii_lowercase();
    let base = lower.split(['(', ' ', '\t', '\n']).next().unwrap_or("");
    match base {
        "date" if matches!(database_type, Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle)) => {
            Some(ExportTemporalKind::DateTime)
        }
        "date" => Some(ExportTemporalKind::Date),
        "time" => Some(ExportTemporalKind::Time),
        "datetime" | "datetime2" | "smalldatetime" | "datetime64" => Some(ExportTemporalKind::DateTime),
        "datetimeoffset" | "timestamptz" => Some(ExportTemporalKind::DateTimeWithTimeZone),
        _ if lower.starts_with("timestamp")
            && (lower.contains("with time zone") || lower.contains("with local time zone")) =>
        {
            Some(ExportTemporalKind::DateTimeWithTimeZone)
        }
        _ if lower.starts_with("timestamp") => Some(ExportTemporalKind::DateTime),
        _ => None,
    }
}

fn format_rfc3339_export_temporal_text(
    text: &str,
    kind: ExportTemporalKind,
    database_type: Option<DatabaseType>,
) -> Option<String> {
    let parts = parse_export_rfc3339_parts(text)?;
    let fraction = normalize_export_fraction(parts.fraction.as_deref(), database_type);
    match kind {
        ExportTemporalKind::Date => Some(parts.date),
        ExportTemporalKind::Time => Some(format!("{}{fraction}", parts.time)),
        ExportTemporalKind::DateTime => Some(format!("{} {}{fraction}", parts.date, parts.time)),
        ExportTemporalKind::DateTimeWithTimeZone => {
            Some(format!("{} {}{fraction}{}", parts.date, parts.time, normalize_export_timezone(&parts.zone)))
        }
    }
}

struct ExportRfc3339Parts {
    date: String,
    time: String,
    fraction: Option<String>,
    zone: String,
}

fn parse_export_date_parts(text: &str) -> Option<ExportRfc3339Parts> {
    parse_export_rfc3339_parts(text).or_else(|| parse_export_local_temporal_parts(text))
}

fn parse_export_local_temporal_parts(text: &str) -> Option<ExportRfc3339Parts> {
    let bytes = text.as_bytes();
    if bytes.len() < 10 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let date = &text[0..10];
    if !date.as_bytes().iter().enumerate().all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit()) {
        return None;
    }
    if bytes.len() == 10 {
        return Some(ExportRfc3339Parts {
            date: date.to_string(),
            time: "00:00:00".to_string(),
            fraction: None,
            zone: String::new(),
        });
    }
    let separator = *bytes.get(10)?;
    if separator != b'T' && separator != b' ' {
        return None;
    }
    if bytes.len() < 19 || bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let time = &text[11..19];
    if !time.as_bytes().iter().enumerate().all(|(index, byte)| matches!(index, 2 | 5) || byte.is_ascii_digit()) {
        return None;
    }
    let rest = &text[19..];
    let fraction = if let Some(rest) = rest.strip_prefix('.') {
        let digit_count = rest.chars().take_while(|ch| ch.is_ascii_digit()).count();
        if digit_count == 0 || digit_count > 9 || digit_count != rest.len() {
            return None;
        }
        Some(format!(".{}", &rest[..digit_count]))
    } else if rest.is_empty() {
        None
    } else {
        return None;
    };
    Some(ExportRfc3339Parts { date: date.to_string(), time: time.to_string(), fraction, zone: String::new() })
}

fn parse_export_rfc3339_parts(text: &str) -> Option<ExportRfc3339Parts> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let separator = *bytes.get(10)?;
    if separator != b'T' && separator != b' ' {
        return None;
    }
    if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let date = &text[0..10];
    let time = &text[11..19];
    if !date.as_bytes().iter().enumerate().all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit())
        || !time.as_bytes().iter().enumerate().all(|(index, byte)| matches!(index, 2 | 5) || byte.is_ascii_digit())
    {
        return None;
    }
    let rest = &text[19..];
    let (fraction, zone) = if let Some(rest) = rest.strip_prefix('.') {
        let digit_count = rest.chars().take_while(|ch| ch.is_ascii_digit()).count();
        if digit_count == 0 || digit_count > 9 {
            return None;
        }
        (Some(format!(".{}", &rest[..digit_count])), &rest[digit_count..])
    } else {
        (None, rest)
    };
    if zone.eq_ignore_ascii_case("z") || is_export_timezone_offset(zone) {
        Some(ExportRfc3339Parts { date: date.to_string(), time: time.to_string(), fraction, zone: zone.to_string() })
    } else {
        None
    }
}

fn normalize_export_fraction(fraction: Option<&str>, database_type: Option<DatabaseType>) -> String {
    match fraction {
        Some(fraction) if database_type == Some(DatabaseType::Mysql) && fraction.len() > 7 => fraction[..7].to_string(),
        Some(fraction) => fraction.to_string(),
        None => String::new(),
    }
}

fn normalize_export_timezone(zone: &str) -> String {
    if zone.eq_ignore_ascii_case("z") {
        "+00:00".to_string()
    } else {
        zone.to_string()
    }
}

fn is_export_timezone_offset(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 6
        && matches!(bytes[0], b'+' | b'-')
        && bytes[3] == b':'
        && bytes[1].is_ascii_digit()
        && bytes[2].is_ascii_digit()
        && bytes[4].is_ascii_digit()
        && bytes[5].is_ascii_digit()
}

fn is_mysql_bit_type(column_type: &str) -> bool {
    let trimmed = column_type.trim();
    let lower = trimmed.to_ascii_lowercase();
    lower == "bit" || lower.starts_with("bit(") || lower.starts_with("bit ")
}

fn format_mysql_bit_literal(value: &Value) -> String {
    match value {
        Value::Null => "NULL".to_string(),
        Value::Bool(value) => {
            if *value {
                "b'1'".to_string()
            } else {
                "b'0'".to_string()
            }
        }
        Value::Number(value) => {
            let s = value.to_string();
            if s == "0" || s == "1" {
                format!("b'{s}'")
            } else {
                s
            }
        }
        Value::String(value) => {
            let trimmed = value.trim();
            if trimmed.eq_ignore_ascii_case("true") {
                return "b'1'".to_string();
            }
            if trimmed.eq_ignore_ascii_case("false") {
                return "b'0'".to_string();
            }
            if trimmed == "0" || trimmed == "1" {
                return format!("b'{trimmed}'");
            }
            if !trimmed.is_empty() && trimmed.bytes().all(|byte| byte == b'0' || byte == b'1') {
                return format!("b'{trimmed}'");
            }
            format!("b{}", quote_mysql_compatible_export_sql_string(value))
        }
        other => format_export_sql_literal(other),
    }
}

fn is_mysql_binary_export_type(column_type: &str) -> bool {
    let lower = column_type.trim().to_ascii_lowercase();
    let base = lower.split(['(', ':', ' ', '\t', '\n']).next().unwrap_or("").trim();
    matches!(base, "binary" | "varbinary" | "blob" | "tinyblob" | "mediumblob" | "longblob")
}

pub(crate) fn is_mysql_spatial_export_type(column_type: &str) -> bool {
    let base = column_type
        .trim()
        .to_ascii_lowercase()
        .split(['(', ':', ' ', '\t', '\n'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    matches!(
        base.as_str(),
        "geometry"
            | "point"
            | "linestring"
            | "polygon"
            | "multipoint"
            | "multilinestring"
            | "multipolygon"
            | "geometrycollection"
            | "geomcollection"
    )
}

pub(crate) fn is_geometry_spatial_column_type(column_type: &str) -> bool {
    let normalized = column_type.trim().to_ascii_lowercase();
    let base = normalized.split(['(', ':', ' ', '\t', '\n']).next().unwrap_or("").trim();
    matches!(base, "geometry" | "geography")
}

// PostgreSQL database export streams carry only values, not the spatial
// metadata used by grid exports. Preserve PostGIS's canonical HEXEWKB text
// behind a marker so normal query decoding cannot turn it into display WKT.
const POSTGRES_SPATIAL_EXPORT_PREFIX: &str = "DBX_PG_EWKB:";

fn is_postgres_spatial_export_type(column_type: &str) -> bool {
    // Catalog array types may include a scalar typmod before the array suffix.
    // Their text representation is an array literal, not a single HEXEWKB value.
    if column_type.trim_end().ends_with("[]") {
        return false;
    }
    let mut quoted = false;
    let mut start = 0;
    let mut end = column_type.len();
    for (index, ch) in column_type.char_indices() {
        match ch {
            '"' => quoted = !quoted,
            '.' if !quoted => start = index + 1,
            '(' if !quoted => {
                end = index;
                break;
            }
            _ => {}
        }
    }
    let name = column_type[start..end].trim();
    if let Some(name) = name.strip_prefix('"').and_then(|name| name.strip_suffix('"')) {
        matches!(name, "geometry" | "geography")
    } else {
        name.eq_ignore_ascii_case("geometry") || name.eq_ignore_ascii_case("geography")
    }
}

fn postgres_spatial_export_hex<'a>(
    value: &'a Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Result<Option<&'a str>, String> {
    if database_type != Some(DatabaseType::Postgres) || !column_type.is_some_and(is_postgres_spatial_export_type) {
        return Ok(None);
    }
    let Some(hex) = value.as_str().and_then(|text| text.strip_prefix(POSTGRES_SPATIAL_EXPORT_PREFIX)) else {
        return Ok(None);
    };
    if hex.is_empty() || hex.len() % 2 != 0 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid PostgreSQL spatial export value: expected hexadecimal EWKB".to_string());
    }
    // Do not use the display WKB decoder to validate/re-encode: PostGIS also
    // supports curves and surfaces that the preview decoder does not support.
    Ok(Some(hex))
}

/// Xugu returns spatial values as readable WKT/EWKT text. Plain WKT is
/// accepted by the server, but it cannot carry a non-zero SRID; database
/// exports therefore select EWKT and replay it through the Xugu constructor.
/// This branch is intentionally Xugu-only so PostgreSQL/PostGIS and other
/// dialects retain their existing export behavior.
pub(crate) fn format_xugu_spatial_export_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    format_xugu_spatial_export_literal_with_srid(value, database_type, column_type, None)
}

fn format_xugu_spatial_export_literal_with_srid(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    srid: Option<u32>,
) -> Option<String> {
    if database_type != Some(DatabaseType::Xugu) || !column_type.is_some_and(is_geometry_spatial_column_type) {
        return None;
    }
    if value.is_null() {
        return Some("NULL".to_string());
    }
    let text = value.as_str().map_or_else(|| value.to_string(), ToString::to_string);
    let trimmed = text.trim_start();
    if trimmed.len() > 5 && trimmed[..5].eq_ignore_ascii_case("SRID=") {
        return Some(format!("ST_GeomFromEWKT({})", quote_standard_export_sql_string(&text)));
    }
    if let Some(srid) = srid.filter(|srid| *srid != 0) {
        return Some(format!("ST_GeomFromEWKT({})", quote_standard_export_sql_string(&format!("SRID={srid};{text}"))));
    }
    // Xugu accepts a plain WKT string for both GEOMETRY and GEOGRAPHY. Keep
    // that form for SRID 0/legacy values rather than inventing a constructor.
    Some(quote_standard_export_sql_string(&text))
}

pub(crate) fn is_sqlserver_spatial_export_type(column_type: &str) -> Option<&'static str> {
    let lower = column_type.trim().trim_matches(['[', ']']).to_ascii_lowercase();
    let base = lower.split(['(', ':', ' ', '\t', '\n']).next().unwrap_or("").trim();
    let base = base.split('.').next_back().unwrap_or(base).trim_matches(['[', ']']).trim();
    if base == "geometry" {
        Some("geometry")
    } else if base == "geography" {
        Some("geography")
    } else {
        None
    }
}

/// SQL Server exposes spatial columns as `geometry` and `geography`. T-SQL
/// rejects inserting plain string literals into spatial columns (`Operand type
/// clash: varchar is incompatible with geometry`). Database exports and INSERT
/// scripts construct spatial instances via `geometry::STGeomFromText(wkt, srid)`
/// or `geography::STGeomFromText(wkt, srid)`. Default SRID is 0 for geometry
/// and 4326 for geography.
pub(crate) fn format_sqlserver_spatial_export_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    format_sqlserver_spatial_export_literal_with_srid(value, database_type, column_type, None)
}

fn format_sqlserver_spatial_export_literal_with_srid(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    spatial_srid: Option<u32>,
) -> Option<String> {
    if database_type != Some(DatabaseType::SqlServer) {
        return None;
    }
    let kind = column_type.and_then(is_sqlserver_spatial_export_type)?;
    if value.is_null() {
        return Some("NULL".to_string());
    }
    let text = value.as_str().map_or_else(|| value.to_string(), ToString::to_string);
    let trimmed = text.trim();
    if trimmed.to_ascii_lowercase().starts_with("geometry::") || trimmed.to_ascii_lowercase().starts_with("geography::")
    {
        return Some(trimmed.to_string());
    }
    let (wkt, marker_srid) = extract_sqlserver_spatial_wkt_and_srid(trimmed);
    let effective_srid = marker_srid
        .or(spatial_srid)
        .filter(|&srid| srid != 0 || kind != "geography")
        .unwrap_or(if kind == "geography" { 4326 } else { 0 });
    Some(format!("{kind}::STGeomFromText({}, {effective_srid})", quote_standard_export_sql_string(wkt)))
}

fn extract_sqlserver_spatial_wkt_and_srid(text: &str) -> (&str, Option<u32>) {
    let trimmed = text.trim();
    if trimmed.len() > 5 && trimmed[..5].eq_ignore_ascii_case("srid=") {
        if let Some((srid_part, wkt_part)) = trimmed[5..].split_once(';') {
            if let Ok(srid) = srid_part.trim().parse::<u32>() {
                if srid > 0 {
                    return (wkt_part.trim(), Some(srid));
                } else {
                    return (wkt_part.trim(), None);
                }
            }
        }
    }
    (trimmed, None)
}

/// PostgreSQL's geometry text input treats a plain WKT literal as SRID 0,
/// which then fails the typmod check on columns declared with a concrete
/// SRID (#12095: `Geometry SRID (0) does not match column SRID (4326)`).
/// Query results already carry the per-cell SRID next to the WKT, so replay
/// it through `ST_GeomFromEWKT('SRID=n;WKT')`; without a known non-zero
/// SRID the plain WKT literal is the best available form.
fn format_postgres_spatial_export_literal_with_srid(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    srid: Option<u32>,
) -> Option<String> {
    if database_type != Some(DatabaseType::Postgres) || !column_type.is_some_and(is_geometry_spatial_column_type) {
        return None;
    }
    let Value::String(text) = value else {
        return None;
    };
    let trimmed = text.trim_start();
    if trimmed.len() > 5 && trimmed[..5].eq_ignore_ascii_case("SRID=") {
        return Some(format!("ST_GeomFromEWKT({})", quote_standard_export_sql_string(text)));
    }
    let srid = srid.filter(|srid| *srid != 0)?;
    Some(format!("ST_GeomFromEWKT({})", quote_standard_export_sql_string(&format!("SRID={srid};{text}"))))
}

/// Database exports encode MySQL spatial cells as `DBX_WKB:<srid>:<hex>` while
/// reading them. Keeping this marker internal lets the normal JSON row shape
/// and all non-export query paths continue to expose readable WKT values.
pub(crate) fn format_mysql_spatial_export_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    if database_type != Some(DatabaseType::Mysql) || !column_type.is_some_and(is_mysql_spatial_export_type) {
        return None;
    }
    let Value::String(value) = value else {
        return value.is_null().then(|| "NULL".to_string());
    };
    let marker = value.strip_prefix("DBX_WKB:")?;
    let (srid, hex) = marker.split_once(':')?;
    if srid.is_empty()
        || !srid.as_bytes().iter().all(u8::is_ascii_digit)
        || hex.is_empty()
        || hex.len() % 2 != 0
        || !hex.as_bytes().iter().all(u8::is_ascii_hexdigit)
    {
        return None;
    }
    let wkb = decode_mysql_spatial_export_wkb(hex)?;
    crate::db::wkb::decode_wkb_geometry(&wkb)?;
    let srid = srid.parse::<u32>().ok()?;
    Some(if srid == 0 { format!("ST_GeomFromWKB(0x{hex})") } else { format!("ST_GeomFromWKB(0x{hex}, {srid})") })
}

fn decode_mysql_spatial_export_wkb(hex: &str) -> Option<Vec<u8>> {
    fn nibble(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }

    hex.as_bytes().chunks_exact(2).map(|pair| Some((nibble(pair[0])? << 4) | nibble(pair[1])?)).collect()
}

/// MySQL-family binary columns arrive from the drivers as `0x` hex text.
/// Emit the family-wide `X'...'` literal: MySQL and GoldenDB accept it, while
/// StarRocks and Doris parse only this binary literal form (`0x...` lexes as an
/// identifier there). One spelling also covers legacy profile connections whose
/// export options still report `DatabaseType::Mysql` for a Doris/StarRocks
/// server. The column-type guard keeps text columns that merely start with `0x`
/// quoted (#2614, #17329).
fn format_mysql_binary_export_column_literal(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
) -> Option<String> {
    if is_mysql_compatible_export_literal_target(database_type) && column_type.is_some_and(is_mysql_binary_export_type)
    {
        return format_mysql_binary_export_literal(value);
    }
    None
}

fn format_mysql_binary_export_literal(value: &Value) -> Option<String> {
    match value {
        Value::Null => Some("NULL".to_string()),
        Value::String(text) => format_mysql_binary_export_literal_text(text),
        _ => None,
    }
}

fn format_mysql_binary_export_literal_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let hex = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X"))?;
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    // Driver values always have an even number of hex digits; an odd count is
    // padded the way MySQL treats 0xabc as 0x0abc so X'...' stays parseable.
    Some(if hex.is_empty() {
        "X''".to_string()
    } else if hex.len() % 2 == 1 {
        format!("X'0{hex}'")
    } else {
        format!("X'{hex}'")
    })
}

fn is_export_numeric_type(column_type: &str) -> bool {
    // 每个字段值都走类型判断；按完整词元扫描一次，避免对非数值列反复切分类型名。
    column_type.to_ascii_lowercase().split(|ch: char| !ch.is_ascii_alphanumeric()).any(|token| {
        matches!(
            token,
            "int"
                | "integer"
                | "bigint"
                | "smallint"
                | "tinyint"
                | "mediumint"
                | "serial"
                | "number"
                | "numeric"
                | "decimal"
                | "dec"
                | "fixed"
                | "float"
                | "double"
                | "real"
        )
    })
}

fn format_export_numeric_literal(value: &Value) -> Option<String> {
    match value {
        Value::Number(number) => Some(number.to_string()),
        Value::String(text) if is_export_numeric_literal(text) => Some(text.to_string()),
        _ => None,
    }
}

fn export_column_type<'a>(
    column_types: &'a [Option<String>],
    index: usize,
    database_type: Option<DatabaseType>,
    spatial_columns: &HashMap<usize, Option<u32>>,
) -> Option<&'a str> {
    column_types.get(index).and_then(|value| value.as_deref()).filter(|value| !value.trim().is_empty()).or_else(|| {
        if spatial_columns.contains_key(&index) {
            match database_type {
                Some(DatabaseType::Xugu) => Some("GEOMETRY"),
                Some(DatabaseType::SqlServer) => Some("geometry"),
                _ => None,
            }
        } else {
            None
        }
    })
}

fn format_export_sql_literal_typed_with_spatial(
    value: &Value,
    database_type: Option<DatabaseType>,
    column_type: Option<&str>,
    sqlserver_unicode_string: bool,
    spatial_srid: Option<u32>,
) -> String {
    if let Some(literal) = format_xugu_spatial_export_literal_with_srid(value, database_type, column_type, spatial_srid)
    {
        return literal;
    }
    if let Some(literal) =
        format_sqlserver_spatial_export_literal_with_srid(value, database_type, column_type, spatial_srid)
    {
        return literal;
    }
    if let Some(literal) =
        format_postgres_spatial_export_literal_with_srid(value, database_type, column_type, spatial_srid)
    {
        return literal;
    }
    format_export_sql_literal_typed(value, database_type, column_type, sqlserver_unicode_string)
}

fn is_export_numeric_literal(text: &str) -> bool {
    if text.trim() != text || text.is_empty() {
        return false;
    }
    text.parse::<f64>().is_ok_and(f64::is_finite)
        && text.chars().all(|ch| ch.is_ascii_digit() || matches!(ch, '+' | '-' | '.' | 'e' | 'E'))
        && text.chars().any(|ch| ch.is_ascii_digit())
}

pub fn build_export_insert_statements(options: BuildExportInsertStatementsOptions) -> Result<Vec<String>, String> {
    build_export_insert_statements_excluding_with_dialect(options, &[], SqlInsertDialect::Source)
}

/// 与 [`build_export_insert_statements`] 行为一致，但可以额外按列名排除若干列
/// （典型场景：导出 SQL 时不带主键）。列名比较忽略大小写。
///
/// 行值与空间列仍然按列在 `columns` 中的原始下标取值，所以调用方不需要自己裁剪
/// 行数据，也不会出现“列删了、值没删”导致的错位。
pub fn build_export_insert_statements_excluding(
    options: BuildExportInsertStatementsOptions,
    exclude_columns: &[String],
) -> Result<Vec<String>, String> {
    build_export_insert_statements_excluding_with_dialect(options, exclude_columns, SqlInsertDialect::Source)
}

/// Whether MySQL would replace `value` with a newly generated id when it is inserted into
/// an `AUTO_INCREMENT` column.
fn is_mysql_zero_auto_increment_value(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.as_f64() == Some(0.0),
        Value::String(text) => text.trim().parse::<f64>() == Ok(0.0),
        _ => false,
    }
}

/// Keeps a stored `0` in an `AUTO_INCREMENT` column when the script is replayed.
///
/// By default MySQL treats an inserted `0` like `NULL` and generates a new id, which breaks
/// every reference to the row. `mysqldump` sets the same mode for its whole dump. Here it
/// surrounds single statements, so that routines and triggers in the script don't record it.
fn wrap_mysql_zero_auto_increment_insert_sql(insert_sql: &str) -> String {
    format!(
        "SET @dbx_export_sql_mode = @@SESSION.sql_mode;\n\
         SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO');\n\
         {insert_sql}\n\
         SET SESSION sql_mode = @dbx_export_sql_mode;"
    )
}

pub(crate) fn build_export_insert_statements_excluding_with_dialect(
    options: BuildExportInsertStatementsOptions,
    exclude_columns: &[String],
    insert_dialect: SqlInsertDialect,
) -> Result<Vec<String>, String> {
    if options.columns.is_empty() || options.rows.is_empty() {
        return Ok(Vec::new());
    }
    let excluded_names: HashSet<&str> = exclude_columns.iter().map(|column| column.trim()).collect();
    let table = export_qualified_table_name(
        options.database_type,
        options.schema.as_deref(),
        options.table_name.as_deref(),
        options.qualified_table_name.as_deref(),
        options.identifier_quote.as_deref(),
        insert_dialect,
    )?;
    let spatial_columns =
        options.spatial_columns.iter().map(|column| (column.column_index, column.srid)).collect::<HashMap<_, _>>();
    let insert_columns = options
        .columns
        .iter()
        .enumerate()
        .filter_map(|(index, column)| {
            let column_type = export_column_type(&options.column_types, index, options.database_type, &spatial_columns);
            let column_name = column.trim();
            let excluded = excluded_names.contains(column_name)
                || (exclude_columns
                    .iter()
                    .filter(|excluded| excluded.trim().eq_ignore_ascii_case(column_name))
                    .count()
                    == 1
                    && options
                        .columns
                        .iter()
                        .filter(|candidate| candidate.trim().eq_ignore_ascii_case(column_name))
                        .count()
                        == 1);
            (is_export_insert_column(
                options.database_type,
                column,
                column_type,
                options.column_extras.get(index).and_then(|value| value.as_deref()),
            ) && !excluded)
                .then(|| {
                    let sqlserver_unicode_string = options.database_type == Some(DatabaseType::SqlServer)
                        && column_type.is_some_and(is_sqlserver_unicode_export_type);
                    (index, column, sqlserver_unicode_string)
                })
        })
        .collect::<Vec<_>>();
    if insert_columns.iter().any(|(index, _, _)| {
        options
            .column_types
            .get(*index)
            .and_then(|column_type| column_type.as_deref())
            .is_some_and(crate::types::is_opaque_aggregate_state_type)
    }) {
        return Err(
            "SQL INSERT export does not support Doris aggregate-state columns; use a representation export for canonical hex bytes"
                .to_string(),
        );
    }
    if insert_columns.is_empty() {
        // Explicitly excluding every writable column remains an error.
        let had_insertable_without_exclusion = options.columns.iter().enumerate().any(|(index, column)| {
            let column_type = export_column_type(&options.column_types, index, options.database_type, &spatial_columns);
            is_export_insert_column(
                options.database_type,
                column,
                column_type,
                options.column_extras.get(index).and_then(|value| value.as_deref()),
            )
        });
        if had_insertable_without_exclusion {
            return Err("No insertable columns remain after excluding columns from the export.".to_string());
        }
        if options.database_type == Some(DatabaseType::Postgres)
            && options.column_extras.iter().any(|extra| is_postgres_generated_column_extra(extra.as_deref()))
        {
            return Ok(vec![format!("INSERT INTO {table} DEFAULT VALUES;"); options.rows.len()]);
        }
        return Ok(Vec::new());
    }
    let batch_size = if insert_dialect == SqlInsertDialect::Source
        && options.database_type.is_some_and(uses_single_row_insert_statements)
    {
        1
    } else {
        let requested = options.batch_size.unwrap_or(DATABASE_EXPORT_INSERT_BATCH_SIZE).max(1);
        if insert_dialect == SqlInsertDialect::Source && options.database_type == Some(DatabaseType::SqlServer) {
            requested.min(1000)
        } else {
            requested
        }
    };
    let columns = insert_columns
        .iter()
        .map(|(_, column, _)| {
            if insert_dialect == SqlInsertDialect::Standard {
                standard_export_identifier(options.database_type, column, options.identifier_quote.as_deref())
            } else if options.database_type == Some(DatabaseType::SapHana) {
                crate::sql_dialect::quote_saphana_insert_identifier(column)
            } else {
                export_data_identifier(options.database_type, column, options.identifier_quote.as_deref())
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut statements = Vec::new();
    // Dameng and SQL Server both reject explicit values for identity columns
    // unless `SET IDENTITY_INSERT <table> ON` wraps the statement (SQL Server
    // error 544), so exported INSERTs must carry the wrapper.
    let needs_identity_insert_wrapper = insert_dialect == SqlInsertDialect::Source
        && matches!(options.database_type, Some(DatabaseType::Dameng) | Some(DatabaseType::SqlServer))
        && insert_columns.iter().any(|(index, _, _)| {
            is_identity_column_extra(options.column_extras.get(*index).and_then(|value| value.as_deref()))
        });

    let mysql_auto_increment_index =
        if insert_dialect == SqlInsertDialect::Source && options.database_type == Some(DatabaseType::Mysql) {
            insert_columns.iter().map(|(index, _, _)| *index).find(|index| {
                options.column_extras.get(*index).and_then(|extra| extra.as_deref()).is_some_and(|extra| {
                    extra.split_whitespace().any(|word| word.eq_ignore_ascii_case("auto_increment"))
                })
            })
        } else {
            None
        };
    // Multi-row batches are written one tuple per line (issue #9814) so exported
    // `.sql` files stay readable in plain text editors. Statements that hold a
    // single tuple keep the compact `VALUES (..);` form, which also preserves
    // the "one INSERT per row" output of the single-row insert mode.
    let overriding = if matches!(options.database_type, Some(DatabaseType::Postgres | DatabaseType::Kingbase))
        && insert_columns.iter().any(|(index, _, _)| {
            is_postgres_generated_always_identity_extra(
                options.column_extras.get(*index).and_then(|value| value.as_deref()),
            )
        }) {
        " OVERRIDING SYSTEM VALUE"
    } else {
        ""
    };
    let statement_head = format!("INSERT INTO {table} ({columns}){overriding} VALUES");
    let statement_prefix = format!("{statement_head} ");
    let output_database_type = if insert_dialect == SqlInsertDialect::Source { options.database_type } else { None };
    let statement_overhead_bytes = export_sql_statement_bytes(output_database_type, &statement_prefix) + 1;
    let target_statement_bytes = DATABASE_EXPORT_TARGET_STATEMENT_BYTES;
    let separator_bytes = export_sql_statement_bytes(output_database_type, ",\n");
    let mut current_values = String::new();
    let mut current_values_bytes = 0usize;
    let mut current_row_count = 0usize;
    let batch_has_zero_id = std::cell::Cell::new(false);

    let flush_values =
        |statements: &mut Vec<String>, values: &mut String, values_bytes: &mut usize, row_count: &mut usize| {
            if *row_count == 0 {
                return;
            }
            let mut insert_sql = String::with_capacity(statement_prefix.len() + values.len() + 1);
            insert_sql.push_str(&statement_head);
            insert_sql.push(if *row_count > 1 { '\n' } else { ' ' });
            insert_sql.push_str(values);
            insert_sql.push(';');
            if output_database_type == Some(DatabaseType::OceanbaseOracle) {
                if let Some(statement) = crate::data_grid_sql::oceanbase_blob_statement(&insert_sql, false) {
                    insert_sql = statement;
                }
            }
            if needs_identity_insert_wrapper {
                statements.push(wrap_dameng_identity_insert_sql_for_table(&insert_sql, &table));
            } else if batch_has_zero_id.take() {
                statements.push(wrap_mysql_zero_auto_increment_insert_sql(&insert_sql));
            } else {
                statements.push(insert_sql);
            }
            values.clear();
            *values_bytes = 0;
            *row_count = 0;
        };

    for (row_index, row) in options.rows.into_iter().enumerate() {
        let mut rendered_row = String::with_capacity(insert_columns.len().saturating_mul(16).saturating_add(2));
        rendered_row.push('(');
        for (column_index, (index, _, sqlserver_unicode_string)) in insert_columns.iter().enumerate() {
            if column_index > 0 {
                rendered_row.push_str(", ");
            }
            let value = row.get(*index).unwrap_or(&Value::Null);
            let column_type =
                export_column_type(&options.column_types, *index, options.database_type, &spatial_columns);
            let spatial_srid = options
                .spatial_values
                .get(row_index)
                .and_then(|values| values.get(*index))
                .copied()
                .flatten()
                .or_else(|| spatial_columns.get(index).copied().flatten());
            let decoded_value;
            let value = if options.preserve_original_language {
                if let Some(text) = value.as_str() {
                    decoded_value = Value::String(decode_unicode_escapes_for_export(text));
                    &decoded_value
                } else if let Some(text) = value.get(SQLITE_TEXT_CELL_KEY).and_then(Value::as_str) {
                    decoded_value =
                        serde_json::json!({ SQLITE_TEXT_CELL_KEY: decode_unicode_escapes_for_export(text) });
                    &decoded_value
                } else {
                    value
                }
            } else {
                value
            };
            let literal = if let Some(hex) = postgres_spatial_export_hex(value, options.database_type, column_type)? {
                // PostGIS accepts canonical HEXEWKB for both geometry and
                // geography. A literal also works in Standard SQL mode and
                // does not depend on the extension's schema/search_path.
                quote_standard_export_sql_string(hex)
            } else if insert_dialect == SqlInsertDialect::Standard {
                format_standard_sql_literal(value, options.database_type, column_type)
            } else if let Some(literal) =
                crate::data_grid_sql::format_oracle_lob_export_literal(value, options.database_type, column_type)?
            {
                literal
            } else {
                format_export_sql_literal_typed_with_spatial(
                    value,
                    options.database_type,
                    column_type,
                    *sqlserver_unicode_string,
                    spatial_srid,
                )
            };
            rendered_row.push_str(&literal);
        }
        rendered_row.push(')');
        let rendered_row_bytes = export_sql_statement_bytes(output_database_type, &rendered_row);
        let candidate_bytes = statement_overhead_bytes
            + current_values_bytes
            + if current_row_count == 0 { 0 } else { separator_bytes }
            + rendered_row_bytes;

        if current_row_count > 0 && (current_row_count >= batch_size || candidate_bytes > target_statement_bytes) {
            flush_values(&mut statements, &mut current_values, &mut current_values_bytes, &mut current_row_count);
        }
        if current_row_count > 0 {
            // A separator is only ever written once a statement holds at least
            // two tuples, so it can always use the multi-row layout.
            current_values.push_str(",\n");
            current_values_bytes += separator_bytes;
        }
        current_values.push_str(&rendered_row);
        current_values_bytes += rendered_row_bytes;
        current_row_count += 1;
        if mysql_auto_increment_index.and_then(|index| row.get(index)).is_some_and(is_mysql_zero_auto_increment_value) {
            batch_has_zero_id.set(true);
        }
    }
    flush_values(&mut statements, &mut current_values, &mut current_values_bytes, &mut current_row_count);

    Ok(statements)
}

fn export_sql_statement_bytes(database_type: Option<DatabaseType>, text: &str) -> usize {
    if database_type == Some(DatabaseType::SqlServer) {
        text.encode_utf16().count() * 2
    } else {
        text.len()
    }
}

pub(crate) fn sql_export_excluded_primary_keys(
    database_type: Option<DatabaseType>,
    mode: DataGridPrimaryKeyMode,
    primary_keys: &[String],
    columns: &[String],
    column_extras: &[Option<String>],
) -> Vec<String> {
    match mode {
        DataGridPrimaryKeyMode::Include => Vec::new(),
        DataGridPrimaryKeyMode::ExcludeAll | DataGridPrimaryKeyMode::ExcludeGenerated => primary_keys
            .iter()
            .filter_map(|key| sql_export_column_index(database_type, key, columns))
            .filter(|index| {
                mode == DataGridPrimaryKeyMode::ExcludeAll
                    || column_extras.get(*index).and_then(|extra| extra.as_deref()).is_some_and(extra_is_auto_generated)
            })
            .map(|index| columns[index].clone())
            .collect(),
    }
}

pub(crate) fn sql_export_column_index(
    database_type: Option<DatabaseType>,
    name: &str,
    columns: &[String],
) -> Option<usize> {
    if let Some(index) = columns.iter().position(|column| column == name) {
        return Some(index);
    }
    if matches!(database_type, Some(DatabaseType::Postgres | DatabaseType::Redshift)) {
        return None;
    }
    let mut matches = columns.iter().enumerate().filter(|(_, column)| column.eq_ignore_ascii_case(name));
    let index = matches.next()?.0;
    matches.next().is_none().then_some(index)
}

pub(crate) fn is_internal_export_column(database_type: Option<DatabaseType>, column: &str) -> bool {
    // Synthetic ROWID is injected only to identify editable rows. It is not a
    // physical table column and must never propagate into exports.
    crate::sql_dialect::uses_synthetic_row_id(database_type)
        && column.eq_ignore_ascii_case(crate::sql_dialect::DBX_ROWID_COLUMN)
}

#[derive(Debug, Clone)]
pub(crate) struct SqlExportProjection {
    entries: Vec<(usize, usize)>,
}

impl SqlExportProjection {
    pub(crate) fn resolve(
        columns: &[String],
        selected_columns: Option<&[SqlExportColumnSelection]>,
    ) -> Result<Self, String> {
        let Some(selected_columns) = selected_columns else {
            return Ok(Self { entries: (0..columns.len()).map(|index| (index, index)).collect() });
        };
        if selected_columns.is_empty() {
            return Err("Select at least one column for SQL export.".to_string());
        }

        let mut entries = Vec::with_capacity(selected_columns.len());
        let mut used = HashSet::with_capacity(selected_columns.len());
        let mut indexes_by_name = HashMap::<&str, Vec<usize>>::new();
        for (index, name) in columns.iter().enumerate() {
            indexes_by_name.entry(name.as_str()).or_default().push(index);
        }
        for selected in selected_columns {
            let current_index = indexes_by_name
                .get(selected.name.as_str())
                .and_then(|indexes| indexes.get(selected.name_occurrence))
                .copied()
                .ok_or_else(|| format!("Selected SQL export column was not found: {}", selected.name))?;
            if !used.insert(current_index) {
                return Err(format!("SQL export column was selected more than once: {}", selected.name));
            }
            entries.push((current_index, selected.source_index));
        }
        Ok(Self { entries })
    }

    pub(crate) fn project<T: Clone + Default>(&self, values: &[T]) -> Vec<T> {
        self.entries.iter().map(|(current_index, _)| values.get(*current_index).cloned().unwrap_or_default()).collect()
    }

    pub(crate) fn project_request<T: Clone + Default>(&self, values: &[T]) -> Vec<T> {
        self.entries.iter().map(|(_, request_index)| values.get(*request_index).cloned().unwrap_or_default()).collect()
    }

    pub(crate) fn project_excluded_columns(&self, columns: &[String], exclude_columns: &[String]) -> Vec<String> {
        self.entries
            .iter()
            .filter_map(|(index, _)| columns.get(*index))
            .filter(|column| exclude_columns.contains(column))
            .cloned()
            .collect()
    }

    pub(crate) fn project_owned<T: Default>(&self, mut values: Vec<T>) -> Vec<T> {
        self.entries.iter().map(|(index, _)| values.get_mut(*index).map(std::mem::take).unwrap_or_default()).collect()
    }

    pub(crate) fn project_spatial_columns(&self, columns: &[SpatialColumn]) -> Vec<SpatialColumn> {
        let spatial_by_index: HashMap<_, _> = columns.iter().map(|column| (column.column_index, column)).collect();
        self.entries
            .iter()
            .enumerate()
            .filter_map(|(projected_index, (current_index, _))| {
                spatial_by_index
                    .get(current_index)
                    .map(|column| SpatialColumn { column_index: projected_index, srid: column.srid })
            })
            .collect()
    }

    pub(crate) fn project_insert_options(
        &self,
        mut options: BuildExportInsertStatementsOptions,
    ) -> BuildExportInsertStatementsOptions {
        options.columns = self.project_owned(options.columns);
        options.column_types = self.project_owned(options.column_types);
        options.column_extras = self.project_owned(options.column_extras);
        options.spatial_columns = self.project_spatial_columns(&options.spatial_columns);
        options.spatial_values = options.spatial_values.into_iter().map(|row| self.project_owned(row)).collect();
        options.rows = options.rows.into_iter().map(|row| self.project_owned(row)).collect();
        options
    }
}

#[cfg(test)]
mod sql_export_projection_tests {
    use super::*;
    use serde_json::json;

    fn selection(index: usize, name: &str, occurrence: usize) -> SqlExportColumnSelection {
        SqlExportColumnSelection { source_index: index, name: name.into(), name_occurrence: occurrence }
    }

    #[test]
    fn omitted_selection_keeps_every_column_but_empty_selection_is_rejected() {
        let columns = vec!["id".into(), "name".into()];
        let projection = SqlExportProjection::resolve(&columns, None).unwrap();
        assert_eq!(projection.project(&columns), columns);
        assert!(SqlExportProjection::resolve(&columns, Some(&[])).unwrap_err().contains("at least one"));
    }

    #[test]
    fn duplicate_names_follow_occurrence_after_reordering() {
        let columns = vec!["id".into(), "id".into(), "name".into()];
        let projection =
            SqlExportProjection::resolve(&columns, Some(&[selection(3, "id", 1), selection(2, "name", 0)])).unwrap();
        assert_eq!(projection.project(&[json!(1), json!(2), json!("Ada")]), vec![json!(2), json!("Ada")]);
        assert_eq!(projection.project_request(&[0, 1, 2, 3]), vec![3, 2]);
    }

    #[test]
    fn missing_and_repeated_column_identities_are_rejected() {
        let columns = vec!["id".into()];
        assert!(SqlExportProjection::resolve(&columns, Some(&[selection(0, "id", 1)]))
            .unwrap_err()
            .contains("not found"));
        assert!(SqlExportProjection::resolve(&columns, Some(&[selection(0, "name", 0)]))
            .unwrap_err()
            .contains("not found"));
        assert!(SqlExportProjection::resolve(&columns, Some(&[selection(0, "id", 0), selection(1, "id", 0)]))
            .unwrap_err()
            .contains("more than once"));
    }

    #[test]
    fn insert_projection_aligns_types_extras_spatial_data_and_values() {
        let columns = vec!["id".into(), "shape".into(), "blob".into(), "optional".into()];
        let projection = SqlExportProjection::resolve(
            &columns,
            Some(&[selection(2, "blob", 0), selection(1, "shape", 0), selection(3, "optional", 0)]),
        )
        .unwrap();
        let options = BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("items".into()),
            qualified_table_name: None,
            columns: columns.clone(),
            column_types: vec![Some("int".into()), Some("geometry".into()), Some("blob".into()), Some("text".into())],
            column_extras: vec![Some("auto_increment".into()), None, None, None],
            spatial_columns: vec![SpatialColumn { column_index: 1, srid: Some(4326) }],
            spatial_values: vec![vec![None, Some(4326), None, None]],
            rows: vec![vec![json!(1), json!("POINT(1 2)"), json!([0, 255]), Value::Null]],
            batch_size: Some(100),
            preserve_original_language: false,
        };
        let projected = projection.project_insert_options(options);
        assert_eq!(columns, vec!["id", "shape", "blob", "optional"]);
        assert_eq!(projected.columns, vec!["blob", "shape", "optional"]);
        assert_eq!(projected.column_types, vec![Some("blob".into()), Some("geometry".into()), Some("text".into())]);
        assert_eq!(projected.column_extras, vec![None, None, None]);
        assert_eq!(projected.spatial_columns[0].column_index, 1);
        assert_eq!(projected.spatial_values, vec![vec![None, Some(4326), None]]);
        assert_eq!(projected.rows, vec![vec![json!([0, 255]), json!("POINT(1 2)"), Value::Null]]);
    }

    #[test]
    fn wide_duplicate_selection_preserves_every_position() {
        let columns = vec!["value".to_string(); 10000];
        let selected: Vec<_> = (0..columns.len()).map(|index| selection(index, "value", index)).collect();
        let projection = SqlExportProjection::resolve(&columns, Some(&selected)).unwrap();
        let values: Vec<_> = (0..columns.len()).collect();
        assert_eq!(projection.project_owned(values.clone()), values);
    }
}

fn is_export_insert_column(
    database_type: Option<DatabaseType>,
    column: &str,
    column_type: Option<&str>,
    column_extra: Option<&str>,
) -> bool {
    !is_internal_export_column(database_type, column)
        && !is_sqlserver_non_insertable_export_column(database_type, column_type, column_extra)
        && (database_type != Some(DatabaseType::Postgres) || !is_postgres_generated_column_extra(column_extra))
        && (database_type != Some(DatabaseType::Mysql) || !is_mysql_generated_column_extra(column_extra))
        && (database_type != Some(DatabaseType::Kingbase) || !is_postgres_computed_column_extra(column_extra))
        && !(is_sqlite_family(database_type) && crate::transfer::is_sqlite_generated_column_extra(column_extra))
}

fn is_sqlite_family(database_type: Option<DatabaseType>) -> bool {
    matches!(
        database_type,
        Some(DatabaseType::Sqlite | DatabaseType::Rqlite | DatabaseType::Turso | DatabaseType::CloudflareD1)
    )
}

fn is_postgres_json_export_column(database_type: Option<DatabaseType>, column_type: Option<&str>) -> bool {
    database_type == Some(DatabaseType::Postgres)
        && column_type
            .map(|column_type| {
                let normalized = column_type.trim().trim_matches('"').to_ascii_lowercase();
                matches!(normalized.as_str(), "json" | "jsonb")
                    || normalized.ends_with(".json")
                    || normalized.ends_with(".jsonb")
            })
            .unwrap_or(false)
}

fn is_postgres_bytea_export_column(database_type: Option<DatabaseType>, column_type: Option<&str>) -> bool {
    database_type == Some(DatabaseType::Postgres)
        && column_type
            .map(|column_type| {
                let normalized = column_type.trim().trim_matches('"').to_ascii_lowercase();
                normalized == "bytea" || normalized.ends_with(".bytea")
            })
            .unwrap_or(false)
}

pub fn build_export_sql_insert(options: BuildExportSqlInsertOptions) -> Result<String, String> {
    build_export_insert_statements_excluding_with_dialect(
        options.insert,
        &options.exclude_columns,
        options.insert_dialect,
    )
    .map(|statements| statements.join("\n"))
}

pub fn build_database_sql_export(options: BuildDatabaseSqlExportOptions) -> Result<String, String> {
    let exported_at = options.exported_at.unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    let row_limit = options.row_limit_per_table.unwrap_or(DATABASE_EXPORT_ROW_LIMIT);
    let insert_batch_size = options.insert_batch_size.unwrap_or(DATABASE_EXPORT_INSERT_BATCH_SIZE);
    let mut lines = vec![
        "-- DBX database export".to_string(),
        format!("-- Database: {}", options.database_name),
        format!("-- Exported at: {exported_at}"),
        format!("-- Row limit per table: {row_limit}"),
        String::new(),
    ];

    for table in options.tables {
        if let Some(ddl) = table.ddl.as_ref().map(|ddl| ddl.trim()).filter(|ddl| !ddl.is_empty()) {
            let ddl = format_export_table_ddl(
                ddl,
                table.database_type,
                DdlNormalizeOptions { omit_auto_increment: options.omit_auto_increment },
            );
            lines.push(format!("-- Structure for {}", table.display_name));
            lines.push(ddl);
        }

        lines.push(format!("-- Data for {}", table.display_name));
        if table.truncated {
            lines.push(format!("-- Exported rows: {} (truncated at {row_limit})", table.rows.len()));
        } else {
            lines.push(format!("-- Exported rows: {}", table.rows.len()));
        }

        // #13509: with the `USE` preamble as the database authority, MySQL-family
        // dumps can drop the `db`. qualifier so the script replays against any
        // database the USE targets.
        let mysql_omit = options.omit_database_qualifier
            && table.database_type.as_ref().is_some_and(supports_database_qualifier_omission);
        // Both dialects must honor the flag: Source dialect prefers the passed
        // pre-qualified name over the schema, so it has to be cleared too
        // (#13601 review point 3).
        let inserts = build_export_insert_statements_excluding_with_dialect(
            BuildExportInsertStatementsOptions {
                database_type: table.database_type,
                identifier_quote: table.identifier_quote.clone(),
                schema: if mysql_omit { None } else { table.schema.clone() },
                table_name: table.table_name,
                qualified_table_name: if mysql_omit { None } else { table.qualified_table_name },
                columns: table.columns,
                column_types: table.column_types,
                column_extras: table.column_extras,
                spatial_columns: table.spatial_columns,
                spatial_values: table.spatial_values,
                rows: table.rows,
                batch_size: Some(insert_batch_size),
                preserve_original_language: options.preserve_original_language,
            },
            &[],
            options.insert_dialect,
        )?;
        if inserts.is_empty() {
            lines.push("-- No rows".to_string());
        } else {
            lines.extend(inserts);
        }
        lines.push(String::new());
    }

    Ok(lines.join("\n"))
}

/// Identifier quoting for the "Standard SQL" INSERT dialect.
///
/// "Standard SQL" output is meant to be ANSI-portable, so it keeps double-quoted
/// identifiers for every engine that already accepts them (SQL Server, PostgreSQL
/// family, Oracle, …). It only deviates to the source engine's native quoting for
/// the backtick family (MySQL, Hive family, Neo4j/Nebula, …) where a double quote
/// is a string literal and ANSI output cannot be replayed at all (#12158), and for
/// a PostgreSQL-family connection whose server reports a backtick identifier quote
/// (GaussDB MySQL-compatible mode): there the double quote is a string literal too,
/// so the connection's own quote character keeps the exported statements replayable.
/// This keeps the fix's blast radius on exactly the engines that were broken.
pub(super) fn export_data_identifier(
    database_type: Option<DatabaseType>,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if let (Some(db_type @ (DatabaseType::OpenGauss | DatabaseType::Postgres)), Some(_)) =
        (database_type, identifier_quote)
    {
        return quote_identifier_with_explicit_quote(name, &db_type, identifier_quote);
    }
    crate::sql_dialect::quote_table_data_identifier(database_type, name, identifier_quote)
}

pub(super) fn export_data_table(
    database_type: Option<DatabaseType>,
    schema: Option<&str>,
    table: &str,
    identifier_quote: Option<&str>,
) -> String {
    if let (Some(db_type @ (DatabaseType::OpenGauss | DatabaseType::Postgres)), Some(_)) =
        (database_type, identifier_quote)
    {
        return qualified_table_with_explicit_quote(
            table,
            schema.unwrap_or_default(),
            &db_type,
            None,
            identifier_quote,
        );
    }
    crate::sql_dialect::table_data_qualified_table_name(database_type, schema, table, identifier_quote)
}

fn standard_export_identifier(
    database_type: Option<DatabaseType>,
    name: &str,
    identifier_quote: Option<&str>,
) -> String {
    if crate::sql_dialect::uses_backtick_identifier_quoting(database_type)
        || (identifier_quote.is_some()
            && matches!(database_type, Some(DatabaseType::Gaussdb | DatabaseType::OpenGauss | DatabaseType::Postgres)))
    {
        export_data_identifier(database_type, name, identifier_quote)
    } else {
        crate::sql_dialect::quote_table_identifier(None, name)
    }
}

fn export_qualified_table_name(
    database_type: Option<DatabaseType>,
    schema: Option<&str>,
    table_name: Option<&str>,
    qualified_name: Option<&str>,
    identifier_quote: Option<&str>,
    insert_dialect: SqlInsertDialect,
) -> Result<String, String> {
    if insert_dialect == SqlInsertDialect::Standard {
        let table_name = table_name
            .filter(|name| !name.trim().is_empty())
            .ok_or_else(|| "tableName is required for Standard SQL INSERT output".to_string())?;
        if matches!(database_type, Some(DatabaseType::OpenGauss | DatabaseType::Postgres)) && identifier_quote.is_some()
        {
            return Ok(export_data_table(database_type, schema, table_name, identifier_quote));
        }
        let table = standard_export_identifier(database_type, table_name, identifier_quote);
        return Ok(schema
            .map(str::trim)
            .filter(|schema| !schema.is_empty())
            .map(|schema| format!("{}.{}", standard_export_identifier(database_type, schema, identifier_quote), table))
            .unwrap_or(table));
    }
    if database_type == Some(DatabaseType::SapHana) {
        if let Some(name) = qualified_name.filter(|name| !name.trim().is_empty()) {
            return Ok(crate::sql_dialect::unquote_optional_saphana_qualified_name(name));
        }
        let table_name = table_name
            .filter(|name| !name.trim().is_empty())
            .ok_or_else(|| "tableName is required when qualifiedTableName is not provided".to_string())?;
        return Ok(crate::sql_dialect::qualified_saphana_insert_table_name(schema, table_name));
    }
    if let Some(name) = qualified_name.filter(|name| !name.trim().is_empty()) {
        return Ok(name.to_string());
    }
    let table_name = table_name
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| "tableName is required when qualifiedTableName is not provided".to_string())?;
    if crate::sql_dialect::uses_connection_identifier_quote(database_type, identifier_quote) {
        return Ok(export_data_table(database_type, schema, table_name, identifier_quote));
    }
    Ok(qualified_table_name(database_type, schema, table_name))
}

fn normalize_export_table_ddl(
    ddl: &str,
    database_type: Option<DatabaseType>,
    opts: crate::mysql_ddl_normalize::DdlNormalizeOptions,
) -> String {
    if database_type != Some(DatabaseType::Mysql) {
        return ddl.to_string();
    }

    crate::mysql_ddl_normalize::normalize_mysql_export_ddl(ddl, opts)
}

fn format_export_table_ddl(ddl: &str, database_type: Option<DatabaseType>, opts: DdlNormalizeOptions) -> String {
    let ddl = normalize_export_table_ddl(ddl, database_type, opts);
    let ddl = if database_type == Some(DatabaseType::OpenGauss) {
        crate::schema::normalize_opengauss_table_ddl_comments(&ddl)
    } else {
        ddl
    };
    let ddl = ddl.trim().trim_end_matches(';').trim_end();
    format!("{ddl};")
}

pub(crate) fn is_dameng_auto_increment_ddl(ddl: &str) -> bool {
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut chars = ddl.chars().peekable();
    let mut current_word = String::new();

    while let Some(ch) = chars.next() {
        if in_single_quote {
            if ch == '\'' {
                if chars.peek() == Some(&'\'') {
                    chars.next();
                } else {
                    in_single_quote = false;
                }
            }
            continue;
        }
        if in_double_quote {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                } else {
                    in_double_quote = false;
                }
            }
            continue;
        }
        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            continue;
        }
        if in_block_comment {
            if ch == '*' && chars.peek() == Some(&'/') {
                chars.next();
                in_block_comment = false;
            }
            continue;
        }

        if ch == '-' && chars.peek() == Some(&'-') {
            chars.next();
            in_line_comment = true;
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            in_block_comment = true;
            continue;
        }
        if ch == '\'' {
            in_single_quote = true;
            continue;
        }
        if ch == '"' {
            in_double_quote = true;
            continue;
        }

        if ch.is_ascii_alphanumeric() || ch == '_' {
            current_word.push(ch);
        } else {
            if current_word.eq_ignore_ascii_case("auto_increment") || current_word.eq_ignore_ascii_case("autoincrement")
            {
                return true;
            }
            current_word.clear();
        }
    }
    current_word.eq_ignore_ascii_case("auto_increment") || current_word.eq_ignore_ascii_case("autoincrement")
}

fn export_table_ddl_dialect(
    db_type: DatabaseType,
    metadata_pool: Option<&PoolKind>,
    identifier_quote: Option<&str>,
    has_functions: bool,
) -> DatabaseType {
    // 金仓驱动把索引和触发器附在表后。仅在 PG 模式且本次导出函数时按 PG 规则拆分。
    if db_type != DatabaseType::Kingbase || !has_functions || identifier_quote == Some("`") {
        return db_type;
    }
    let Some(PoolKind::Agent(client)) = metadata_pool else { return db_type };
    match client.compatibility_mode().map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("pg" | "postgres" | "postgresql") => DatabaseType::Postgres,
        _ => db_type,
    }
}

/// PostgreSQL database export: split the statements that may depend on
/// schema-wide routines out of a relation's DDL, returning
/// `(table, indexes, triggers)`.
///
/// Routines are written after every table, so an index whose expression or
/// predicate calls a user-defined function (#12156), or a trigger that calls
/// its trigger function, can only replay once the routines exist.
fn split_postgres_export_table_ddl(ddl: &str, database_type: DatabaseType) -> (String, Vec<String>, Vec<String>) {
    if database_type != DatabaseType::Postgres {
        return (ddl.to_string(), Vec::new(), Vec::new());
    }

    let mut table_statements = Vec::new();
    let mut index_statements = Vec::new();
    let mut trigger_statements = Vec::new();
    for range in crate::db::ddl_scan::top_level_statement_ranges(ddl) {
        let statement = ddl[range].trim();
        if statement.is_empty() {
            continue;
        }
        let mut words = statement.split_ascii_whitespace().take(3).map(str::to_ascii_uppercase);
        let first = words.next();
        let second = words.next();
        let third = words.next();
        if first.as_deref() == Some("CREATE")
            && (second.as_deref() == Some("TRIGGER")
                || (second.as_deref() == Some("CONSTRAINT") && third.as_deref() == Some("TRIGGER")))
        {
            trigger_statements.push(statement.to_string());
        } else if (first.as_deref() == Some("CREATE")
            && (second.as_deref() == Some("INDEX")
                || (second.as_deref() == Some("UNIQUE") && third.as_deref() == Some("INDEX"))))
            || (first.as_deref() == Some("COMMENT")
                && second.as_deref() == Some("ON")
                && third.as_deref() == Some("INDEX"))
        {
            index_statements.push(statement.to_string());
        } else {
            table_statements.push(statement.to_string());
        }
    }
    (table_statements.join("\n"), index_statements, trigger_statements)
}

fn defers_export_inline_foreign_keys(db_type: DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Postgres | DatabaseType::Dameng)
}

/// PostgreSQL & Dameng database export: split inline `FOREIGN KEY` constraints
/// out of a relation's `CREATE TABLE` and return them as deferred
/// `ALTER TABLE ... ADD CONSTRAINT ...` statements.
///
/// Inline foreign keys tie the script's replay to table creation and row
/// insertion order. The exporter sorts tables by dependency, but a foreign key
/// cycle (or self-referencing rows emitted out of hierarchy order) can never
/// satisfy that order, so a backup that inlines its foreign keys cannot be
/// restored (`ERROR: relation ... does not exist` — issue #10575, Dameng
/// `被引用表[...]不存在` — issue #17256). Emitting the constraints after every
/// table and row exists removes the ordering requirement entirely.
fn extract_deferred_foreign_keys(ddl: &str, schema: &str, table: &str, db_type: DatabaseType) -> (String, Vec<String>) {
    let fallback_qualified = crate::transfer::qualified_table(table, schema, &db_type, None);
    let mut statements = Vec::new();
    let mut deferred = Vec::new();
    for range in crate::db::ddl_scan::top_level_statement_ranges(ddl) {
        let statement = ddl[range].trim();
        if statement.is_empty() {
            continue;
        }
        let (stripped, removed) =
            crate::transfer::strip_inline_foreign_key_constraint_lines_collecting(statement, &db_type);
        if !removed.is_empty() {
            // Qualify the ALTER from the statement's own relation name: whole-
            // database exports leave `schema` empty and rely on each statement
            // to carry its schema, so a mismatch here would fail the replay.
            let qualified = crate::db::ddl_scan::parse_create_table_relation(statement)
                .map(|(statement_schema, statement_table)| {
                    crate::transfer::qualified_table(&statement_table, &statement_schema, &db_type, None)
                })
                .unwrap_or_else(|| fallback_qualified.clone());
            for clause in removed {
                deferred.push(format!("ALTER TABLE {qualified} ADD {clause};"));
            }
        }
        statements.push(stripped);
    }
    (statements.join("\n"), deferred)
}

#[cfg(test)]
fn extract_postgres_deferred_foreign_keys(ddl: &str, schema: &str, table: &str) -> (String, Vec<String>) {
    extract_deferred_foreign_keys(ddl, schema, table, DatabaseType::Postgres)
}

fn postgres_sequence_qualified_name(schema: &str, sequence_name: &str) -> String {
    let db_type = DatabaseType::Postgres;
    if schema.trim().is_empty() {
        quote_identifier(sequence_name, &db_type)
    } else {
        format!("{}.{}", quote_identifier(schema, &db_type), quote_identifier(sequence_name, &db_type))
    }
}

fn postgres_sequence_options(sequence: &PostgresExportSequence) -> String {
    let cycle = if sequence.cycle { "CYCLE" } else { "NO CYCLE" };
    format!(
        "  AS {data_type}\n  START WITH {start_value}\n  INCREMENT BY {increment}\n  MINVALUE {min_value}\n  MAXVALUE {max_value}\n  CACHE {cache_value}\n  {cycle}",
        data_type = sequence.data_type,
        start_value = sequence.start_value,
        increment = sequence.increment,
        min_value = sequence.min_value,
        max_value = sequence.max_value,
        cache_value = sequence.cache_value,
    )
}

fn generate_postgres_sequence_create_ddl(sequence: &PostgresExportSequence, schema: &str) -> String {
    format!(
        "CREATE SEQUENCE IF NOT EXISTS {}\n{}",
        postgres_sequence_qualified_name(schema, &sequence.name),
        postgres_sequence_options(sequence),
    )
}

fn generate_postgres_sequence_post_table_ddl(sequence: &PostgresExportSequence, schema: &str) -> Option<String> {
    let owner_table = sequence.owner_table.as_deref()?;
    let owner_column = sequence.owner_column.as_deref()?;
    let owner_table = crate::transfer::qualified_table(owner_table, schema, &DatabaseType::Postgres, None);
    if sequence.created_by_table {
        // CREATE TABLE owns the sequence. Configure that actual binding without
        // relying on its name, and quote the whole DO body (identifiers may contain dollar tags).
        let body = format!(
            "BEGIN EXECUTE 'ALTER SEQUENCE ' || pg_get_serial_sequence({}, {}) || {}; END;",
            quote_postgres_string_literal(&owner_table),
            quote_postgres_string_literal(owner_column),
            quote_postgres_string_literal(&format!(
                "\n{} RESTART WITH {}",
                postgres_sequence_options(sequence),
                sequence.start_value
            )),
        );
        return Some(format!("DO {}", quote_postgres_string_literal(&body)));
    }
    Some(format!(
        "ALTER SEQUENCE {} OWNED BY {}.{}",
        postgres_sequence_qualified_name(schema, &sequence.name),
        owner_table,
        quote_identifier(owner_column, &DatabaseType::Postgres)
    ))
}

fn generate_postgres_sequence_setval_sql(sequence: &PostgresExportSequence, schema: &str) -> Option<String> {
    let last_value = sequence.last_value.as_deref().map(str::trim).filter(|value| !value.is_empty());
    let mut sequence_literal = quote_postgres_string_literal(&postgres_sequence_qualified_name(schema, &sequence.name));
    match (sequence.owner_table.as_deref(), sequence.owner_column.as_deref()) {
        (Some(owner_table), Some(owner_column)) => {
            let owner_table = crate::transfer::qualified_table(owner_table, schema, &DatabaseType::Postgres, None);
            if sequence.created_by_table {
                sequence_literal = format!(
                    "pg_get_serial_sequence({}, {})",
                    quote_postgres_string_literal(&owner_table),
                    quote_postgres_string_literal(owner_column),
                );
            }
            if let Some(value) = last_value.filter(|_| sequence.cycle) {
                // A cycled counter may be below/above the table's extrema after wrapping.
                return Some(format!("SELECT setval({sequence_literal}, {value}, true)"));
            }
            let owner_column = quote_identifier(owner_column, &DatabaseType::Postgres);
            let descending = sequence.increment.trim().starts_with('-');
            let (aggregate, extreme, comparison) =
                if descending { ("MIN", "LEAST", "<=") } else { ("MAX", "GREATEST", ">=") };
            let fallback = last_value.unwrap_or(&sequence.start_value);
            let called = if last_value.is_some() {
                "true".to_string()
            } else {
                format!("COALESCE({aggregate}({owner_column}) {comparison} {fallback}, false)")
            };
            Some(format!(
                "SELECT setval({sequence_literal}, {extreme}(COALESCE({aggregate}({owner_column}), {fallback}), {fallback}), {called}) FROM {owner_table}"
            ))
        }
        _ => last_value.map(|value| format!("SELECT setval({sequence_literal}, {value}, true)")),
    }
}

fn generate_postgres_data_only_sequence_setval_sql(
    sequence: &PostgresExportSequence,
    schema: &str,
    identifier_quote: Option<&str>,
) -> Option<String> {
    if sequence.cycle {
        return None;
    }
    let owner_table_name = sequence.owner_table.as_deref()?;
    let owner_column = sequence.owner_column.as_deref()?;
    let canonical_owner_table =
        crate::transfer::qualified_table(owner_table_name, schema, &DatabaseType::Postgres, None);
    let owner_table = crate::transfer::qualified_table_with_explicit_quote(
        owner_table_name,
        schema,
        &DatabaseType::Postgres,
        None,
        identifier_quote,
    );
    let column =
        crate::transfer::quote_identifier_with_explicit_quote(owner_column, &DatabaseType::Postgres, identifier_quote);
    let (aggregate, extreme, comparison) =
        if sequence.increment.trim().starts_with('-') { ("MIN", "LEAST", "<") } else { ("MAX", "GREATEST", ">") };
    let restored_value = match sequence.last_value.as_deref().and_then(|value| value.trim().parse::<i64>().ok()) {
        Some(last_value) => format!("{extreme}({aggregate}(restored_row.{column}), {last_value})"),
        None => format!("{aggregate}(restored_row.{column})"),
    };
    let table_literal = quote_postgres_string_literal(&canonical_owner_table);
    let column_literal = quote_postgres_string_literal(owner_column);

    // Restore into the sequence actually bound to the destination column. Data-only
    // restores may run with insert-only permissions or against an independently created table.
    let body = format!(
        "DECLARE
    target regclass := pg_catalog.pg_get_serial_sequence({table_literal}, {column_literal});
    current_value bigint;
    current_called boolean;
    restored_value bigint;
    parameters record;
BEGIN
    IF target IS NULL
       OR NOT pg_catalog.has_column_privilege({table_literal}, {column_literal}, 'SELECT')
       OR NOT pg_catalog.has_sequence_privilege(target, 'SELECT')
       OR NOT pg_catalog.has_sequence_privilege(target, 'UPDATE') THEN
        RETURN;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = {table_literal}::regclass AND attname = {column_literal}
          AND atttypid IN ('smallint'::regtype, 'integer'::regtype, 'bigint'::regtype)
    ) THEN
        RETURN;
    END IF;
    SELECT * INTO parameters FROM pg_catalog.pg_sequence_parameters(target);
    IF parameters.cycle_option OR NOT (parameters.increment {comparison} 0) THEN
        RETURN;
    END IF;
    EXECUTE pg_catalog.format('SELECT last_value, is_called FROM %s', target) INTO current_value, current_called;
    SELECT {restored_value} INTO restored_value FROM {owner_table} AS restored_row;
    IF restored_value BETWEEN parameters.minimum_value AND parameters.maximum_value
       AND (restored_value {comparison} current_value OR (restored_value = current_value AND NOT current_called)) THEN
        PERFORM pg_catalog.setval(target, restored_value, true);
    END IF;
END;"
    );
    Some(format!("DO {}", quote_postgres_string_literal(&body)))
}

fn generate_postgres_extension_ddl(extension: &PostgresExportExtension) -> String {
    // Match pg_dump: omit VERSION so the target installation selects its
    // default compatible version, while preserving the source schema.
    format!(
        "CREATE EXTENSION IF NOT EXISTS {} WITH SCHEMA {};",
        quote_identifier(&extension.name, &DatabaseType::Postgres),
        quote_identifier(&extension.schema, &DatabaseType::Postgres)
    )
}

fn generate_postgres_enum_ddl(enum_type: &PostgresExportEnum) -> String {
    let labels =
        enum_type.labels.iter().map(|label| quote_postgres_string_literal(label)).collect::<Vec<_>>().join(", ");
    format!(
        "CREATE TYPE {}.{} AS ENUM ({});",
        quote_identifier(&enum_type.schema, &DatabaseType::Postgres),
        quote_identifier(&enum_type.name, &DatabaseType::Postgres),
        labels
    )
}

async fn list_postgres_extension_members(
    state: &crate::connection::AppState,
    pool_key: &str,
    schema: &str,
) -> Result<PostgresExtensionMembers, String> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(PostgresExtensionMembers::default()),
        }
    };
    let mut members = PostgresExtensionMembers::default();
    for (kind, name, signature) in crate::db::postgres::list_extension_member_objects(&pool, schema).await? {
        if kind == "RELATION" {
            members.relation_names.insert(name);
        } else if kind == "FUNCTION" {
            members.function_keys.insert((name, signature));
        }
    }
    Ok(members)
}

// A Citus restore target already has the extension and its enum types.
// Check ownership rather than skipping a schema or matching names of user types.
const POSTGRES_EXPORT_ENUMS_SQL: &str = "SELECT t.typname, \
      COALESCE(array_to_json(array_agg(e.enumlabel ORDER BY e.enumsortorder))::text, '[]') \
     FROM pg_catalog.pg_type t \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
     LEFT JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid \
     WHERE n.nspname = $1 AND t.typtype = 'e' \
       AND NOT EXISTS ( \
         SELECT 1 FROM pg_catalog.pg_depend d \
         JOIN pg_catalog.pg_extension x ON x.oid = d.refobjid \
         WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid \
           AND d.refclassid = 'pg_catalog.pg_extension'::regclass AND d.deptype = 'e' \
           AND x.extname = 'citus' \
       ) \
     GROUP BY t.typname \
     ORDER BY t.typname";

async fn list_postgres_export_enums(
    state: &crate::connection::AppState,
    pool_key: &str,
    schema: &str,
) -> Result<Vec<PostgresExportEnum>, String> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(Vec::new()),
        }
    };
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let client = crate::db::postgres::PostgresTextClient::new(&client);
    let rows = client
        .query(POSTGRES_EXPORT_ENUMS_SQL, &[&schema])
        .await
        .map_err(crate::db::postgres::pg_error_to_string_plain)?;
    rows.into_iter()
        .map(|row| {
            let name: String = row.get(0);
            let labels_json: String = row.get(1);
            let labels = serde_json::from_str::<Vec<String>>(&labels_json)
                .map_err(|e| format!("invalid PostgreSQL enum labels for {name}: {e}"))?;
            Ok(PostgresExportEnum { name, schema: schema.to_string(), labels })
        })
        .collect()
}

/// Domains and composite types of some schemas. Extensions create their own, and the row types of
/// tables come with the table. The empty `search_path` makes the server qualify every name.
const POSTGRES_EXPORT_TYPES_SQL: &str =
    "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) \
     SELECT 't' || t.oid::text, n.nspname, t.typname, \
      CASE WHEN t.typtype = 'd' THEN \
        pg_catalog.format('CREATE DOMAIN %I.%I AS ', n.nspname, t.typname) \
        || pg_catalog.format_type(t.typbasetype, t.typtypmod) \
        || COALESCE((SELECT pg_catalog.format(' COLLATE %I.%I', cn.nspname, c.collname) \
             FROM pg_catalog.pg_type b \
             JOIN pg_catalog.pg_collation c ON c.oid = t.typcollation \
             JOIN pg_catalog.pg_namespace cn ON cn.oid = c.collnamespace \
             WHERE b.oid = t.typbasetype AND b.typcollation <> t.typcollation), '') \
        || CASE WHEN t.typdefaultbin IS NULL THEN '' ELSE ' DEFAULT ' || pg_catalog.pg_get_expr(t.typdefaultbin, 0) END \
        || COALESCE((SELECT pg_catalog.string_agg(pg_catalog.format(' CONSTRAINT %I %s', k.conname, \
               pg_catalog.pg_get_constraintdef(k.oid)), '' ORDER BY k.conname) \
             FROM pg_catalog.pg_constraint k \
             WHERE k.contypid = t.oid AND k.contype = 'c' AND k.convalidated), '') \
        || CASE WHEN t.typnotnull THEN ' NOT NULL' ELSE '' END \
      ELSE \
        pg_catalog.format('CREATE TYPE %I.%I AS (', n.nspname, t.typname) \
        || COALESCE((SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.attname) || ' ' \
               || pg_catalog.format_type(a.atttypid, a.atttypmod) \
               || COALESCE((SELECT pg_catalog.format(' COLLATE %I.%I', cn.nspname, c.collname) \
                    FROM pg_catalog.pg_type b \
                    JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation \
                    JOIN pg_catalog.pg_namespace cn ON cn.oid = c.collnamespace \
                    WHERE b.oid = a.atttypid AND b.typcollation <> a.attcollation), ''), ', ' ORDER BY a.attnum) \
             FROM pg_catalog.pg_attribute a \
             WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped), '') \
        || ')' \
      END, \
      COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_array('c' || k.oid::text, \
           pg_catalog.format('ALTER DOMAIN %I.%I ADD CONSTRAINT %I %s', \
             n.nspname, t.typname, k.conname, pg_catalog.pg_get_constraintdef(k.oid))) ORDER BY k.conname)::text \
         FROM pg_catalog.pg_constraint k \
         WHERE k.contypid = t.oid AND k.contype = 'c' AND NOT k.convalidated), '[]') \
     FROM pg_catalog.pg_type t \
     JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace \
     LEFT JOIN pg_catalog.pg_class r ON r.oid = t.typrelid \
     CROSS JOIN dbx_search_path path_guard \
     WHERE n.nspname = ANY($1) AND path_guard.applied IS NOT NULL \
      AND (t.typtype = 'd' OR (t.typtype = 'c' AND r.relkind = 'c')) \
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e') \
     ORDER BY n.nspname, t.typname";

/// What types and functions need, by the keys of `PostgresExportType`. A constraint counts as its
/// domain, or for itself (`c`) if it is `NOT VALID`, and an array as its element type. Objects below
/// 16384 come with the server.
const POSTGRES_EXPORT_TYPE_DEPENDENCIES_SQL: &str = "SELECT \
      CASE WHEN d.classid = 'pg_catalog.pg_proc'::regclass THEN 'f' || d.objid::text \
           WHEN k.oid IS NOT NULL THEN CASE WHEN k.convalidated THEN 't' || k.contypid::text ELSE 'c' || k.oid::text END \
           WHEN c.oid IS NOT NULL THEN 't' || c.reltype::text \
           ELSE 't' || d.objid::text END, \
      CASE WHEN d.refclassid = 'pg_catalog.pg_proc'::regclass THEN 'f' || d.refobjid::text \
           WHEN s.oid IS NOT NULL THEN 's' || s.oid::text \
           WHEN u.typtype = 'b' AND u.typcategory = 'A' AND u.typelem <> 0 THEN 't' || u.typelem::text \
           ELSE 't' || u.oid::text END \
     FROM pg_catalog.pg_depend d \
     LEFT JOIN pg_catalog.pg_constraint k ON d.classid = 'pg_catalog.pg_constraint'::regclass \
       AND k.oid = d.objid AND k.contypid <> 0 \
     LEFT JOIN pg_catalog.pg_class c ON d.classid = 'pg_catalog.pg_class'::regclass \
       AND c.oid = d.objid AND c.relkind = 'c' \
     LEFT JOIN pg_catalog.pg_type u ON d.refclassid = 'pg_catalog.pg_type'::regclass AND u.oid = d.refobjid \
     LEFT JOIN pg_catalog.pg_class s ON d.refclassid = 'pg_catalog.pg_class'::regclass \
       AND s.oid = d.refobjid AND s.relkind = 'S' \
     WHERE d.deptype = 'n' AND d.refobjid >= 16384 \
      AND (d.classid IN ('pg_catalog.pg_type'::regclass, 'pg_catalog.pg_proc'::regclass) \
        OR k.oid IS NOT NULL OR c.oid IS NOT NULL) \
      AND (d.refclassid = 'pg_catalog.pg_proc'::regclass OR u.oid IS NOT NULL OR s.oid IS NOT NULL)";

const POSTGRES_EXPORT_TYPE_FUNCTIONS_SQL: &str =
    "WITH dbx_search_path AS (SELECT pg_catalog.set_config('search_path', '', true) AS applied) \
     SELECT 'f' || p.oid::text, n.nspname, p.proname, pg_catalog.pg_get_functiondef(p.oid) \
     FROM pg_catalog.pg_proc p \
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace \
     CROSS JOIN dbx_search_path path_guard \
     WHERE 'f' || p.oid::text = ANY($1) AND n.nspname = ANY($2) AND path_guard.applied IS NOT NULL \
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_aggregate a WHERE a.aggfnoid = p.oid) \
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d \
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') \
     ORDER BY n.nspname, p.proname, p.oid";

const POSTGRES_FUNCTIONDEF_IS_TEXT_SQL: &str = "SELECT p.prorettype = 'pg_catalog.text'::regtype \
     FROM pg_catalog.pg_proc p WHERE p.oid = 'pg_catalog.pg_get_functiondef(oid)'::regprocedure";

const POSTGRES_EXPORT_TYPE_SEQUENCES_SQL: &str = "SELECT 's' || c.oid::text, n.nspname, c.relname \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE 's' || c.oid::text = ANY($1) AND n.nspname = ANY($2) \
     ORDER BY n.nspname, c.relname";

/// The statements for all domains and composite types of `schemas` in an order that PostgreSQL
/// accepts, and the constraints that have to wait for the data.
async fn list_postgres_export_types(
    state: &crate::connection::AppState,
    pool_key: &str,
    schemas: &[String],
    request: &DatabaseExportRequest,
    identifier_quote: Option<&str>,
) -> Result<(Vec<PostgresExportType>, Vec<String>), String> {
    let type_ddl =
        |ddl: &str| generate_postgres_type_ddl(&crate::transfer::opengauss::quote_postgres_ddl(ddl, identifier_quote));
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(Default::default()),
        }
    };
    let pooled = pool.get().await.map_err(|e| e.to_string())?;
    let client = crate::db::postgres::PostgresTextClient::new(&pooled);
    let pg_error = crate::db::postgres::pg_error_to_string_plain;

    let mut types = Vec::new();
    let mut not_valid = Vec::new();
    let mut roots = Vec::new();
    for row in client.query(POSTGRES_EXPORT_TYPES_SQL, &[&schemas]).await.map_err(pg_error)? {
        let (key, schema, name, ddl): (String, String, String, String) =
            (row.get(0), row.get(1), row.get(2), row.get(3));
        let constraints: String = row.get(4);
        let constraints = serde_json::from_str::<Vec<(String, String)>>(&constraints)
            .map_err(|e| format!("invalid PostgreSQL domain constraints for {name}: {e}"))?;
        for (constraint, ddl) in constraints {
            roots.push(constraint);
            not_valid.push(type_ddl(&ddl));
        }
        roots.push(key.clone());
        types.push(PostgresExportType { key, schema, name, ddl: type_ddl(&ddl) });
    }
    if types.is_empty() {
        return Ok((types, not_valid));
    }

    let rows = client.query(POSTGRES_EXPORT_TYPE_DEPENDENCIES_SQL, &[]).await.map_err(pg_error)?;
    let dependencies = rows.iter().map(|row| (row.get(0), row.get(1))).collect::<Vec<(String, String)>>();
    let needed = postgres_type_requirements(roots, &dependencies);
    let (functions, sequences): (Vec<_>, Vec<_>) =
        needed.into_iter().filter(|key| !key.starts_with(['t', 'c'])).partition(|key| key.starts_with('f'));
    if !functions.is_empty() {
        let row = client.query_one(POSTGRES_FUNCTIONDEF_IS_TEXT_SQL, &[]).await.map_err(pg_error)?;
        // openGauss and GaussDB return a record with the text in it.
        let sql =
            if row.get(0) {
                Cow::Borrowed(POSTGRES_EXPORT_TYPE_FUNCTIONS_SQL)
            } else {
                Cow::Owned(POSTGRES_EXPORT_TYPE_FUNCTIONS_SQL.replace(
                    "pg_catalog.pg_get_functiondef(p.oid)",
                    "(pg_catalog.pg_get_functiondef(p.oid)).definition",
                ))
            };
        let rows = client.query(&*sql, &[&functions, &schemas]).await.map_err(pg_error)?;
        for row in rows {
            let definition: String = row.try_get(3).map_err(|e| e.to_string())?;
            // The target keeps a function that it has already. The body may name a table that comes later.
            let definition = definition.trim_end().replacen("CREATE OR REPLACE ", "CREATE ", 1);
            let ddl = format!("PERFORM pg_catalog.set_config('check_function_bodies', 'off', true);\n{definition}");
            types.push(PostgresExportType {
                key: row.get(0),
                schema: row.get(1),
                name: row.get(2),
                ddl: generate_postgres_type_ddl(&ddl),
            });
        }
    }
    if !sequences.is_empty() {
        let rows = client.query(POSTGRES_EXPORT_TYPE_SEQUENCES_SQL, &[&sequences, &schemas]).await.map_err(pg_error)?;
        // The pool may have no second connection for the query below.
        drop(pooled);
        let mut definitions: HashMap<String, Vec<PostgresExportSequence>> = HashMap::new();
        for row in rows {
            let (key, schema, name): (String, String, String) = (row.get(0), row.get(1), row.get(2));
            if !definitions.contains_key(&schema) {
                let fail_on_error = request.fail_on_error;
                let listed = list_postgres_export_sequences(
                    state,
                    pool_key,
                    &schema,
                    &[],
                    None,
                    &[],
                    true,
                    true,
                    true,
                    fail_on_error,
                )
                .await?;
                definitions.insert(schema.clone(), listed);
            }
            // The sequence of a serial or identity column comes with its table.
            let sequence = definitions[&schema].iter().find(|item| item.name == name && !item.created_by_table);
            if let Some(sequence) = sequence {
                let mut ddl =
                    generate_postgres_sequence_create_ddl(sequence, &schema).replacen(" IF NOT EXISTS", "", 1);
                // The value of an owned sequence depends on its table, so it follows the data.
                let value = generate_postgres_sequence_setval_sql(sequence, &schema)
                    .filter(|_| request.include_data && sequence.owner_table.is_none());
                if let Some(value) = value {
                    ddl.push_str(&format!(";\n{}", value.trim_end_matches(';').replacen("SELECT ", "PERFORM ", 1)));
                }
                types.push(PostgresExportType { key, schema, name, ddl: type_ddl(&ddl) });
            }
        }
    }
    Ok((sort_postgres_export_types(types, &dependencies), not_valid))
}

/// Everything that `roots` need, directly or through something else.
fn postgres_type_requirements(roots: Vec<String>, dependencies: &[(String, String)]) -> Vec<String> {
    let mut uses: HashMap<&str, Vec<&String>> = HashMap::new();
    for (dependent, dependency) in dependencies {
        uses.entry(dependent).or_default().push(dependency);
    }
    let mut seen = roots.iter().cloned().collect::<HashSet<_>>();
    let mut needed = roots;
    let mut index = 0;
    while index < needed.len() {
        for dependency in uses.get(needed[index].as_str()).into_iter().flatten() {
            if seen.insert(dependency.to_string()) {
                needed.push(dependency.to_string());
            }
        }
        index += 1;
    }
    needed
}

/// Puts everything after what it uses. `ALTER TYPE ... ADD ATTRIBUTE` can make an older type use a
/// newer one, so neither names nor oids give that order.
fn sort_postgres_export_types(
    types: Vec<PostgresExportType>,
    dependencies: &[(String, String)],
) -> Vec<PostgresExportType> {
    let mut pending = types;
    let mut sorted = Vec::with_capacity(pending.len());
    while !pending.is_empty() {
        let waiting = pending.iter().map(|item| item.key.as_str()).collect::<HashSet<_>>();
        let blocked = dependencies
            .iter()
            .filter(|(dependent, dependency)| dependent != dependency && waiting.contains(dependency.as_str()))
            .map(|(dependent, _)| dependent.as_str())
            .collect::<HashSet<_>>();
        let (ready, rest): (Vec<_>, Vec<_>) =
            pending.iter().cloned().partition(|item| !blocked.contains(item.key.as_str()));
        if ready.is_empty() {
            // Only a domain whose default is a function that returns this domain gets here.
            sorted.extend(rest);
            break;
        }
        sorted.extend(ready);
        pending = rest;
    }
    sorted
}

/// Creates a type, or something that types need, unless the target database has it already.
///
/// A type can also need something the script creates later, such as the row type of a table.
/// That is a warning, so it only stops the restore where a table really needs the type.
fn generate_postgres_type_ddl(ddl: &str) -> String {
    let mut tag = "$dbx$".to_string();
    while ddl.contains(&tag) {
        tag.insert(tag.len() - 1, '_');
    }
    format!(
        "DO {tag} BEGIN\n\
         {ddl};\n\
         EXCEPTION WHEN duplicate_object OR duplicate_table OR duplicate_function THEN NULL;\n\
         WHEN undefined_object OR undefined_table OR undefined_function OR undefined_column OR invalid_schema_name THEN\n\
         RAISE WARNING 'type not created: %', SQLERRM;\n\
         END {tag};"
    )
}

fn is_postgres_extension_member_routine(object: &crate::types::ObjectInfo, members: &PostgresExtensionMembers) -> bool {
    members.function_keys.contains(&(object.name.clone(), object.signature.clone().unwrap_or_default()))
}

const POSTGRES_EXPORT_SEQUENCES_SQL: &str = "SELECT c.relname, \
      COALESCE(pg_catalog.format_type(s.seqtypid, NULL), 'bigint'), \
      COALESCE(s.seqstart::text, '1'), \
      COALESCE(s.seqmin::text, '1'), \
      COALESCE(s.seqmax::text, '9223372036854775807'), \
      COALESCE(s.seqincrement::text, '1'), \
      COALESCE(s.seqcycle, false), \
      COALESCE(s.seqcache::text, '1'), \
      CASE WHEN tn.oid IS NOT NULL THEN t.relname END, \
      CASE WHEN tn.oid IS NOT NULL THEN a.attname END, \
      COALESCE(tn.oid IS NOT NULL AND d.deptype = 'i', false) OR \
      COALESCE(tn.oid IS NOT NULL AND a.atttypid IN (20, 21, 23) AND \
        pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) = pg_catalog.format('nextval(%L::regclass)', c.oid::regclass::text), false) \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid \
     LEFT JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::regclass \
       AND d.objid = c.oid \
       AND d.refclassid = 'pg_catalog.pg_class'::regclass \
       AND d.deptype IN ('a', 'i') \
     LEFT JOIN pg_catalog.pg_class t ON t.oid = d.refobjid \
     LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace AND tn.nspname = n.nspname \
     LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     WHERE c.relkind = 'S' AND n.nspname = $1 \
     ORDER BY c.relname";

/// PostgreSQL 9.x sibling of [`POSTGRES_EXPORT_SEQUENCES_SQL`]: the `pg_sequence`
/// catalog only exists from PostgreSQL 10 on, so that query aborts the whole
/// structure export with `db error` on older servers (#10079). Sequence
/// parameters are filled in per sequence by
/// [`postgres_export_sequence_parameters_legacy`] instead.
const POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL: &str = "SELECT c.relname, \
      'bigint', \
      '1', \
      '1', \
      '9223372036854775807', \
      '1', \
      false, \
      '1', \
      CASE WHEN tn.oid IS NOT NULL THEN t.relname END, \
      CASE WHEN tn.oid IS NOT NULL THEN a.attname END, \
      COALESCE(tn.oid IS NOT NULL AND a.atttypid IN (20, 21, 23) AND \
        pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) = pg_catalog.format('nextval(%L::regclass)', c.oid::regclass::text), false) \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::regclass \
       AND d.objid = c.oid \
       AND d.refclassid = 'pg_catalog.pg_class'::regclass \
       AND d.deptype IN ('a', 'i') \
     LEFT JOIN pg_catalog.pg_class t ON t.oid = d.refobjid \
     LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace AND tn.nspname = n.nspname \
     LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid \
     LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum \
     WHERE c.relkind = 'S' AND n.nspname = $1 \
     ORDER BY c.relname";

const POSTGRES_EXPORT_SEQUENCE_LAST_VALUES_SQL: &str = "SELECT c.relname, \
      CASE WHEN pg_catalog.has_sequence_privilege(c.oid, 'SELECT,USAGE') \
        THEN pg_catalog.pg_sequence_last_value(c.oid)::text \
      END \
     FROM pg_catalog.pg_class c \
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
     WHERE c.relkind = 'S' AND n.nspname = $1";

#[derive(Debug)]
struct PostgresExportSequenceParameters {
    start_value: String,
    min_value: String,
    max_value: String,
    increment: String,
    cycle: bool,
    cache_value: String,
    last_value: Option<String>,
}

/// Pre-10 servers store sequence parameters in the sequence relation itself
/// (`SELECT ... FROM <sequence>`), which is also the only way to read a
/// sequence's current value there. `last_value` is reported only once the
/// sequence has been called, matching `pg_sequence_last_value()`'s NULL on an
/// untouched sequence.
async fn postgres_export_sequence_parameters_legacy(
    client: &deadpool_postgres::Client,
    schema: &str,
    sequence: &str,
) -> Result<Option<PostgresExportSequenceParameters>, crate::db::postgres::PostgresQueryError> {
    let client = crate::db::postgres::PostgresTextClient::new(client);
    let qualified = format!(
        "{}.{}",
        quote_identifier(schema, &DatabaseType::Postgres),
        quote_identifier(sequence, &DatabaseType::Postgres)
    );
    let sql = format!(
        "SELECT start_value::text, min_value::text, max_value::text, increment_by::text, is_cycled, \
         cache_value::text, CASE WHEN is_called THEN last_value::text END FROM {qualified}"
    );
    let rows = client.query(sql.as_str(), &[]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(PostgresExportSequenceParameters {
        start_value: row.get(0),
        min_value: row.get(1),
        max_value: row.get(2),
        increment: row.get(3),
        cycle: row.get(4),
        cache_value: row.get(5),
        last_value: row.get(6),
    }))
}

/// Reads a sequence's current value directly from the sequence relation.
/// Works on both PostgreSQL 10+ (where sequence relations expose
/// `(last_value, log_cnt, is_called)`) and distributed forks such as
/// Postgres-XL where `pg_sequence_last_value()` may fail on coordinators.
async fn postgres_export_sequence_last_value_direct(
    client: &crate::db::postgres::PostgresTextClient<'_>,
    schema: &str,
    sequence: &str,
) -> Result<Option<String>, crate::db::postgres::PostgresQueryError> {
    let qualified = format!(
        "{}.{}",
        quote_identifier(schema, &DatabaseType::Postgres),
        quote_identifier(sequence, &DatabaseType::Postgres)
    );
    let sql = format!("SELECT CASE WHEN is_called THEN last_value::text END FROM {qualified}");
    let rows = client.query(sql.as_str(), &[]).await?;
    Ok(rows.first().and_then(|row| row.get::<_, Option<String>>(0)))
}

/// Table-owned sequences follow their table structure. Standalone sequences are exported
/// with the whole schema's objects (even without table structure), or, for an object
/// browser selection (`selected_sequences`), only when picked; a table-name selection
/// never adds them.
fn exports_postgres_sequence(
    name: &str,
    owner_table: Option<&str>,
    selected_tables: &HashSet<&str>,
    excluded_tables: &HashSet<&str>,
    include_owned_sequences: bool,
    include_objects: bool,
    selected_sequences: Option<&HashSet<String>>,
) -> bool {
    match owner_table {
        Some(owner_table) => {
            include_owned_sequences
                && !excluded_tables.contains(owner_table)
                && ((selected_tables.is_empty() && selected_sequences.is_none())
                    || selected_tables.contains(owner_table))
        }
        None => {
            include_objects
                && match selected_sequences {
                    Some(sequences) => sequences.contains(name),
                    None => selected_tables.is_empty(),
                }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn list_postgres_export_sequences(
    state: &crate::connection::AppState,
    pool_key: &str,
    schema: &str,
    selected_tables: &[String],
    selected_sequences: Option<&HashSet<String>>,
    excluded_tables: &[String],
    include_owned_sequences: bool,
    include_objects: bool,
    include_all_standalone_sequences: bool,
    fail_on_error: bool,
) -> Result<Vec<PostgresExportSequence>, String> {
    let pool = {
        let pool_handle = state.pool_handle(pool_key).await;
        match pool_handle.as_ref() {
            Some(crate::connection::PoolKind::Postgres(pool)) => pool.clone(),
            _ => return Ok(Vec::new()),
        }
    };
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let text_client = crate::db::postgres::PostgresTextClient::new(&client);
    // PostgreSQL 10+ keeps sequence parameters in `pg_sequence`; older servers
    // have neither that catalog nor `pg_sequence_last_value()`, so the compat
    // tier lists sequences (and owners) without it and reads each sequence
    // relation directly afterwards.
    let (rows, legacy_parameters) = match text_client.query(POSTGRES_EXPORT_SEQUENCES_SQL, &[&schema]).await {
        Ok(rows) => (rows, false),
        Err(primary_error) => match text_client.query(POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL, &[&schema]).await {
            Ok(rows) => {
                log::debug!(
                    "[postgres][database-export:sequences-compat-used] pg_sequence catalog unavailable ({}); reading sequence parameters from each sequence relation",
                    crate::db::postgres::pg_error_to_string_plain(primary_error)
                );
                (rows, true)
            }
            Err(_) => return Err(crate::db::postgres::pg_error_to_string_plain(primary_error)),
        },
    };

    let selected: HashSet<&str> = selected_tables.iter().map(String::as_str).collect();
    let excluded: HashSet<&str> = excluded_tables.iter().map(String::as_str).collect();
    let mut sequences = rows
        .iter()
        .map(|row| PostgresExportSequence {
            name: row.get::<_, String>(0),
            data_type: row.get::<_, String>(1),
            start_value: row.get::<_, String>(2),
            min_value: row.get::<_, String>(3),
            max_value: row.get::<_, String>(4),
            increment: row.get::<_, String>(5),
            cycle: row.get::<_, bool>(6),
            cache_value: row.get::<_, String>(7),
            last_value: None,
            owner_table: row.get::<_, Option<String>>(8),
            owner_column: row.get::<_, Option<String>>(9),
            created_by_table: row.get::<_, bool>(10),
        })
        .filter(|sequence| {
            (include_all_standalone_sequences && sequence.owner_table.is_none())
                || exports_postgres_sequence(
                    &sequence.name,
                    sequence.owner_table.as_deref(),
                    &selected,
                    &excluded,
                    include_owned_sequences,
                    include_objects,
                    selected_sequences,
                )
        })
        .collect::<Vec<_>>();

    if sequences.is_empty() {
        return Ok(sequences);
    }

    if legacy_parameters {
        for sequence in sequences.iter_mut() {
            match postgres_export_sequence_parameters_legacy(&client, schema, &sequence.name).await {
                Ok(Some(parameters)) => {
                    sequence.start_value = parameters.start_value;
                    sequence.min_value = parameters.min_value;
                    sequence.max_value = parameters.max_value;
                    sequence.increment = parameters.increment;
                    sequence.cycle = parameters.cycle;
                    sequence.cache_value = parameters.cache_value;
                    sequence.last_value = parameters.last_value;
                }
                Ok(None) => {}
                Err(legacy_error) => match postgres_export_sequence_last_value_direct(
                    &text_client,
                    schema,
                    &sequence.name,
                )
                .await
                {
                    Ok(last_value) => sequence.last_value = last_value,
                    Err(direct_error) => log::debug!(
                        "[postgres][database-export:sequences-compat-read-failed] sequence={} schema={} legacy_error={} direct_error={}",
                        sequence.name,
                        schema,
                        crate::db::postgres::pg_error_to_string_plain(legacy_error),
                        crate::db::postgres::pg_error_to_string_plain(direct_error),
                    ),
                },
            }
        }
        return Ok(sequences);
    }

    let last_values = text_client.query(POSTGRES_EXPORT_SEQUENCE_LAST_VALUES_SQL, &[&schema]).await;
    match last_values {
        Ok(rows) => {
            for row in rows {
                let name: String = row.get(0);
                let last_value: Option<String> = row.get(1);
                if let Some(sequence) = sequences.iter_mut().find(|sequence| sequence.name == name) {
                    sequence.last_value = last_value;
                }
            }
        }
        Err(batch_error) => {
            let batch_error = crate::db::postgres::pg_error_to_string_plain(batch_error);
            log::debug!(
                "[postgres][database-export:sequences-last-value-fallback] schema={} batch_error={batch_error}",
                schema
            );
            for sequence in sequences.iter_mut() {
                match postgres_export_sequence_last_value_direct(&text_client, schema, &sequence.name).await {
                    Ok(last_value) => sequence.last_value = last_value,
                    Err(direct_error) if fail_on_error => {
                        return Err(format!(
                            "{batch_error}; direct sequence read failed for {}: {}",
                            sequence.name,
                            crate::db::postgres::pg_error_to_string_plain(direct_error)
                        ));
                    }
                    Err(direct_error) => log::debug!(
                        "[postgres][database-export:sequences-last-value-direct-failed] sequence={} schema={} error={}",
                        sequence.name,
                        schema,
                        crate::db::postgres::pg_error_to_string_plain(direct_error),
                    ),
                }
            }
        }
    }

    Ok(sequences)
}

pub fn is_export_cancelled_now(export_id: &str) -> bool {
    EXPORT_CANCELLED.read().map(|cancelled| cancelled.contains(export_id)).unwrap_or(false)
}

pub async fn is_export_cancelled(export_id: &str) -> bool {
    is_export_cancelled_now(export_id)
}

pub async fn set_export_cancelled(export_id: &str) {
    if let Ok(mut cancelled) = EXPORT_CANCELLED.write() {
        cancelled.insert(export_id.to_string());
    }
}

pub async fn clear_export_cancelled(export_id: &str) {
    if let Ok(mut cancelled) = EXPORT_CANCELLED.write() {
        cancelled.remove(export_id);
    }
}

/// Await one export operation while still observing the export-id cancellation
/// marker. Metadata helpers ultimately await database-driver futures that do
/// not accept a cancellation token; polling here keeps the export task
/// responsive and dropping the pending future follows the same bounded
/// prefetch cancellation behavior used below.
async fn await_export_operation<T>(
    export_id: &str,
    operation: Pin<Box<dyn Future<Output = Result<T, String>> + Send + '_>>,
) -> Result<T, String> {
    tokio::pin!(operation);
    loop {
        if is_export_cancelled_now(export_id) {
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        tokio::select! {
            biased;
            result = &mut operation => {
                return if is_export_cancelled_now(export_id) {
                    Err(EXPORT_CANCELLED_ERROR.to_string())
                } else {
                    result
                };
            },
            _ = tokio::time::sleep(EXPORT_CANCEL_POLL_INTERVAL) => {}
        }
    }
}

struct AbortExportTaskOnDrop(tokio::task::AbortHandle);

impl Drop for AbortExportTaskOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[allow(clippy::too_many_arguments)]
async fn get_export_table_ddl_isolated(
    state: Arc<crate::connection::AppState>,
    connection_id: String,
    database: String,
    schema: String,
    table: String,
    client_session_id: String,
    separately_exported_or_excluded_tables: Option<Arc<[String]>>,
    citus_distribution: Option<crate::db::postgres::CitusDistribution>,
) -> Result<String, String> {
    let task = tokio::spawn(async move {
        crate::schema::get_table_relation_export_ddl_core_for_session(
            &state,
            &connection_id,
            &database,
            &schema,
            &table,
            Some(&client_session_id),
            separately_exported_or_excluded_tables.as_deref(),
            citus_distribution.as_ref(),
        )
        .await
    });
    let _abort_on_drop = AbortExportTaskOnDrop(task.abort_handle());
    task.await.map_err(|error| format!("Database export metadata task failed: {error}"))?
}

async fn get_export_table_columns_isolated(
    state: Arc<crate::connection::AppState>,
    connection_id: String,
    database: String,
    schema: String,
    table: String,
    client_session_id: String,
) -> Result<Vec<crate::db::ColumnInfo>, String> {
    let task = tokio::spawn(async move {
        crate::schema::get_columns_core_for_session(
            &state,
            &connection_id,
            &database,
            &schema,
            &table,
            Some(&client_session_id),
        )
        .await
    });
    let _abort_on_drop = AbortExportTaskOnDrop(task.abort_handle());
    task.await.map_err(|error| format!("Database export metadata task failed: {error}"))?
}

fn snapshot_batch_cancelled(db_type: &DatabaseType, export_id: &str) -> bool {
    *db_type != DatabaseType::Postgres && is_export_cancelled_now(export_id)
}

/// Unlike metadata operations, a database row stream owns a live server query
/// and transaction cleanup. Signal its cancellation token, then keep polling
/// the future until that cleanup finishes before reporting Export cancelled.
async fn await_export_stream_operation<T, F>(
    export_id: &str,
    cancel_token: &CancellationToken,
    operation: F,
) -> Result<T, String>
where
    F: Future<Output = Result<T, String>>,
{
    tokio::pin!(operation);
    loop {
        if is_export_cancelled_now(export_id) {
            cancel_token.cancel();
            if let Err(error) = operation.await {
                if error.contains("Transaction cleanup failed") || error.contains("stream cleanup timed out") {
                    log::warn!("[database-export] cancellation cleanup was incomplete export_id={export_id}: {error}");
                }
            }
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        tokio::select! {
            biased;
            result = &mut operation => {
                return if is_export_cancelled_now(export_id) {
                    Err(EXPORT_CANCELLED_ERROR.to_string())
                } else {
                    result
                };
            },
            _ = tokio::time::sleep(EXPORT_CANCEL_POLL_INTERVAL) => {}
        }
    }
}

// Catalog visibility alone does not grant access to a schema (#14272).
// Use the same effective privileges during worker discovery and snapshot
// discovery, including ownership, role membership, and grants to PUBLIC.
const POSTGRES_BACKUP_SCHEMAS_SQL: &str = "SELECT n.nspname FROM pg_catalog.pg_namespace n \
     WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast') \
     AND n.nspname NOT LIKE 'pg_toast_temp_%' \
     AND n.nspname NOT LIKE 'pg_temp_%' \
     AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') ORDER BY n.nspname";

pub(crate) async fn list_database_backup_schemas_core(
    state: &crate::connection::AppState,
    connection_id: &str,
    database: &str,
) -> Result<Vec<String>, String> {
    let db_type = state
        .configs
        .read()
        .await
        .get(connection_id)
        .map(|config| config.db_type)
        .ok_or_else(|| format!("Connection config not found: {connection_id}"))?;
    if !matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss) {
        return Ok(vec![database.to_string()]);
    }
    let result =
        crate::query::execute_sql_statement(state, connection_id, database, POSTGRES_BACKUP_SCHEMAS_SQL, None, None)
            .await?;
    Ok(result.rows.into_iter().filter_map(|row| row.into_iter().next()?.as_str().map(str::to_string)).collect())
}

pub async fn begin_database_backup_snapshot_core(
    state: &crate::connection::AppState,
    connection_id: &str,
    database: &str,
) -> Result<DatabaseBackupSnapshot, String> {
    begin_database_backup_snapshot_core_for_export(state, connection_id, database, None).await
}

/// Opens the consistent-snapshot transaction used by a scheduled backup.
///
/// When the snapshot is being created for an export run, `export_id` keeps
/// pool checkout and transaction creation cancellable even before a child
/// database export has been created.
pub async fn begin_database_backup_snapshot_core_for_export(
    state: &crate::connection::AppState,
    connection_id: &str,
    database: &str,
    export_id: Option<&str>,
) -> Result<DatabaseBackupSnapshot, String> {
    crate::query::mysql_data_charset_policy::reject_operation(
        state,
        connection_id,
        crate::query::mysql_data_charset_policy::EXPORT_UNSUPPORTED,
    )
    .await?;
    let db_type = state
        .configs
        .read()
        .await
        .get(connection_id)
        .map(|config| config.db_type)
        .ok_or_else(|| format!("Connection config not found: {connection_id}"))?;
    if !matches!(db_type, DatabaseType::Mysql | DatabaseType::Postgres | DatabaseType::OpenGauss) {
        return Err(
            "Consistent database backup snapshots are only supported for MySQL, PostgreSQL, and openGauss".to_string()
        );
    }

    let session_id = if let Some(export_id) = export_id {
        // Do not use `await_export_operation` here: if the transaction is
        // created at exactly the same time as cancellation, we still need the
        // returned session id to roll it back rather than leaking it.
        let operation = crate::query::begin_database_backup_snapshot(state, connection_id, database);
        tokio::pin!(operation);
        loop {
            if is_export_cancelled_now(export_id) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            tokio::select! {
                biased;
                result = &mut operation => {
                    let session_id = result?;
                    if is_export_cancelled_now(export_id) {
                        let _ = crate::query::rollback_manual_transaction(state, &session_id).await;
                        return Err(EXPORT_CANCELLED_ERROR.to_string());
                    }
                    break session_id;
                },
                _ = tokio::time::sleep(EXPORT_CANCEL_POLL_INTERVAL) => {}
            }
        }
    } else {
        crate::query::begin_database_backup_snapshot(state, connection_id, database).await?
    };

    let schemas_result = if matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss) {
        let operation = crate::query::execute_in_manual_transaction(
            state,
            &session_id,
            POSTGRES_BACKUP_SCHEMAS_SQL,
            database,
            None,
            Some(10_000),
        );
        let results = match export_id {
            Some(export_id) => await_export_operation(export_id, Box::pin(operation)).await,
            None => operation.await,
        };
        results.map(|results| {
            results
                .into_iter()
                .next()
                .map(|result| {
                    result
                        .rows
                        .into_iter()
                        .filter_map(|row| row.into_iter().next())
                        .filter_map(|value| value.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default()
        })
    } else {
        Ok(vec![database.to_string()])
    };
    let schemas = match schemas_result {
        Ok(schemas) => schemas,
        Err(error) => {
            crate::query::discard_failed_postgres_snapshot(state, &session_id).await;
            return Err(error);
        }
    };
    if export_id.map(is_export_cancelled_now).unwrap_or(false) {
        let _ = crate::query::rollback_manual_transaction(state, &session_id).await;
        return Err(EXPORT_CANCELLED_ERROR.to_string());
    };
    if schemas.is_empty() {
        let _ = crate::query::rollback_manual_transaction(state, &session_id).await;
        return Err(format!("No schemas are available in database {database}"));
    }
    Ok(DatabaseBackupSnapshot { session_id, schemas })
}

/// 只有确认底层支持并发请求的多连接池才允许并发预取导出元数据。
/// SqlServer（Arc<Mutex> 串行客户端）、Agent/ExternalDriver（插件请求超时覆盖
/// 排队时间且超时会终止 sidecar）、SQLite/DuckDB 等单连接类型都必须回退串行。
fn concurrent_metadata_prefetch_allowed(pool_kind: Option<&crate::connection::PoolKind>) -> bool {
    matches!(
        pool_kind,
        Some(crate::connection::PoolKind::Postgres(_))
            | Some(crate::connection::PoolKind::Mysql(..))
            | Some(crate::connection::PoolKind::ClickHouse(_))
    )
}

/// 预取实际使用的连接池能同时 checkout 出来的请求数。
///
/// 并发预取只有在池真的能同时服务多条请求时才有意义：会话级连接池
/// （PostgreSQL/MySQL 的导出会话、标签页会话）只有一个物理连接，超出容量的并发
/// 只会把请求排到同一个连接后面，排队时间一旦超过 checkout 超时，该表的元数据
/// 就会以 "DBX metadata pool is busy; please retry" 失败（issue #10018）。
fn metadata_prefetch_pool_capacity(pool: Option<&crate::connection::PoolKind>) -> usize {
    match pool {
        Some(crate::connection::PoolKind::Postgres(pool)) => pool.status().max_size,
        Some(crate::connection::PoolKind::Mysql(pool, _)) => {
            // 会话级 MySQL 池同样只有一个连接；`None` 表示驱动未暴露上限，
            // 交由 `database_export_metadata_prefetch_concurrency` 按类型收敛。
            crate::db::mysql::MySqlPoolAccess::checkout_max_connections(pool).unwrap_or(usize::MAX)
        }
        // ClickHouse 走 HTTP，不存在按物理连接排队的上限。
        Some(crate::connection::PoolKind::ClickHouse(_)) => usize::MAX,
        // 其余驱动（含串行客户端与单连接句柄）一律按单连接处理，回退逐表串行直查。
        _ => 1,
    }
}

fn database_export_metadata_prefetch_concurrency(db_type: DatabaseType) -> usize {
    // PostgreSQL exports can hold a snapshot connection while metadata and UI
    // requests share the base pool. Keep enough capacity available for normal
    // browsing instead of filling nearly the entire ten-connection pool.
    if matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss) {
        4
    } else {
        8
    }
}

/// 预取的实际并发度 = 数据库类型的上限 ∩ 预取所用连接池的容量。
///
/// 池容量为 1（会话级 PostgreSQL/MySQL 池）时并发度收敛到 1；调用方只在容量
/// 大于 1 时才启用预取，因此这里返回 1 意味着走逐表串行直查的回退路径。
fn metadata_prefetch_concurrency(db_type: DatabaseType, pool_capacity: usize) -> usize {
    database_export_metadata_prefetch_concurrency(db_type).min(pool_capacity.max(1))
}

fn record_export_error<W: Write>(
    file: &mut W,
    fail_on_error: bool,
    message: String,
    lenient_errors: &mut LenientExportErrors,
) -> Result<(), String> {
    if fail_on_error {
        Err(message)
    } else {
        lenient_errors.record(message.clone());
        // Driver errors have several lines. Each must stay a comment, or the script runs it
        // together with the statement that follows.
        let commented = message.split(['\r', '\n']).filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n-- ");
        writeln!(file, "-- ERROR {commented}").map_err(|error| format!("Failed to write file: {error}"))
    }
}

fn postgres_view_comments_or_definition<W: Write>(
    result: Result<String, String>,
    definition: String,
    view: &str,
    file: &mut W,
    fail_on_error: bool,
    errors: &mut LenientExportErrors,
) -> Result<String, String> {
    match result {
        Ok(ddl) => Ok(ddl),
        Err(error) if error == EXPORT_CANCELLED_ERROR => Err(error),
        Err(error) => {
            record_export_error(file, fail_on_error, format!("reading comments for view {view}: {error}"), errors)?;
            Ok(definition)
        }
    }
}

fn mysql_spatial_export_marker_expression(column: &str) -> String {
    let quoted = quote_identifier(column, &DatabaseType::Mysql);
    format!(
        "CASE WHEN {quoted} IS NULL THEN NULL ELSE CONCAT('DBX_WKB:', ST_SRID({quoted}), ':', HEX(ST_AsWKB({quoted}))) END AS {quoted}"
    )
}

fn database_export_select_list(
    columns: &[String],
    column_types: &[Option<String>],
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> String {
    columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            if *db_type == DatabaseType::Mysql
                && column_types.get(index).and_then(|value| value.as_deref()).is_some_and(is_mysql_spatial_export_type)
            {
                mysql_spatial_export_marker_expression(column)
            } else if *db_type == DatabaseType::Postgres
                && column_types
                    .get(index)
                    .and_then(|value| value.as_deref())
                    .is_some_and(is_postgres_spatial_export_type)
            {
                let quoted = quote_identifier_with_explicit_quote(column, db_type, identifier_quote);
                // PostGIS's text output is HEXEWKB, including SRID and Z/M.
                // The text cast needs no extension function or type lookup.
                // Do not alias this expression to the source column: ORDER BY
                // would then sort the hex text instead of the spatial key used
                // by WHERE. Export writers use catalog names and positional rows.
                format!("'{POSTGRES_SPATIAL_EXPORT_PREFIX}' || {quoted}::text")
            } else if *db_type == DatabaseType::Xugu
                && column_types
                    .get(index)
                    .and_then(|value| value.as_deref())
                    .is_some_and(is_geometry_spatial_column_type)
            {
                let quoted = quote_identifier(column, db_type);
                format!("ST_AsEWKT({quoted}) AS {quoted}")
            } else {
                quote_identifier_with_explicit_quote(column, db_type, identifier_quote)
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn replace_database_export_select_list(
    sql: String,
    columns: &[String],
    column_types: &[Option<String>],
    db_type: &DatabaseType,
) -> String {
    let original = columns.iter().map(|column| quote_identifier(column, db_type)).collect::<Vec<_>>().join(", ");
    let replacement = database_export_select_list(columns, column_types, db_type, None);
    if replacement == original {
        return sql;
    }
    let prefix = format!("SELECT {original}");
    if !sql.starts_with(&prefix) {
        log::warn!(
            "Spatial database export could not replace its SELECT list; geometry columns may lose SRID metadata"
        );
        return sql;
    }
    format!("SELECT {replacement}{}", &sql[prefix.len()..])
}

fn database_export_select_sql(
    columns: &[String],
    column_types: &[Option<String>],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> String {
    let columns = database_export_select_list(columns, column_types, db_type, identifier_quote);
    let table = qualified_table_with_explicit_quote(table, schema, db_type, None, identifier_quote);
    format!("SELECT {columns} FROM {table}")
}

/// How many of this table's rows the export still owes under the request's
/// per-table row cap (#14750): `None` keeps the unlimited behavior, `Some(0)`
/// means the cap is already satisfied and no further read may start.
///
/// The budget resets for every table, and every reader (paged loop, snapshot
/// stream, query `max_rows`) must clamp its own batch against the same value so
/// the written row count can never exceed the cap, whatever the engine returns.
fn remaining_rows_under_limit(row_limit: Option<u64>, exported: u64) -> Option<usize> {
    row_limit.map(|limit| limit.saturating_sub(exported).min(usize::MAX as u64) as usize)
}

/// Appends an optional sort order and a server-side row cap to the export's
/// self-generated snapshot SELECT. The statement is always a plain
/// `SELECT ... FROM ...` built by [`database_export_select_sql`], and the
/// snapshot path only streams MySQL / PostgreSQL manual transactions (the other
/// transaction kinds are rejected before any SQL runs), so both clauses are
/// valid for every engine that reaches it. Combined with the batch-budget guard
/// this bounds the query result, the written rows, and — with the sort column —
/// keeps the capped rows in the requested order.
fn append_snapshot_order_and_limit(sql: &str, order_by: Option<&str>, remaining: usize) -> String {
    let order = order_by.map(|value| format!(" ORDER BY {value}")).unwrap_or_default();
    format!("{sql}{order} LIMIT {remaining}")
}

/// Builds the `ORDER BY` expression for a sorted capped read (review on
/// #14799): the requested sort column first, then primary-key columns that are
/// not already in the order as ascending tiebreakers. Without the tiebreaker a
/// tie at the cap boundary lets each run keep different rows, so the primary
/// key turns the sort into a total order wherever the table has one; a sort
/// column that is itself the whole key already orders uniquely and needs no
/// tiebreaker.
fn sorted_cap_order_expression(
    sort_column: &str,
    descending: bool,
    primary_keys: &[String],
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> String {
    let direction = if descending { "DESC" } else { "ASC" };
    let quote = |name| quote_identifier_with_explicit_quote(name, db_type, identifier_quote);
    let mut expression = format!("{} {direction}", quote(sort_column));
    for key in primary_keys {
        if !key.eq_ignore_ascii_case(sort_column) {
            expression.push_str(&format!(", {} ASC", quote(key)));
        }
    }
    expression
}

fn matched_row_limit_sort_column(request: &DatabaseExportRequest, columns: &[String]) -> Option<String> {
    request
        .row_limit_per_table
        .is_some()
        .then_some(request.row_limit_sort_column.as_deref())
        .flatten()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|name| columns.iter().find(|column| column.eq_ignore_ascii_case(name)).cloned())
}

// Tree queries always use LIMIT/OFFSET, even when a driver advertises
// the implicit Time column as a key. Advance the same cursor the SQL uses.
fn database_export_uses_keyset(tree_mode: bool, sort_column: Option<&str>, has_complete_primary_key: bool) -> bool {
    !tree_mode && sort_column.is_none() && has_complete_primary_key
}

fn native_stream_order_expression(
    sort_column: Option<&str>,
    descending: bool,
    primary_keys: &[String],
    has_complete_primary_key: bool,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> Option<String> {
    if let Some(column) = sort_column {
        return Some(sorted_cap_order_expression(column, descending, primary_keys, db_type, identifier_quote));
    }
    if has_complete_primary_key && !primary_keys.is_empty() {
        return Some(
            primary_keys
                .iter()
                .map(|pk| format!("{} ASC", quote_identifier_with_explicit_quote(pk, db_type, identifier_quote)))
                .collect::<Vec<_>>()
                .join(", "),
        );
    }
    None
}

fn snapshot_capped_select_sql(
    base_sql: &str,
    sort_column: Option<&str>,
    descending: bool,
    primary_keys: &[String],
    has_complete_primary_key: bool,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
    remaining: usize,
) -> String {
    let order = native_stream_order_expression(
        sort_column,
        descending,
        primary_keys,
        has_complete_primary_key,
        db_type,
        identifier_quote,
    );
    append_snapshot_order_and_limit(base_sql, order.as_deref(), remaining)
}

fn normalize_native_stream_result(result: Result<bool, String>, table_name: &str) -> Result<(), String> {
    match result {
        Ok(true) => Ok(()),
        Ok(false) => {
            Err(format!("Native stream connection for table {table_name} became unavailable before streaming started"))
        }
        Err(error) => Err(error),
    }
}

fn database_export_stream_sql(sql: &str, db_type: &DatabaseType, row_limit: Option<usize>) -> (String, bool) {
    let Some(limit) = row_limit else {
        return (sql.to_string(), false);
    };
    match db_type {
        DatabaseType::SqlServer => sql
            .strip_prefix("SELECT ")
            .map(|rest| (format!("SELECT TOP ({limit}) {rest}"), true))
            .unwrap_or_else(|| (sql.to_string(), false)),
        _ => (format!("{sql} {}", row_limit_clause(Some(*db_type), limit, None)), true),
    }
}

fn database_export_driver_row_limit(stream_limit: Option<usize>, server_bounded: bool) -> Option<usize> {
    if server_bounded {
        None
    } else {
        stream_limit
    }
}

fn write_row_limit_sort_fallback_comment<W: Write>(
    file: &mut W,
    request: &DatabaseExportRequest,
    table: &str,
    matched_sort_column: Option<&str>,
) -> Result<(), String> {
    if request.row_limit_per_table.is_none() || matched_sort_column.is_some() {
        return Ok(());
    }
    let Some(requested) = request.row_limit_sort_column.as_deref().map(str::trim).filter(|value| !value.is_empty())
    else {
        return Ok(());
    };
    writeln!(file, "-- Table {table}: sort column '{requested}' not found; the row cap follows the default read order")
        .map_err(|error| format!("Failed to write file: {error}"))
}

#[cfg(test)]
fn write_database_export_rows<W: Write>(
    file: &mut W,
    rows: &[Vec<Value>],
    columns: &[String],
    column_types: &[Option<String>],
    column_extras: &[Option<String>],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    insert_dialect: SqlInsertDialect,
) -> Result<(), String> {
    write_database_export_rows_with_mode(
        file,
        rows,
        columns,
        column_types,
        column_extras,
        table,
        schema,
        db_type,
        None,
        insert_dialect,
        SqlInsertMode::default(),
        false,
        None,
        false,
    )
}

/// MySQL-family engines are the ones whose whole-database dump pairs a `USE`
/// preamble with `db`.`table` targets; other engines ignore the flag so a
/// persisted option can never strip a PostgreSQL/Oracle schema (#13601).
fn supports_database_qualifier_omission(db_type: &DatabaseType) -> bool {
    matches!(db_type, DatabaseType::Mysql | DatabaseType::Goldendb | DatabaseType::Doris | DatabaseType::StarRocks)
}

#[allow(clippy::too_many_arguments)]
fn write_database_export_rows_with_mode<W: Write>(
    file: &mut W,
    rows: &[Vec<Value>],
    columns: &[String],
    column_types: &[Option<String>],
    column_extras: &[Option<String>],
    table: &str,
    schema: &str,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
    insert_dialect: SqlInsertDialect,
    insert_mode: SqlInsertMode,
    preserve_original_language: bool,
    table_ddl: Option<&str>,
    omit_database_qualifier: bool,
) -> Result<(), String> {
    let normalized_column_extras;
    let column_extras = if *db_type == DatabaseType::Dameng && table_ddl.is_some_and(is_dameng_auto_increment_ddl) {
        normalized_column_extras = column_extras
            .iter()
            .map(|extra| {
                if extra.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("identity")) {
                    Some("auto_increment".to_string())
                } else {
                    extra.clone()
                }
            })
            .collect::<Vec<_>>();
        normalized_column_extras.as_slice()
    } else {
        column_extras
    };
    let insert_indices = columns
        .iter()
        .enumerate()
        .filter(|(index, column)| {
            is_export_insert_column(
                Some(*db_type),
                column,
                column_types.get(*index).and_then(|value| value.as_deref()),
                column_extras.get(*index).and_then(|value| value.as_deref()),
            )
        })
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    if insert_indices.is_empty() && *db_type != DatabaseType::Postgres {
        return Ok(());
    }
    let filtered_columns;
    let filtered_column_types;
    let filtered_column_extras;
    let filtered_rows;
    let (insert_columns, insert_column_types, insert_column_extras, insert_rows) = if insert_indices.is_empty()
        || insert_indices.len() == columns.len()
    {
        (columns, column_types, column_extras, rows)
    } else {
        filtered_columns = insert_indices.iter().map(|index| columns[*index].clone()).collect::<Vec<_>>();
        filtered_column_types =
            insert_indices.iter().map(|index| column_types.get(*index).cloned().unwrap_or(None)).collect::<Vec<_>>();
        filtered_column_extras =
            insert_indices.iter().map(|index| column_extras.get(*index).cloned().unwrap_or(None)).collect::<Vec<_>>();
        filtered_rows = rows
            .iter()
            .map(|row| insert_indices.iter().map(|index| row.get(*index).cloned().unwrap_or(Value::Null)).collect())
            .collect::<Vec<Vec<Value>>>();
        (
            filtered_columns.as_slice(),
            filtered_column_types.as_slice(),
            filtered_column_extras.as_slice(),
            filtered_rows.as_slice(),
        )
    };
    // Database exports use the same table qualification as the SELECT/DDL
    // path and the legacy typed INSERT writer. In particular, MySQL uses the
    // selected database rather than a schema-qualified table name.
    // `omit_database_qualifier` drops the schema qualifier for the MySQL
    // family: the export's `USE` preamble already sets the database, and a
    // `db`.`table` INSERT target pins the dump to one database (#13509).
    // Rebuild with an empty schema instead of stripping the rendered name:
    // MySQL-family targets never carry a schema prefix, so a table whose own
    // name contains a dot must not be split at that dot (#13601).
    let schema = if omit_database_qualifier && supports_database_qualifier_omission(db_type) { "" } else { schema };
    // Only the tree model has a synthesized Time without a category.
    // Explicit time columns from DESC in the table dialect have category TIME.
    let qualified_table_name = if *db_type == DatabaseType::Iotdb
        && column_extras.first() == Some(&None)
        && columns.first().is_some_and(|name| name == "Time")
    {
        iotdb_export::device(Some(schema), table)
    } else {
        qualified_table_with_explicit_quote(table, schema, db_type, None, identifier_quote)
    };
    let statements = build_export_insert_statements_excluding_with_dialect(
        BuildExportInsertStatementsOptions {
            database_type: Some(*db_type),
            identifier_quote: identifier_quote.map(str::to_owned),
            schema: (!schema.is_empty()).then(|| schema.to_string()),
            table_name: Some(table.to_string()),
            qualified_table_name: Some(qualified_table_name),
            columns: insert_columns.to_vec(),
            column_types: insert_column_types.to_vec(),
            column_extras: insert_column_extras.to_vec(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: insert_rows.to_vec(),
            batch_size: Some(insert_mode.batch_size(DATABASE_EXPORT_INSERT_BATCH_SIZE)),
            preserve_original_language,
        },
        &[],
        insert_dialect,
    )?;
    for statement in statements {
        writeln!(file, "{statement}").map_err(|error| format!("Failed to write file: {error}"))?;
    }
    Ok(())
}

fn emit_database_export_running(
    on_progress: &(impl Fn(ExportProgress) + Sync),
    export_id: &str,
    current_object: impl Into<String>,
    object_index: usize,
    total_objects: usize,
    rows_exported: u64,
    preparing: bool,
) {
    on_progress(ExportProgress {
        export_id: export_id.to_string(),
        current_object: current_object.into(),
        object_index,
        total_objects,
        rows_exported,
        total_rows: None,
        status: ExportStatus::Running,
        error: None,
        preparing,
        error_count: 0,
        error_summary: None,
    });
}

fn emit_database_export_cancelled(
    on_progress: &(impl Fn(ExportProgress) + Sync),
    export_id: &str,
    current_object: impl Into<String>,
    object_index: usize,
    total_objects: usize,
    rows_exported: u64,
) {
    on_progress(ExportProgress {
        export_id: export_id.to_string(),
        current_object: current_object.into(),
        object_index,
        total_objects,
        rows_exported,
        total_rows: None,
        status: ExportStatus::Cancelled,
        error: None,
        preparing: false,
        error_count: 0,
        error_summary: None,
    });
}

fn export_destination_state_key(dir: &std::path::Path) -> String {
    format!("database_export_destination:{}", dir.to_string_lossy())
}

const EXPORT_DESTINATION_IDENTITY_MAGIC: &[u8; 5] = b"DBXEI";
const EXPORT_DESTINATION_IDENTITY_VERSION: u8 = 1;
const EXPORT_DESTINATION_IDENTITY_DEVICE_KIND: u8 = 1;
const EXPORT_DESTINATION_IDENTITY_VOLUME_UUID_KIND: u8 = 2;
const EXPORT_DESTINATION_IDENTITY_NETWORK_MOUNT_SOURCE_KIND: u8 = 3;

#[derive(Clone, Debug, PartialEq, Eq)]
enum ExportDestinationIdentity {
    Device(u64),
    PersistentVolumeUuid([u8; 16]),
    LegacyDevice(u64),
    /// Network filesystems whose device identity changes on every remount
    /// (rclone, sshfs, NFS, CIFS/SMB). The stable identifier is the **mount
    /// source string** from `/proc/mounts` (the remote the path is mounted
    /// from), so a same-source remount is accepted while a different storage
    /// mounted at the same path is still refused (#14018).
    NetworkMountSource(String),
}

impl ExportDestinationIdentity {
    fn encode(&self) -> Vec<u8> {
        let mut encoded = Vec::with_capacity(EXPORT_DESTINATION_IDENTITY_MAGIC.len() + 2 + 16);
        encoded.extend_from_slice(EXPORT_DESTINATION_IDENTITY_MAGIC);
        encoded.push(EXPORT_DESTINATION_IDENTITY_VERSION);
        match self {
            Self::Device(device) => {
                encoded.push(EXPORT_DESTINATION_IDENTITY_DEVICE_KIND);
                encoded.extend_from_slice(&device.to_le_bytes());
            }
            Self::PersistentVolumeUuid(uuid) => {
                encoded.push(EXPORT_DESTINATION_IDENTITY_VOLUME_UUID_KIND);
                encoded.extend_from_slice(uuid);
            }
            Self::NetworkMountSource(source) => {
                encoded.push(EXPORT_DESTINATION_IDENTITY_NETWORK_MOUNT_SOURCE_KIND);
                let bytes = source.as_bytes();
                encoded.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                encoded.extend_from_slice(bytes);
            }
            Self::LegacyDevice(_) => unreachable!("legacy identities are decoded for migration, never written"),
        }
        encoded
    }

    fn decode(encoded: &[u8]) -> Result<Option<Self>, String> {
        if encoded.is_empty() {
            return Ok(None);
        }
        if let Ok(bytes) = <[u8; 8]>::try_from(encoded) {
            return Ok(Some(Self::LegacyDevice(u64::from_le_bytes(bytes))));
        }
        let Some((header, payload)) = encoded.split_at_checked(EXPORT_DESTINATION_IDENTITY_MAGIC.len() + 2) else {
            return Err("Stored database export destination identity is truncated".to_string());
        };
        if &header[..EXPORT_DESTINATION_IDENTITY_MAGIC.len()] != EXPORT_DESTINATION_IDENTITY_MAGIC {
            return Err("Stored database export destination identity has an unknown format".to_string());
        }
        if header[EXPORT_DESTINATION_IDENTITY_MAGIC.len()] != EXPORT_DESTINATION_IDENTITY_VERSION {
            return Err("Stored database export destination identity uses an unsupported version".to_string());
        }
        match header[EXPORT_DESTINATION_IDENTITY_MAGIC.len() + 1] {
            EXPORT_DESTINATION_IDENTITY_DEVICE_KIND => <[u8; 8]>::try_from(payload)
                .map(|bytes| Some(Self::Device(u64::from_le_bytes(bytes))))
                .map_err(|_| "Stored database export destination device identity has an invalid length".to_string()),
            EXPORT_DESTINATION_IDENTITY_VOLUME_UUID_KIND => <[u8; 16]>::try_from(payload)
                .map(|bytes| Some(Self::PersistentVolumeUuid(bytes)))
                .map_err(|_| "Stored database export destination volume UUID has an invalid length".to_string()),
            EXPORT_DESTINATION_IDENTITY_NETWORK_MOUNT_SOURCE_KIND => {
                let Some((length, source)) = payload.split_at_checked(4) else {
                    return Err("Stored database export destination mount source is truncated".to_string());
                };
                let length = u32::from_le_bytes([length[0], length[1], length[2], length[3]]);
                if source.len() != length as usize {
                    return Err("Stored database export destination mount source has an invalid length".to_string());
                }
                let source = std::str::from_utf8(source)
                    .map_err(|_| "Stored database export destination mount source is not valid UTF-8".to_string())?;
                Ok(Some(Self::NetworkMountSource(source.to_string())))
            }
            _ => Err("Stored database export destination identity has an unknown kind".to_string()),
        }
    }

    fn matches(&self, current: &Self) -> bool {
        match (self, current) {
            (Self::Device(expected), Self::Device(actual))
            | (Self::LegacyDevice(expected), Self::Device(actual))
            | (Self::Device(expected), Self::LegacyDevice(actual))
            | (Self::LegacyDevice(expected), Self::LegacyDevice(actual)) => expected == actual,
            (Self::PersistentVolumeUuid(expected), Self::PersistentVolumeUuid(actual)) => expected == actual,
            // The mount source (e.g. `rclone://remote:path`, `nas:/export`)
            // identifies the backing storage, not the transient device number:
            // the same source remounted keeps it, a different storage mounted
            // at the same path changes it (#14018).
            (Self::NetworkMountSource(expected), Self::NetworkMountSource(actual)) => expected == actual,
            _ => false,
        }
    }
}

/// Records the destination identity for a scheduled backup as soon as it is
/// configured, not just after its first successful export. Scheduled plans
/// live in the frontend and may not run for hours after being saved; without
/// an eager record here, a destination whose mount disappears before its
/// very first run is indistinguishable from a brand-new local folder to
/// `ensure_export_destination_dir` (both have no recorded state) and gets
/// silently recreated on the wrong filesystem. The schedule editor only
/// accepts directories selected from the filesystem, so a missing path here
/// means the destination vanished before its identity could be recorded and
/// the schedule must not be saved. See #6327.
pub async fn record_export_destination_identity(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
) -> Result<(), String> {
    if !dir.is_dir() {
        return Err(format!(
            "Backup directory {} does not exist or is not a directory. Select an existing destination before saving the schedule.",
            dir.display()
        ));
    }
    let identity = export_destination_identity_for_path(dir);
    save_export_destination_identity(state, dir, identity.as_ref()).await
}

async fn save_export_destination_identity(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
    identity: Option<&ExportDestinationIdentity>,
) -> Result<(), String> {
    let value = identity.map(ExportDestinationIdentity::encode).unwrap_or_default();
    state.storage.save_state(&export_destination_state_key(dir), &value, "application/octet-stream").await
}

/// Read/delete operations must not trust a replaced backup mount or create a missing directory.
pub async fn verify_export_destination_identity(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
) -> Result<(), String> {
    if !dir.is_dir() {
        return Err(format!("Backup directory is unavailable: {}", dir.display()));
    }
    let recorded = state
        .storage
        .load_state(&export_destination_state_key(dir))
        .await?
        .map(|(bytes, _)| ExportDestinationIdentity::decode(&bytes))
        .transpose()?
        .flatten();
    if recorded.as_ref().is_some_and(|identity| {
        let current = export_destination_identity_for_path(dir);
        recorded_export_destination_identity_mismatch(identity, current.as_ref())
    }) {
        return Err(format!("Backup directory now resolves to a different filesystem: {}", dir.display()));
    }
    Ok(())
}

/// Returns whether this macOS destination still has the transient, untagged
/// `st_dev` identity written by DBX versions before persistent volume UUIDs
/// were introduced. The caller must require an explicit directory selection
/// before replacing it; unattended backups must continue to fail closed.
pub async fn export_destination_identity_needs_confirmation(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
) -> Result<bool, String> {
    let recorded_identity = state
        .storage
        .load_state(&export_destination_state_key(dir))
        .await?
        .map(|(bytes, _content_type)| ExportDestinationIdentity::decode(&bytes))
        .transpose()?;
    Ok(cfg!(target_os = "macos") && matches!(recorded_identity, Some(Some(ExportDestinationIdentity::LegacyDevice(_)))))
}

/// Verifies the nearest persisted destination ancestor before a new child is
/// created. Scheduled runs always create new leaf directories, so checking
/// only the leaf would otherwise bypass the configured destination's mount
/// identity protection.
async fn ensure_recorded_export_destination_ancestor(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
) -> Result<(), String> {
    let mut ancestor = dir.parent();
    while let Some(candidate) = ancestor {
        let recorded_identity = state
            .storage
            .load_state(&export_destination_state_key(candidate))
            .await?
            .map(|(bytes, _content_type)| ExportDestinationIdentity::decode(&bytes))
            .transpose()?;

        if let Some(recorded_identity) = recorded_identity {
            if !candidate.is_dir() {
                return Err(format!(
                    "Backup directory {} is missing. Its parent {} was configured or previously used for exports, so dbx will not recreate a child directory automatically -- if this is on a removable or network drive, reconnect it and try again.",
                    dir.display(),
                    candidate.display()
                ));
            }
            if let Some(recorded_identity) = recorded_identity {
                let current_identity = export_destination_identity_for_path(candidate);
                if recorded_export_destination_identity_mismatch(&recorded_identity, current_identity.as_ref()) {
                    return Err(format!(
                        "Backup directory {} now resolves to a different filesystem than the configured parent {}. Refusing to create a child directory automatically -- make sure the correct removable or network drive is connected before running the backup.",
                        dir.display(),
                        candidate.display()
                    ));
                }
            }
            return Ok(());
        }
        ancestor = candidate.parent();
    }
    Ok(())
}

/// Ensures `dir` exists for an export destination, without ever silently
/// recreating a directory that previously produced a successful export (or
/// was recorded via [`record_export_destination_identity`]) and has since
/// disappeared. Auto-creating on every run is unsafe for a destination on a
/// removable or network drive: a missing mount could be recreated on the
/// local filesystem. A new directory is safe to create only after any
/// recorded parent destination has been verified. See #6327.
///
/// Returns the identity that was just verified (or recorded for a newly
/// created directory), so the caller can re-verify it against the file it
/// actually opens.
async fn ensure_export_destination_dir(
    state: &crate::connection::AppState,
    dir: &std::path::Path,
) -> Result<Option<ExportDestinationIdentity>, String> {
    let key = export_destination_state_key(dir);
    let recorded_identity = state
        .storage
        .load_state(&key)
        .await?
        .map(|(bytes, _content_type)| ExportDestinationIdentity::decode(&bytes))
        .transpose()?;

    if dir.is_dir() {
        let current_identity = export_destination_identity_for_path(dir);
        if let Some(Some(recorded_identity)) = recorded_identity.as_ref() {
            if recorded_export_destination_identity_mismatch(recorded_identity, current_identity.as_ref()) {
                return Err(format!(
                    "Backup directory {} now resolves to a different filesystem than the last \
                     successful export to this location. Refusing to write here automatically -- \
                     if this directory is on a removable or network drive, make sure the correct \
                     drive is connected before running the backup.",
                    dir.display()
                ));
            }
        }
        save_export_destination_identity(state, dir, current_identity.as_ref()).await?;
        return Ok(current_identity);
    } else {
        // The recorded state is `Option<Option<_>>`: an outer `Some` means the
        // directory was previously used by dbx (or recorded when the schedule
        // was configured); the inner value carries its filesystem identity.
        if recorded_identity.is_some() {
            // Recreating the directory is only safe when it would land on the
            // same filesystem it was recorded on, so compare the recorded
            // identity against the destination's parent. A missing or
            // differently-resolving parent keeps the fail-closed behavior for
            // vanished removable/network mounts (#6327). A matching parent
            // means dbx removed the empty leaf itself -- backup deletion
            // cleans up the per-run directory once its files are gone -- and
            // the next run must be able to recreate it (#13610). A record
            // without a usable identity cannot prove the filesystem and also
            // keeps failing closed.
            let parent_identity = dir.parent().and_then(export_destination_identity_for_path);
            let same_filesystem = recorded_identity.flatten().is_some_and(|recorded| {
                // The leaf itself is missing, so the remount check runs against
                // the parent path — the closest surviving witness of the
                // filesystem the leaf was recorded on.
                !recorded_export_destination_identity_mismatch(&recorded, parent_identity.as_ref())
            });
            if !same_filesystem {
                return Err(format!(
                    "Backup directory {} is missing. It was configured or previously used for exports to \
                     this location, so dbx will not recreate it automatically -- if this is on a removable \
                     or network drive, reconnect it and try again.",
                    dir.display()
                ));
            }
        }
        // A run-specific child directory is intentionally new on every
        // scheduled backup. Before creating it, still honor a recorded parent
        // destination so a missing external/NAS mount is never recreated on
        // the local filesystem merely because this child has no state yet.
        ensure_recorded_export_destination_ancestor(state, dir).await?;
        std::fs::create_dir_all(dir).map_err(|e| format!("Failed to create backup directory: {e}"))?;
    }

    let current_identity = export_destination_identity_for_path(dir);
    save_export_destination_identity(state, dir, current_identity.as_ref()).await?;
    Ok(current_identity)
}

fn recorded_export_destination_identity_mismatch(
    recorded: &ExportDestinationIdentity,
    current: Option<&ExportDestinationIdentity>,
) -> bool {
    #[cfg(target_os = "macos")]
    if matches!(recorded, ExportDestinationIdentity::LegacyDevice(_)) {
        // Legacy macOS state contains a transient st_dev value, not a durable
        // volume identity. Even an equal number after remount cannot prove it
        // is the volume the user selected, so only an explicit record action
        // may replace it with the persistent UUID.
        return true;
    }

    export_destination_identity_mismatch(Some(recorded), current)
}

/// Pure predicate over Linux `statfs` `f_type` magic numbers: the network
/// filesystem family whose device identity changes on every remount (issue
/// #14018). Everything else — ext4, btrfs, xfs, tmpfs, overlay, … — keeps the
/// strict identity check.
#[cfg(any(target_os = "linux", test))]
fn linux_f_type_is_network_filesystem(f_type: i64) -> bool {
    matches!(
        f_type as u64,
        0x65735546 // FUSE_SUPER_MAGIC: rclone, sshfs, s3fs, …
            | 0x00006969 // NFS_SUPER_MAGIC
            | 0xFF534D42 // CIFS_MAGIC_NUMBER
            | 0xFE534D42 // SMB2_MAGIC_NUMBER
            | 0x0000517B // SMB_SUPER_MAGIC
    )
}

#[cfg(target_os = "linux")]
fn linux_f_type_for_path(path: &std::path::Path) -> Option<i64> {
    let text = path.to_str()?;
    let Ok(c_path) = std::ffi::CString::new(text) else { return None };
    let mut buf: nix::libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is a NUL-terminated string owned by this call and `buf`
    // is a fully-initialized statfs buffer the kernel fills in.
    let result = unsafe { nix::libc::statfs(c_path.as_ptr(), &mut buf) };
    if result != 0 {
        return None;
    }
    Some(buf.f_type as i64)
}

/// `statfs` on the opened descriptor, so the check describes the file the
/// writer actually holds rather than the path it was opened from.
#[cfg(target_os = "linux")]
fn linux_f_type_for_file(file: &std::fs::File) -> Option<i64> {
    use std::os::fd::AsRawFd;
    let mut buf: nix::libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: `file` keeps the descriptor valid for the duration of the call
    // and `buf` is a fully-initialized statfs buffer the kernel fills in.
    let result = unsafe { nix::libc::fstatfs(file.as_raw_fd(), &mut buf) };
    if result != 0 {
        return None;
    }
    Some(buf.f_type as i64)
}

/// Reads `/proc/mounts` and returns the source of the mount entry that
/// contains `path` (the longest matching mount point wins, so nested mounts
/// resolve to their own entry). `/proc/mounts` escapes spaces as `\040` and
/// tabs as `\011`; both are decoded before matching.
#[cfg(target_os = "linux")]
fn linux_mount_source_for_path(path: &std::path::Path) -> Option<String> {
    let mounts = std::fs::read_to_string("/proc/mounts").ok()?;
    linux_mount_source_from_proc(path, &mounts)
}

/// Identity of a network-mounted file derived from its device
/// (`/proc/self/mountinfo` exposes each mount's `major:minor`), not from the
/// path the writer was given. It therefore agrees with the directory-side
/// [`ExportDestinationIdentity::NetworkMountSource`] and still fails closed when
/// the device is no longer a mounted source.
#[cfg(any(target_os = "linux", test))]
fn linux_network_file_identity_from_mountinfo(
    major: u32,
    minor: u32,
    mountinfo: &str,
) -> Option<ExportDestinationIdentity> {
    let source = linux_mount_source_from_mountinfo(major, minor, mountinfo)?;
    Some(ExportDestinationIdentity::NetworkMountSource(source))
}

/// Pure parsing half of [`linux_mount_source_for_device`]: maps `major:minor`
/// to the source field of the matching `/proc/self/mountinfo` line. Multiple
/// entries for the same device are accepted only when they agree on the source;
/// otherwise the identity is treated as unknown and the caller fails closed.
#[cfg(any(target_os = "linux", test))]
fn linux_mount_source_from_mountinfo(major: u32, minor: u32, mountinfo: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for line in mountinfo.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let Some((entry_major, entry_minor)) = fields.get(2).and_then(|field| parse_major_minor(field)) else {
            continue;
        };
        if entry_major != major || entry_minor != minor {
            continue;
        }
        let Some(separator) = fields.iter().position(|field| *field == "-") else {
            continue;
        };
        let Some(source) = fields.get(separator + 2) else {
            continue;
        };
        let source = decode_proc_mounts_field(source);
        match found.as_deref() {
            None => found = Some(source),
            Some(existing) if existing != source => return None,
            Some(_) => {}
        }
    }
    found
}

#[cfg(any(target_os = "linux", test))]
fn parse_major_minor(field: &str) -> Option<(u32, u32)> {
    let (major, minor) = field.split_once(':')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// Pure parsing half of [`linux_mount_source_for_path`], split out so tests can
/// feed synthetic `/proc/mounts` content without a Linux filesystem.
#[cfg(any(target_os = "linux", test))]
fn linux_mount_source_from_proc(path: &std::path::Path, mounts: &str) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    for line in mounts.lines() {
        let mut fields = line.split(' ');
        let (Some(source), Some(mount_point)) = (fields.next(), fields.next()) else {
            continue;
        };
        let mount_point = decode_proc_mounts_field(mount_point);
        if source.is_empty() || mount_point.is_empty() {
            continue;
        }
        if path.starts_with(&mount_point) {
            // Count path components, not slashes: `/` and `/backup` both
            // contain one slash, so a slash count let the root entry win over
            // a first-level mount (#14018 review). `>=` keeps the later entry
            // for the same mount point, which is the visible overmount.
            let depth = std::path::Path::new(&mount_point).components().count();
            if best.as_ref().is_none_or(|(best_depth, _)| depth >= *best_depth) {
                best = Some((depth, source.to_string()));
            }
        }
    }
    best.map(|(_, source)| source)
}

/// Decodes the octal escapes (`\040` space, `\011` tab, `\012` newline,
/// `\134` backslash) that `/proc/mounts` uses inside its source and
/// mount-point fields. Works on bytes so the rest of a UTF-8 path is copied
/// verbatim.
#[cfg(any(target_os = "linux", test))]
fn decode_proc_mounts_field(field: &str) -> String {
    let bytes = field.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 3 < bytes.len() {
            let digits = &bytes[i + 1..i + 4];
            if digits.iter().all(|digit| (b'0'..=b'7').contains(digit)) {
                let value = digits.iter().fold(0u16, |acc, digit| acc * 8 + u16::from(digit - b'0'));
                if let Ok(value) = u8::try_from(value) {
                    decoded.push(value);
                    i += 4;
                    continue;
                }
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn export_destination_identity_mismatch(
    expected: Option<&ExportDestinationIdentity>,
    actual: Option<&ExportDestinationIdentity>,
) -> bool {
    expected.is_some_and(|expected| actual.is_none_or(|actual| !expected.matches(actual)))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn export_destination_identity_for_path(dir: &std::path::Path) -> Option<ExportDestinationIdentity> {
    // On Linux, network filesystems (FUSE/NFS/CIFS/SMB) get a fresh device
    // identity on every remount, so their stable identifier is the mount
    // source string from /proc/mounts instead of st_dev (#14018).
    #[cfg(target_os = "linux")]
    if let Some(f_type) = linux_f_type_for_path(dir) {
        if linux_f_type_is_network_filesystem(f_type) {
            let source = linux_mount_source_for_path(dir)?;
            return Some(ExportDestinationIdentity::NetworkMountSource(source));
        }
    }
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(dir).ok().map(|metadata| ExportDestinationIdentity::Device(metadata.dev()))
}

/// Identity of the **opened file**. On Linux this must agree with
/// [`export_destination_identity_for_path`]: network mounts are identified by
/// their mount source, local files by their device (#14018 review round 4).
#[cfg(target_os = "linux")]
fn export_destination_identity_for_file(file: &std::fs::File) -> Option<ExportDestinationIdentity> {
    use std::os::unix::fs::MetadataExt;
    let device = file.metadata().ok()?.dev();
    let f_type = linux_f_type_for_file(file)?;
    if !linux_f_type_is_network_filesystem(f_type) {
        return Some(ExportDestinationIdentity::Device(device));
    }
    let dev = device as nix::libc::dev_t;
    let major = nix::libc::major(dev);
    let minor = nix::libc::minor(dev);
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
    linux_network_file_identity_from_mountinfo(major, minor, &mountinfo)
}

#[cfg(all(unix, not(target_os = "macos"), not(target_os = "linux")))]
fn export_destination_identity_for_file(file: &std::fs::File) -> Option<ExportDestinationIdentity> {
    use std::os::unix::fs::MetadataExt;
    file.metadata().ok().map(|metadata| ExportDestinationIdentity::Device(metadata.dev()))
}

#[cfg(target_os = "macos")]
fn export_destination_identity_for_path(dir: &std::path::Path) -> Option<ExportDestinationIdentity> {
    let directory = std::fs::File::open(dir).ok()?;
    export_destination_identity_for_file(&directory)
}

#[cfg(target_os = "macos")]
fn export_destination_identity_for_file(file: &std::fs::File) -> Option<ExportDestinationIdentity> {
    macos_export_destination::persistent_volume_uuid(file).map(ExportDestinationIdentity::PersistentVolumeUuid).or_else(
        || {
            use std::os::unix::fs::MetadataExt;
            file.metadata().ok().map(|metadata| ExportDestinationIdentity::Device(metadata.dev()))
        },
    )
}

#[cfg(windows)]
fn export_destination_identity_for_path(dir: &std::path::Path) -> Option<ExportDestinationIdentity> {
    windows_export_destination::device_id_for_path(dir).map(ExportDestinationIdentity::Device)
}

#[cfg(windows)]
fn export_destination_identity_for_file(file: &std::fs::File) -> Option<ExportDestinationIdentity> {
    windows_export_destination::device_id_for_handle(file).map(ExportDestinationIdentity::Device)
}

#[cfg(not(any(unix, windows)))]
fn export_destination_identity_for_path(_dir: &std::path::Path) -> Option<ExportDestinationIdentity> {
    None
}

#[cfg(not(any(unix, windows)))]
fn export_destination_identity_for_file(_file: &std::fs::File) -> Option<ExportDestinationIdentity> {
    None
}

#[cfg(target_os = "macos")]
mod macos_export_destination {
    use std::os::fd::AsRawFd;

    #[repr(C)]
    struct VolumeUuidBuffer {
        length: u32,
        uuid: [u8; 16],
    }

    pub(super) fn persistent_volume_uuid(file: &std::fs::File) -> Option<[u8; 16]> {
        let mut attributes = nix::libc::attrlist {
            bitmapcount: nix::libc::ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr: 0,
            volattr: nix::libc::ATTR_VOL_INFO | nix::libc::ATTR_VOL_UUID,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };
        let mut buffer = VolumeUuidBuffer { length: 0, uuid: [0; 16] };
        let result = unsafe {
            nix::libc::fgetattrlist(
                file.as_raw_fd(),
                std::ptr::from_mut(&mut attributes).cast(),
                std::ptr::from_mut(&mut buffer).cast(),
                std::mem::size_of::<VolumeUuidBuffer>(),
                0,
            )
        };
        (result == 0 && buffer.length as usize >= std::mem::size_of::<VolumeUuidBuffer>() && buffer.uuid != [0; 16])
            .then_some(buffer.uuid)
    }
}

/// Windows has no stable `std` API for a directory or file's volume identity
/// (`MetadataExt::volume_serial_number` is still gated behind the unstable
/// `windows_by_handle` feature), so this queries `dwVolumeSerialNumber` from
/// `BY_HANDLE_FILE_INFORMATION` directly. Using the *handle* rather than
/// re-resolving the path is what makes `export_destination_identity_for_file`
/// safe to call on an already-open `File`: it reports the volume the handle
/// was actually opened against, not whatever currently sits at that path.
#[cfg(windows)]
mod windows_export_destination {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    pub(super) fn device_id_for_path(path: &Path) -> Option<u64> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let result = volume_serial_number(handle);
        unsafe { CloseHandle(handle) };
        result
    }

    pub(super) fn device_id_for_handle(file: &std::fs::File) -> Option<u64> {
        volume_serial_number(file.as_raw_handle() as HANDLE)
    }

    fn volume_serial_number(handle: HANDLE) -> Option<u64> {
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
        (ok != 0).then_some(info.dwVolumeSerialNumber as u64)
    }
}

pub async fn export_database_sql_core(
    state: &Arc<crate::connection::AppState>,
    request: &DatabaseExportRequest,
    on_progress: impl Fn(ExportProgress) + Sync,
) -> Result<(), String> {
    if request.selected_objects.as_ref().is_some_and(Vec::is_empty) {
        return Err("No objects are selected for export".to_string());
    }
    if request.row_limit_per_table == Some(0) {
        // A zero cap would export nothing while looking like a successful limit;
        // the dialog never sends it, so refuse it as caller error before opening
        // the destination file (#14750).
        return Err("row_limit_per_table must be a positive number of rows".to_string());
    }
    crate::query::mysql_data_charset_policy::reject_operation(
        state,
        &request.connection_id,
        crate::query::mysql_data_charset_policy::EXPORT_UNSUPPORTED,
    )
    .await?;
    let db_type = state
        .configs
        .read()
        .await
        .get(&request.connection_id)
        .map(|config| config.db_type)
        .ok_or_else(|| format!("Connection config not found: {}", request.connection_id))?;
    if request.output_compression == DatabaseExportOutputCompression::ZipByTable {
        if request.split_max_mb.is_some() {
            return Err("Choose either size-based splitting or table-based splitting".to_string());
        }
        if request.schema.trim().is_empty() && matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss) {
            return Err("Choose one schema to split SQL by table".to_string());
        }
    }
    // Keep the large export state machine on the heap. Besides making the
    // caller future small, this prevents the metadata-prefetch locals from
    // exhausting the bounded stack used by test and runtime worker threads.
    let result = if (matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss)
        && request.schema.trim().is_empty())
        || postgres_restore_cleanup_requested(db_type, request)
    {
        Box::pin(export_postgres_schemas_sql_core(state, request, db_type, &on_progress)).await
    } else {
        Box::pin(export_database_sql_core_inner(state, request, &on_progress)).await
    };
    let metadata_session_id = database_export_client_session_id(&request.export_id);
    if let Err(error) =
        state.close_metadata_session_pool(&request.connection_id, Some(&request.database), &metadata_session_id).await
    {
        log::warn!(
            "[database-export] failed to close metadata session '{}' for '{}': {error}",
            metadata_session_id,
            request.connection_id
        );
    }
    if result.as_ref().err().is_some_and(|error| error == EXPORT_CANCELLED_ERROR) {
        // Every caller (Tauri and web SSE) needs a terminal Cancelled event;
        // returning the marker as an error would leave the web EventSource
        // without a terminal event and surface cancellation as Error in Tauri.
        emit_database_export_cancelled(&on_progress, &request.export_id, String::new(), 0, 0, 0);
        Ok(())
    } else {
        result
    }
}

/// Destination directory that must exist (and stay on the same filesystem)
/// before the export file may be written there, or `None` when the file path
/// has no parent (e.g. a bare file name or the filesystem root). Shared by
/// [`create_database_export_writer`] and the all-schemas export, which
/// validates the destination up front instead of only after exporting every
/// schema to temporary files.
fn export_destination_parent_dir(file_path: &str) -> Option<&std::path::Path> {
    let parent = std::path::Path::new(file_path).parent()?;
    (!parent.as_os_str().is_empty()).then_some(parent)
}

/// Name recorded inside `manifest.json` as the logical "source file" the
/// split parts represent, e.g. `mydb.zip` -> `mydb.sql`. When splitting is
/// disabled this is unused (the writer variant never calls it).
fn export_source_file_name(file_path: &str) -> String {
    let path = std::path::Path::new(file_path);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).unwrap_or("export");
    format!("{stem}.sql")
}

tokio::task_local! {
    static TRACKED_BACKUP_DESTINATION: (std::path::PathBuf, Arc<std::sync::atomic::AtomicBool>);
}

/// Tracks successful create_new separately from preparation errors and path collisions.
pub(crate) async fn track_backup_destination<F: std::future::Future>(
    path: std::path::PathBuf,
    created: Arc<std::sync::atomic::AtomicBool>,
    operation: F,
) -> F::Output {
    TRACKED_BACKUP_DESTINATION.scope((path, created), operation).await
}

async fn create_database_export_writer(
    state: &Arc<crate::connection::AppState>,
    request: &DatabaseExportRequest,
) -> Result<DatabaseExportWriter, String> {
    let mut expected_destination_identity = None;
    if let Some(parent) = export_destination_parent_dir(&request.file_path) {
        expected_destination_identity = ensure_export_destination_dir(state, parent).await?;
    }
    let zip_path = std::path::Path::new(&request.file_path);
    let zip_writer = if request.output_compression == DatabaseExportOutputCompression::ZipByTable {
        Some(crate::export_split_zip::SplitZipExportWriter::create_by_table(zip_path, request.prevent_overwrite)?)
    } else if let Some(max_mb) = request.split_max_mb {
        let stem = zip_path.file_stem().and_then(|stem| stem.to_str()).unwrap_or("export");
        Some(crate::export_split_zip::SplitZipExportWriter::create_with_overwrite(
            zip_path,
            max_mb,
            stem,
            "sql",
            request.prevent_overwrite,
        )?)
    } else {
        None
    };
    if let Some(writer) = zip_writer {
        let opened_destination_identity =
            std::fs::File::open(&request.file_path).ok().as_ref().and_then(export_destination_identity_for_file);
        if export_destination_identity_mismatch(
            expected_destination_identity.as_ref(),
            opened_destination_identity.as_ref(),
        ) {
            let _ = std::fs::remove_file(&request.file_path);
            return Err(format!(
                "Backup destination for {} changed while opening the output file -- the directory now \
                 resolves to a different filesystem than the one just verified. If a removable or network \
                 drive was disconnected and reconnected, retry the backup.",
                request.file_path
            ));
        }
        return Ok(DatabaseExportWriter::SplitZip(Box::new(writer)));
    }
    // Reject unsupported connections before the destination is created or truncated.
    let nb3_database_type = if request.output_compression == DatabaseExportOutputCompression::Nb3 {
        let db_type = state
            .configs
            .read()
            .await
            .get(&request.connection_id)
            .map(|config| config.db_type)
            .ok_or_else(|| format!("Connection config not found: {}", request.connection_id))?;
        crate::navicat_nb3::ensure_supported_database_type(db_type)?;
        Some(db_type)
    } else {
        None
    };
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(!request.prevent_overwrite)
        .create_new(request.prevent_overwrite)
        .open(&request.file_path)
        .map_err(|error| {
            if request.prevent_overwrite && error.kind() == std::io::ErrorKind::AlreadyExists {
                format!("Backup file already exists: {}", request.file_path)
            } else {
                format!("Failed to write file: {error}")
            }
        })?;
    // The directory check above and this file open are separate
    // operations: the mount can disappear and be replaced by something else
    // at the same path in between. Re-check the identity of the handle we
    // actually opened, not just the path, and refuse to keep a backup that
    // landed on the wrong filesystem. See #6327.
    if request.prevent_overwrite {
        let _ = TRACKED_BACKUP_DESTINATION.try_with(|(path, created)| {
            if path == std::path::Path::new(&request.file_path) {
                created.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        });
    }
    let opened_destination_identity = export_destination_identity_for_file(&file);
    if export_destination_identity_mismatch(
        expected_destination_identity.as_ref(),
        opened_destination_identity.as_ref(),
    ) {
        drop(file);
        let _ = std::fs::remove_file(&request.file_path);
        return Err(format!(
            "Backup destination for {} changed while opening the output file -- the directory now \
             resolves to a different filesystem than the one just verified. If a removable or network \
             drive was disconnected and reconnected, retry the backup.",
            request.file_path
        ));
    }
    Ok(match request.output_compression {
        DatabaseExportOutputCompression::None => DatabaseExportWriter::Plain(BufWriter::new(file)),
        DatabaseExportOutputCompression::ZipByTable => unreachable!("ZIP was opened above"),
        DatabaseExportOutputCompression::Gzip => {
            DatabaseExportWriter::Gzip(Box::new(GzEncoder::new(BufWriter::new(file), Compression::default())))
        }
        DatabaseExportOutputCompression::Nb3 => {
            let db_type = nb3_database_type.expect("Navicat backup database type is validated before opening");
            let writer = crate::navicat_nb3::Nb3ExportWriter::new(
                file,
                export_destination_parent_dir(&request.file_path),
                db_type,
                &request.database,
                &request.schema,
            )
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&request.file_path);
            })?;
            DatabaseExportWriter::Nb3(Box::new(writer))
        }
    })
}

// Phase records are created at the existing emission boundaries, never reconstructed
// by parsing SQL. Table data stays in the pre-view spool; only view identities and
// byte ranges are retained in memory across schemas.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PostgresExportRelation {
    schema: String,
    name: String,
}

impl PostgresExportRelation {
    fn qualified(&self) -> String {
        crate::transfer::qualified_table(&self.name, &self.schema, &DatabaseType::Postgres, None)
    }
}

struct PostgresExportView {
    relation: PostgresExportRelation,
    kind: ObjectSourceKind,
    offset: u64,
    length: u64,
}

struct PostgresSchemaExportPhases {
    tail_path: std::path::PathBuf,
    view_path: std::path::PathBuf,
    view_spool: Option<BufWriter<std::fs::File>>,
    view_bytes: u64,
    views: Vec<PostgresExportView>,
    table_structures: Vec<PostgresExportRelation>,
}

impl PostgresSchemaExportPhases {
    fn new(directory: &std::path::Path, schema_index: usize) -> Result<Self, String> {
        let view_path = directory.join(format!("schema-{schema_index}-views.sql"));
        let view_spool =
            BufWriter::new(std::fs::File::create(&view_path).map_err(|e| format!("Failed to create view spool: {e}"))?);
        Ok(Self {
            tail_path: directory.join(format!("schema-{schema_index}-tail.sql")),
            view_path,
            view_spool: Some(view_spool),
            view_bytes: 0,
            views: Vec::new(),
            table_structures: Vec::new(),
        })
    }

    fn push_view(&mut self, schema: &str, view: &crate::types::TableInfo, source: &str) -> Result<(), String> {
        let sql = format!("{source}\n");
        self.view_spool
            .as_mut()
            .expect("collecting view spool")
            .write_all(sql.as_bytes())
            .map_err(|e| format!("Failed to write view spool: {e}"))?;
        self.views.push(PostgresExportView {
            relation: PostgresExportRelation { schema: schema.to_string(), name: view.name.clone() },
            kind: if view.table_type.contains("MATERIALIZED") {
                ObjectSourceKind::MaterializedView
            } else {
                ObjectSourceKind::View
            },
            offset: self.view_bytes,
            length: sql.len() as u64,
        });
        self.view_bytes += sql.len() as u64;
        Ok(())
    }
}

const POSTGRES_ALL_SCHEMA_VIEW_DEPENDENCIES_SQL: &str =
    "SELECT DISTINCT src_ns.nspname, src.relname, tgt_ns.nspname, tgt.relname \
     FROM pg_catalog.pg_depend dep \
     JOIN pg_catalog.pg_rewrite rewrite ON rewrite.oid = dep.objid \
     JOIN pg_catalog.pg_class src ON src.oid = rewrite.ev_class \
     JOIN pg_catalog.pg_namespace src_ns ON src_ns.oid = src.relnamespace \
     JOIN pg_catalog.pg_class tgt ON tgt.oid = dep.refobjid \
     JOIN pg_catalog.pg_namespace tgt_ns ON tgt_ns.oid = tgt.relnamespace \
     WHERE dep.classid = 'pg_catalog.pg_rewrite'::regclass \
       AND dep.refclassid = 'pg_catalog.pg_class'::regclass \
       AND src.relkind IN ('v', 'm') \
       AND src.oid <> tgt.oid \
       AND src_ns.nspname = ANY($1) \
       AND tgt_ns.nspname = ANY($1) \
     ORDER BY 1, 2, 3, 4";

type PostgresExportViewDependency = (PostgresExportRelation, PostgresExportRelation);

async fn list_postgres_all_schema_view_dependencies(
    state: &crate::connection::AppState,
    request: &DatabaseExportRequest,
    schemas: &[String],
) -> Result<Vec<PostgresExportViewDependency>, String> {
    let client_session_id = database_export_client_session_id(&request.export_id);
    let pool_key = state
        .get_or_create_pool_for_session(&request.connection_id, Some(&request.database), Some(&client_session_id))
        .await?;
    let pool = match state.pool_handle(&pool_key).await {
        Some(crate::connection::PoolKind::Postgres(pool)) => pool,
        _ => return Err("PostgreSQL view dependency lookup requires a PostgreSQL pool".to_string()),
    };
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let client = crate::db::postgres::PostgresTextClient::new(&client);
    let rows = client
        .query(POSTGRES_ALL_SCHEMA_VIEW_DEPENDENCIES_SQL, &[&schemas])
        .await
        .map_err(crate::db::postgres::pg_error_to_string_plain)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            (
                PostgresExportRelation { schema: row.get(0), name: row.get(1) },
                PostgresExportRelation { schema: row.get(2), name: row.get(3) },
            )
        })
        .collect())
}

fn sort_postgres_all_schema_views(
    views: &[PostgresExportRelation],
    dependencies: &[PostgresExportViewDependency],
) -> Result<Vec<usize>, String> {
    let indices: HashMap<_, _> = views.iter().enumerate().map(|(index, relation)| (relation, index)).collect();
    if indices.len() != views.len() {
        return Err("Duplicate PostgreSQL view identities in export".to_string());
    }
    // Assigned IDs are lossless even for identifiers containing dots/quotes. Only
    // actually exported views are nodes; tables are ready and omitted objects stay omitted.
    let names: Vec<_> = (0..views.len()).map(|index| index.to_string()).collect();
    let mut edges: Vec<_> = dependencies
        .iter()
        .filter_map(|(dependent, dependency)| {
            let child = *indices.get(dependent)?;
            let parent = *indices.get(dependency)?;
            (child != parent).then_some((child, parent))
        })
        .collect();
    edges.sort_unstable();
    edges.dedup();
    let named_edges: Vec<_> =
        edges.iter().map(|(child, parent)| (names[*child].clone(), names[*parent].clone())).collect();
    let order = crate::transfer::sort_table_names_by_dependencies(&names, &named_edges, true);
    let order: Vec<usize> = order.iter().map(|name| name.parse().expect("assigned numeric view ID")).collect();
    let mut positions = vec![0; views.len()];
    for (position, index) in order.iter().enumerate() {
        positions[*index] = position;
    }
    // The shared sorter deliberately appends cycle leftovers. Do not silently
    // present that fallback as a valid dependency order for an executable dump.
    if edges.iter().any(|(child, parent)| positions[*parent] >= positions[*child]) {
        return Err("Cannot order exported PostgreSQL views: cyclic dependencies".to_string());
    }
    Ok(order)
}

/// Preserve the old schema-block layout unless it already places an included
/// referenced relation after its dependent view. Otherwise moving every routine
/// to the tail would break valid earlier-schema function -> later table/view cases.
fn postgres_export_requires_global_view_phase(
    schemas: &[String],
    views: &[PostgresExportRelation],
    table_structures: &[PostgresExportRelation],
    dependencies: &[PostgresExportViewDependency],
) -> bool {
    let schema_positions: HashMap<_, _> = schemas.iter().enumerate().map(|(index, schema)| (schema, index)).collect();
    let selected_views: HashSet<_> = views.iter().collect();
    let included_relations: HashSet<_> = views.iter().chain(table_structures).collect();
    dependencies.iter().any(|(dependent, dependency)| {
        selected_views.contains(dependent)
            && included_relations.contains(dependency)
            && matches!((schema_positions.get(&dependent.schema), schema_positions.get(&dependency.schema)),
                (Some(child), Some(parent)) if parent > child)
    })
}

enum PostgresExportPhase<'a> {
    Schema(&'a str, &'a str),
    View(&'a PostgresSchemaExportPhases, &'a PostgresExportView),
    Tail(&'a std::path::Path),
}

fn postgres_view_order_or_fallback<W: Write>(
    order: Result<Vec<usize>, String>,
    view_count: usize,
    file: &mut W,
    fail_on_error: bool,
    errors: &mut LenientExportErrors,
) -> Result<Vec<usize>, String> {
    match order {
        Ok(order) => Ok(order),
        Err(error) if error == EXPORT_CANCELLED_ERROR => Err(error),
        Err(error) => {
            // Match the single-schema lenient policy: discovery order is a
            // fallback, visibly annotated and counted, not a valid topology.
            record_export_error(
                file,
                fail_on_error,
                format!("resolving global view dependency order: {error}"),
                errors,
            )?;
            Ok((0..view_count).collect())
        }
    }
}

fn copy_postgres_export_phase<W: Write>(
    source: &mut dyn BufRead,
    destination: &mut W,
    export_id: &str,
) -> Result<(), String> {
    copy_postgres_export_phase_with_parts(source, destination, export_id, |_, _| {})
}

fn copy_postgres_export_phase_with_parts<W: Write>(
    source: &mut dyn BufRead,
    destination: &mut W,
    export_id: &str,
    mut begin_table: impl FnMut(&mut W, &str),
) -> Result<(), String> {
    let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Postgres));
    let mut chunk = String::new();
    loop {
        if is_export_cancelled_now(export_id) {
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        chunk.clear();
        if source.read_line(&mut chunk).map_err(|e| format!("Failed to read export phase: {e}"))? == 0 {
            break;
        }
        if let Some(name) = chunk.trim_end().strip_prefix(POSTGRES_EXPORT_NAMED_TABLE_MARKER) {
            let name = serde_json::from_str::<String>(name)
                .map_err(|error| format!("Invalid named table boundary in export phase: {error}"))?;
            begin_table(destination, &name);
            continue;
        }
        if chunk.trim() == DATABASE_EXPORT_TABLE_BOUNDARY_MARKER {
            destination.write_all(b"\n").map_err(|e| format!("Failed to write export phase: {e}"))?;
            continue;
        }
        for statement in splitter.push_chunk(&chunk) {
            if is_export_cancelled_now(export_id) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            // Keep statement boundaries intact for split/compressed writers. This
            // parses existing SQL solely for output units, not to recover phases.
            writeln!(destination, "{statement};").map_err(|e| format!("Failed to write export phase: {e}"))?;
        }
    }
    for statement in splitter.finish() {
        if is_export_cancelled_now(export_id) {
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        writeln!(destination, "{statement};").map_err(|e| format!("Failed to write export phase: {e}"))?;
    }
    Ok(())
}

fn postgres_export_schema_names(schemas: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    schemas
        .into_iter()
        .map(|schema| schema.trim().to_string())
        .filter(|schema| !schema.is_empty() && schema != "information_schema" && !schema.starts_with("pg_"))
        .filter(|schema| seen.insert(schema.clone()))
        .collect()
}

fn postgres_create_schema_sql(schema: &str, db_type: &DatabaseType, identifier_quote: Option<&str>) -> String {
    format!("CREATE SCHEMA IF NOT EXISTS {};", quote_identifier_with_explicit_quote(schema, db_type, identifier_quote))
}

fn write_postgres_export_schemas(
    file: &mut impl Write,
    request: &DatabaseExportRequest,
    schemas: &[String],
    db_type: DatabaseType,
    identifier_quote: Option<&str>,
) -> std::io::Result<()> {
    if request.schema.trim().is_empty() {
        writeln!(file, "-- PostgreSQL schemas: {}", schemas.join(", "))?;
        for schema_name in schemas {
            writeln!(file, "{}", postgres_create_schema_sql(schema_name, &db_type, identifier_quote))?;
        }
    } else if db_type == DatabaseType::Postgres
        && identifier_quote.is_none()
        && (request.include_structure || request.include_objects)
        && request.output_compression != DatabaseExportOutputCompression::Nb3
    {
        // 按模式备份的 SQL 可单独恢复。已有模式时绕过数据库级 CREATE 权限检查。
        let body = format!(
            "BEGIN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = {}) THEN {} END IF; END;",
            quote_postgres_string_literal(&request.schema),
            postgres_create_schema_sql(&request.schema, &db_type, identifier_quote),
        );
        writeln!(file, "DO {};", quote_postgres_string_literal(&body))?;
    }
    Ok(())
}

fn combine_schema_sql_export<W: Write>(source: &mut dyn BufRead, destination: &mut W) -> std::io::Result<()> {
    let mut splitter = SqlStatementSplitter::with_options(SqlParsingOptions::for_database_type(DatabaseType::Postgres));
    let mut chunk = String::new();
    loop {
        chunk.clear();
        let bytes_read = source.read_line(&mut chunk)?;
        if bytes_read == 0 {
            break;
        }
        if chunk.trim() == DATABASE_EXPORT_TABLE_BOUNDARY_MARKER {
            destination.write_all(b"\n")?;
            continue;
        }
        for statement in splitter.push_chunk(&chunk) {
            destination.write_all(format!("{statement};\n").as_bytes())?;
        }
    }
    for statement in splitter.finish() {
        destination.write_all(format!("{statement};\n").as_bytes())?;
    }
    Ok(())
}

fn postgres_restore_cleanup_requested(db_type: DatabaseType, request: &DatabaseExportRequest) -> bool {
    db_type == DatabaseType::Postgres && request.include_structure && request.drop_table_if_exists
}

async fn export_postgres_schemas_sql_core(
    state: &Arc<crate::connection::AppState>,
    request: &DatabaseExportRequest,
    db_type: DatabaseType,
    on_progress: impl Fn(ExportProgress) + Sync,
) -> Result<(), String> {
    let all_schemas = request.schema.trim().is_empty();
    let restore_cleanup = postgres_restore_cleanup_requested(db_type, request);
    let collect_phases = db_type == DatabaseType::Postgres && (request.include_objects || restore_cleanup);
    let schemas = if all_schemas {
        postgres_export_schema_names(
            crate::schema::list_schemas_core(state, &request.connection_id, &request.database).await?,
        )
    } else {
        vec![request.schema.clone()]
    };
    if schemas.is_empty() {
        return Err(format!("No exportable schemas found in database '{}'.", request.database));
    }

    // Validate the destination before exporting every schema to temporary
    // files: the writer below only runs after the loop, which for large
    // databases can be hours away, and a missing or unwritable destination
    // must fail fast instead. This is an early fail, not a replacement -- the
    // writer still performs its own checks when it opens the output file.
    if let Some(parent) = export_destination_parent_dir(&request.file_path) {
        ensure_export_destination_dir(state, parent).await?;
    }

    let temp_dir =
        tempfile::tempdir().map_err(|error| format!("Failed to create temporary export directory: {error}"))?;
    let result = async {
        let mut schema_outputs = Vec::with_capacity(schemas.len());
        let mut database_quote = None;
        let mut citus_distributions = None;
        let mut type_export = PostgresTypeExport { schemas: schemas.clone(), ..Default::default() };
        let mut rows_exported = 0_u64;
        let mut error_count = 0_u64;
        let mut error_summary = None;

        for (schema_index, schema_name) in schemas.iter().enumerate() {
            let mut schema_request = request.clone();
            schema_request.schema = schema_name.clone();
            schema_request.file_path = temp_dir.path().join(format!("schema-{schema_index}.sql")).display().to_string();
            schema_request.output_compression = DatabaseExportOutputCompression::None;
            schema_request.split_max_mb = None;

            let terminal = Arc::new(std::sync::Mutex::new(None::<ExportProgress>));
            let terminal_for_callback = terminal.clone();
            let schema_name_for_callback = schema_name.clone();
            let completed_rows = rows_exported;
            let child_progress = |mut progress: ExportProgress| {
                if matches!(progress.status, ExportStatus::Done | ExportStatus::Cancelled) {
                    *terminal_for_callback.lock().expect("export terminal mutex poisoned") = Some(progress);
                    return;
                }
                progress.export_id = request.export_id.clone();
                progress.current_object = if progress.current_object.is_empty() {
                    schema_name_for_callback.clone()
                } else {
                    format!("{schema_name_for_callback}: {}", progress.current_object)
                };
                progress.rows_exported = completed_rows.saturating_add(progress.rows_exported);
                on_progress(progress);
            };

            let mut phases = if collect_phases {
                Some(PostgresSchemaExportPhases::new(temp_dir.path(), schema_index)?)
            } else {
                None
            };
            type_export.last_schema = schema_index + 1 == schemas.len();
            Box::pin(export_database_sql_core_inner_with_phases(
                state,
                &schema_request,
                child_progress,
                phases.as_mut(),
                true,
                &mut database_quote,
                &mut citus_distributions,
                &mut type_export,
            ))
            .await?;
            let terminal = terminal.lock().expect("export terminal mutex poisoned").clone();
            if terminal.as_ref().is_some_and(|progress| matches!(progress.status, ExportStatus::Cancelled)) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            if let Some(progress) = terminal {
                rows_exported = rows_exported.saturating_add(progress.rows_exported);
                error_count = error_count.saturating_add(progress.error_count);
                // Aggregate lenient failure summaries across schemas; keeping
                // only the first schema's summary would understate the errors
                // behind an error_count that accumulates over all schemas.
                if let Some(summary) = progress.error_summary {
                    error_summary = Some(match error_summary.take() {
                        Some(existing) => format!("{existing}; {summary}"),
                        None => summary,
                    });
                }
            }
            schema_outputs.push((schema_name.clone(), schema_request.file_path, phases));
        }

        let view_records: Vec<_> = schema_outputs
            .iter()
            .filter_map(|(_, _, phases)| phases.as_ref())
            .flat_map(|phases| phases.views.iter().map(move |view| (phases, view)))
            .collect();
        let view_relations: Vec<_> = view_records.iter().map(|(_, view)| view.relation.clone()).collect();
        let table_structures: Vec<_> = schema_outputs
            .iter()
            .filter_map(|(_, _, phases)| phases.as_ref())
            .flat_map(|phases| phases.table_structures.iter().cloned())
            .collect();
        let cleanup_sql = if restore_cleanup {
            let tables: Vec<_> = table_structures.iter().map(PostgresExportRelation::qualified).collect();
            let mut seeds = tables.clone();
            seeds.extend(
                view_records
                    .iter()
                    .filter(|(_, view)| matches!(view.kind, ObjectSourceKind::MaterializedView))
                    .map(|(_, view)| view.relation.qualified()),
            );
            let dependents = if seeds.is_empty() || view_records.is_empty() {
                HashSet::new()
            } else {
                await_export_operation(
                    &request.export_id,
                    Box::pin(list_postgres_export_dependent_views(state, request, &seeds)),
                )
                .await?
            };
            let views: Vec<_> = view_records
                .iter()
                .map(|(_, view)| {
                    let materialized = matches!(view.kind, ObjectSourceKind::MaterializedView);
                    let replace = materialized || dependents.contains(&view.relation);
                    (view.relation.qualified(), materialized, replace)
                })
                .collect();
            postgres_restore_cleanup_sql(&tables, &views)
        } else {
            None
        };
        // Even one view may read a table in a later schema. Data-only/omitted
        // relations are absent from table_structures and cannot trigger reordering.
        let dependencies = if !view_records.is_empty() && schemas.len() > 1 {
            await_export_operation(
                &request.export_id,
                Box::pin(list_postgres_all_schema_view_dependencies(state, request, &schemas)),
            )
            .await
        } else {
            Ok(Vec::new())
        };
        let requires_global_phase = dependencies.as_ref().is_ok_and(|dependencies| {
            postgres_export_requires_global_view_phase(&schemas, &view_relations, &table_structures, dependencies)
        });
        let view_order =
            dependencies.and_then(|dependencies| sort_postgres_all_schema_views(&view_relations, &dependencies));
        // Unknown/invalid metadata in lenient mode must not introduce a new
        // reordering. Each schema's collected views already have the old local sort.
        let use_global_phase = requires_global_phase && view_order.is_ok();
        if is_export_cancelled_now(&request.export_id) {
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        if let Err(error) = &view_order {
            if error == EXPORT_CANCELLED_ERROR || request.fail_on_error {
                return Err(error.clone());
            }
        }
        let mut file = create_database_export_writer(state, request).await?;
        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        writeln!(file, "-- Database export: {}", request.database).map_err(|e| format!("Failed to write file: {e}"))?;
        writeln!(file, "-- Date: {timestamp}").map_err(|e| format!("Failed to write file: {e}"))?;
        writeln!(file, "-- Generated by DBX").map_err(|e| format!("Failed to write file: {e}"))?;
        write_postgres_export_schemas(&mut file, request, &schemas, db_type, database_quote.as_deref())
            .map_err(|e| format!("Failed to write file: {e}"))?;
        writeln!(file).map_err(|e| format!("Failed to write file: {e}"))?;
        if let Some(sql) = cleanup_sql {
            file.write_sql_unit(sql.as_bytes()).map_err(|e| format!("Failed to write PostgreSQL cleanup: {e}"))?;
        }

        let mut ordering_errors = LenientExportErrors::default();
        let order = postgres_view_order_or_fallback(
            view_order,
            view_records.len(),
            &mut file,
            request.fail_on_error,
            &mut ordering_errors,
        )?;
        error_count += ordering_errors.count as u64;
        if let Some(message) = ordering_errors.first {
            error_summary = Some(match error_summary.take() {
                Some(existing) => format!("{existing}; {message}"),
                None => message,
            });
        }
        let mut output_phases = Vec::new();
        for (schema_name, path, phases) in &schema_outputs {
            output_phases.push(PostgresExportPhase::Schema(schema_name, path));
            if !use_global_phase {
                if let Some(phases) = phases {
                    output_phases.extend(phases.views.iter().map(|view| PostgresExportPhase::View(phases, view)));
                    output_phases.push(PostgresExportPhase::Tail(&phases.tail_path));
                }
            }
        }
        if use_global_phase {
            output_phases.extend(order.iter().map(|index| {
                let (phases, view) = view_records[*index];
                PostgresExportPhase::View(phases, view)
            }));
            output_phases.extend(schema_outputs.iter().filter_map(|(_, _, phases)| {
                phases.as_ref().map(|phases| PostgresExportPhase::Tail(phases.tail_path.as_path()))
            }));
        }
        let mut view_position = 0;
        for phase in output_phases {
            if is_export_cancelled_now(&request.export_id) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            match phase {
                PostgresExportPhase::Schema(schema_name, path) => {
                    writeln!(file, "-- Schema export: {schema_name}")
                        .map_err(|e| format!("Failed to write file: {e}"))?;
                    let mut source = std::io::BufReader::new(
                        std::fs::File::open(path)
                            .map_err(|e| format!("Failed to read temporary schema export: {e}"))?,
                    );
                    if collect_phases {
                        copy_postgres_export_phase_with_parts(
                            &mut source,
                            &mut file,
                            &request.export_id,
                            DatabaseExportWriter::begin_named_sql_part,
                        )?;
                        file.begin_named_sql_part("postamble");
                    } else {
                        combine_schema_sql_export(&mut source, &mut file)
                            .map_err(|e| format!("Failed to combine schema export: {e}"))?;
                    }
                    writeln!(file).map_err(|e| format!("Failed to write file: {e}"))?;
                }
                PostgresExportPhase::View(phases, view) => {
                    let kind = if matches!(view.kind, ObjectSourceKind::MaterializedView) {
                        "materialized view"
                    } else {
                        "view"
                    };
                    emit_database_export_running(
                        &on_progress,
                        &request.export_id,
                        format!("{kind}: {}.{}", view.relation.schema, view.relation.name),
                        view_position,
                        view_records.len(),
                        rows_exported,
                        false,
                    );
                    let mut source = std::fs::File::open(&phases.view_path)
                        .map_err(|e| format!("Failed to read view spool: {e}"))?;
                    source
                        .seek(std::io::SeekFrom::Start(view.offset))
                        .map_err(|e| format!("Failed to seek view spool: {e}"))?;
                    let mut source = std::io::BufReader::new(source.take(view.length));
                    copy_postgres_export_phase(&mut source, &mut file, &request.export_id)?;
                    view_position += 1;
                }
                PostgresExportPhase::Tail(path) => {
                    let mut source = std::io::BufReader::new(
                        std::fs::File::open(path).map_err(|e| format!("Failed to read export tail: {e}"))?,
                    );
                    copy_postgres_export_phase(&mut source, &mut file, &request.export_id)?;
                }
            }
        }
        if is_export_cancelled_now(&request.export_id) {
            return Err(EXPORT_CANCELLED_ERROR.to_string());
        }
        file.finish(&export_source_file_name(&request.file_path))?;
        on_progress(ExportProgress {
            export_id: request.export_id.clone(),
            current_object: request.database.clone(),
            object_index: schemas.len(),
            total_objects: schemas.len(),
            rows_exported,
            total_rows: None,
            status: ExportStatus::Done,
            error: None,
            preparing: false,
            error_count,
            error_summary,
        });
        Ok(())
    }
    .await;

    result
}

async fn export_database_sql_core_inner(
    state: &Arc<crate::connection::AppState>,
    request: &DatabaseExportRequest,
    on_progress: impl Fn(ExportProgress) + Sync,
) -> Result<(), String> {
    let mut database_quote = None;
    let mut citus_distributions = None;
    let mut type_export =
        PostgresTypeExport { schemas: vec![request.schema.clone()], last_schema: true, ..Default::default() };
    Box::pin(export_database_sql_core_inner_with_phases(
        state,
        request,
        on_progress,
        None,
        false,
        &mut database_quote,
        &mut citus_distributions,
        &mut type_export,
    ))
    .await
}

async fn database_export_identifier_quote(
    state: &crate::connection::AppState,
    connection_id: &str,
    pool_key: &str,
    db_type: &DatabaseType,
) -> Result<Option<String>, String> {
    // 金仓的兼容模式由实际导出连接决定，建连时驱动已缓存标识符引号
    if *db_type == DatabaseType::Kingbase {
        return Ok(match state.pool_handle(pool_key).await {
            Some(PoolKind::Agent(client)) => client.identifier_quote().map(str::to_owned),
            _ => None,
        });
    }
    crate::transfer::opengauss_pool_identifier_quote(state, connection_id, pool_key, db_type).await
}

#[allow(clippy::too_many_arguments)]
async fn export_database_sql_core_inner_with_phases(
    state: &Arc<crate::connection::AppState>,
    request: &DatabaseExportRequest,
    on_progress: impl Fn(ExportProgress) + Sync,
    mut phases: Option<&mut PostgresSchemaExportPhases>,
    preserve_table_boundaries: bool,
    database_quote: &mut Option<String>,
    citus_distributions: &mut Option<crate::db::postgres::CitusDistributions>,
    type_export: &mut PostgresTypeExport,
) -> Result<(), String> {
    let _snapshot_keep_alive = if let Some(snapshot_session_id) = request.snapshot_session_id.as_deref() {
        Some(crate::query::keep_manual_transaction_alive(state, snapshot_session_id).await?)
    } else {
        None
    };
    let mut lenient_errors = LenientExportErrors::default();

    // Emit immediately so the UI is never blank while we list schema metadata.
    emit_database_export_running(&on_progress, &request.export_id, "", 0, 0, 0, true);

    // 1. Get database type
    let (db_type, tree_mode, native_postgres) = state
        .configs
        .read()
        .await
        .get(&request.connection_id)
        .map(|c| (c.db_type, iotdb_export::tree_mode(c), crate::schema::is_native_postgres_config(c)))
        .ok_or_else(|| format!("Connection config not found: {}", request.connection_id))?;
    let mut tree_request;
    let request = if tree_mode && request.schema.trim().is_empty() {
        tree_request = request.clone();
        tree_request.schema = request.database.clone();
        &tree_request
    } else {
        request
    };

    // 2. Get pool
    let client_session_id = database_export_client_session_id(&request.export_id);
    let pool_key = Box::pin(state.get_or_create_pool_for_session(
        &request.connection_id,
        Some(&request.database),
        Some(&client_session_id),
    ))
    .await?;

    // All schemas in a dump use the compatibility mode of this database.
    if database_quote.is_none() {
        *database_quote = database_export_identifier_quote(state, &request.connection_id, &pool_key, &db_type).await?;
    }
    let identifier_quote = database_quote.as_deref();

    // 3. List tables
    let all_tables = Box::pin(crate::schema::list_tables_core(
        state,
        &request.connection_id,
        &request.database,
        &request.schema,
        None,
        None,
        None,
        None,
        None,
    ))
    .await?;
    // 4. Create file
    let mut file = create_database_export_writer(state, request).await?;

    let create_database_preamble = if request.include_create_database && matches!(db_type, DatabaseType::Mysql) {
        Some(mysql_database_export_preamble_for_request(state, request, &client_session_id).await)
    } else {
        None
    };

    // 5. Write header
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    writeln!(file, "-- Database export: {}", request.database).map_err(|e| format!("Failed to write file: {e}"))?;
    writeln!(file, "-- Date: {timestamp}").map_err(|e| format!("Failed to write file: {e}"))?;
    writeln!(file, "-- Generated by DBX").map_err(|e| format!("Failed to write file: {e}"))?;
    // 合并导出由外层在清理语句前写入模式，临时分片不重复输出。
    if db_type == DatabaseType::Postgres && !preserve_table_boundaries {
        write_postgres_export_schemas(
            &mut file,
            request,
            std::slice::from_ref(&request.schema),
            db_type,
            identifier_quote,
        )
        .map_err(|e| format!("Failed to write file: {e}"))?;
    }
    writeln!(file).map_err(|e| format!("Failed to write file: {e}"))?;

    // Declare the script's encoding before the first statement that can carry non-ASCII
    // text (the database name is written by the preamble right below, and table, column
    // and DEFAULT values follow).
    if matches!(db_type, DatabaseType::Mysql) {
        writeln!(file, "{MYSQL_EXPORT_CHARSET_STATEMENT}").map_err(|e| format!("Failed to write file: {e}"))?;
    }

    if let Some(preamble) = create_database_preamble {
        writeln!(file, "-- Database setup").map_err(|e| format!("Failed to write file: {e}"))?;
        writeln!(file, "{preamble}").map_err(|e| format!("Failed to write file: {e}"))?;
    }

    // 6. For MySQL: disable foreign key checks
    if matches!(db_type, DatabaseType::Mysql) {
        writeln!(file, "SET FOREIGN_KEY_CHECKS = 0;\n").map_err(|e| format!("Failed to write file: {e}"))?;
    }

    // 7. Separate tables and views
    let postgres_extension_members =
        if matches!(db_type, DatabaseType::Postgres) && (request.include_structure || request.include_objects) {
            match list_postgres_extension_members(state, &pool_key, &request.schema).await {
                Ok(members) => members,
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("reading extension members: {e}"),
                        &mut lenient_errors,
                    )?;
                    PostgresExtensionMembers::default()
                }
            }
        } else {
            PostgresExtensionMembers::default()
        };
    let mut postgres_extensions = Vec::new();
    let mut postgres_enums = Vec::new();
    let mut postgres_types = Vec::new();
    if request.include_structure && matches!(db_type, DatabaseType::Postgres) {
        let type_schemas = std::mem::take(&mut type_export.schemas);
        for schema in &type_schemas {
            match crate::schema::list_extensions_core(state, &request.connection_id, &request.database, Some(schema))
                .await
            {
                Ok(extensions) => {
                    postgres_extensions.extend(extensions.into_iter().map(|extension| PostgresExportExtension {
                        name: extension.name,
                        schema: extension.schema.unwrap_or_else(|| schema.clone()),
                    }))
                }
                Err(e) => record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("exporting extensions: {e}"),
                    &mut lenient_errors,
                )?,
            }
            match await_export_operation(
                &request.export_id,
                Box::pin(list_postgres_export_enums(state, &pool_key, schema)),
            )
            .await
            {
                Ok(enums) => postgres_enums.extend(enums),
                Err(e) if e == EXPORT_CANCELLED_ERROR => return Err(EXPORT_CANCELLED_ERROR.to_string()),
                Err(e) => record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("exporting enums: {e}"),
                    &mut lenient_errors,
                )?,
            }
        }
        if !type_schemas.is_empty() {
            match await_export_operation(
                &request.export_id,
                Box::pin(list_postgres_export_types(state, &pool_key, &type_schemas, request, identifier_quote)),
            )
            .await
            {
                Ok((types, not_valid)) => {
                    postgres_types = types;
                    type_export.not_valid = not_valid;
                }
                Err(e) if e == EXPORT_CANCELLED_ERROR => return Err(EXPORT_CANCELLED_ERROR.to_string()),
                Err(e) => record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("exporting domains and composite types: {e}"),
                    &mut lenient_errors,
                )?,
            }
        }
    }
    let all_tables = filter_export_table_infos(all_tables, &[], &request.excluded_tables)
        .into_iter()
        .filter(|table| !postgres_extension_members.relation_names.contains(&table.name))
        .collect::<Vec<_>>();
    let selection = DatabaseExportSelection::from_request(request);
    let mut tables: Vec<_> = all_tables
        .iter()
        .filter(|t| !t.table_type.contains("VIEW"))
        .filter(|t| selection.includes_relation(&t.name))
        .collect();
    let mut views: Vec<_> = all_tables
        .iter()
        .filter(|t| t.table_type.contains("VIEW"))
        .filter(|t| request.include_objects && selection.includes_relation(&t.name))
        .collect();
    if db_type == DatabaseType::Tdengine {
        // TDengine child tables are declared with `USING <stable> TAGS (...)`, so the
        // super table DDL has to be written before the DDL of its children.
        let (stables, children): (Vec<_>, Vec<_>) = tables.into_iter().partition(|table| {
            crate::tdengine_export_sql::is_tdengine_stable_table_type(Some(table.table_type.as_str()))
        });
        tables = stables.into_iter().chain(children).collect();
    }
    if request.include_objects && db_type == DatabaseType::Mysql && views.len() > 1 {
        match list_mysql_export_view_dependencies(state, &request.connection_id, &request.database, &client_session_id)
            .await
        {
            Ok(dependencies) => views = sort_export_views_by_dependencies(&views, &dependencies),
            Err(error) => {
                log::debug!(
                    "[database-export] failed to resolve MySQL view dependencies for {}: {error}",
                    request.database
                );
            }
        }
    }
    if request.include_objects && db_type == DatabaseType::Postgres && views.len() > 1 {
        match await_export_operation(
            &request.export_id,
            Box::pin(list_postgres_export_view_dependencies(state, &pool_key, &request.schema)),
        )
        .await
        {
            Ok(dependencies) => views = sort_export_views_by_dependencies(&views, &dependencies),
            Err(e) if e == EXPORT_CANCELLED_ERROR => return Err(EXPORT_CANCELLED_ERROR.to_string()),
            Err(e) => {
                record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("resolving view dependency order: {e}"),
                    &mut lenient_errors,
                )?;
            }
        }
    }
    // Table data also needs the positions of its owned sequences, but only
    // structure exports should create or alter the sequences themselves.
    let restores_data_only_sequences = request.include_data && !request.include_structure;
    let selected_sequence_names = selection.sequence_names();
    let sequence_owner_tables = if restores_data_only_sequences {
        tables.iter().map(|table| table.name.clone()).collect()
    } else if request.include_structure {
        selection.relation_names()
    } else {
        Vec::new()
    };
    let lists_table_sequences =
        (request.include_structure && exports_whole_schema(request)) || !sequence_owner_tables.is_empty();
    let lists_standalone_sequences = request.include_objects && exports_whole_schema(request);
    let lists_picked_sequences =
        request.include_objects && selected_sequence_names.as_ref().is_some_and(|names| !names.is_empty());
    let postgres_sequences = if matches!(db_type, DatabaseType::Postgres)
        && (lists_table_sequences || lists_standalone_sequences || lists_picked_sequences)
    {
        match await_export_operation(
            &request.export_id,
            Box::pin(list_postgres_export_sequences(
                state,
                &pool_key,
                &request.schema,
                &sequence_owner_tables,
                selected_sequence_names.as_ref(),
                &request.excluded_tables,
                lists_table_sequences,
                request.include_objects,
                lists_standalone_sequences,
                request.fail_on_error,
            )),
        )
        .await
        {
            Ok(sequences) => sequences,
            Err(e) if e == EXPORT_CANCELLED_ERROR => return Err(EXPORT_CANCELLED_ERROR.to_string()),
            Err(e) => {
                record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("exporting sequences: {e}"),
                    &mut lenient_errors,
                )?;
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };

    // These precede the types anyway.
    postgres_types.retain(|item| {
        !item.key.starts_with('s')
            || item.schema != request.schema
            || !postgres_sequences.iter().any(|sequence| sequence.owner_table.is_none() && sequence.name == item.name)
    });

    // Keep parent tables first for engines that restore inline foreign keys.
    // PostgreSQL cleanup is grouped separately and its foreign keys are deferred.
    if tables.len() > 1 && db_type != DatabaseType::Mysql {
        let table_names: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
        match crate::transfer::sort_tables_by_fk_dependency(
            state,
            &request.connection_id,
            &request.database,
            &request.schema,
            &table_names,
            true,
        )
        .await
        {
            Ok(sorted_names) => {
                tables.sort_by_key(|t| sorted_names.iter().position(|n| n == &t.name).unwrap_or(usize::MAX));
            }
            Err(error) if request.fail_on_error => {
                return Err(format!("Failed to resolve table dependency order: {error}"));
            }
            Err(_) => {}
        }
    }

    // 8. Discover optional schema-wide objects before calculating workload.
    let mut procedures: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut functions: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut triggers: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut events: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut standalone_sequences: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut packages: Vec<crate::types::ObjectInfo> = Vec::new();
    let mut package_bodies: Vec<crate::types::ObjectInfo> = Vec::new();
    let collects_routines = exports_database_routines(request);
    let collects_schema_wide_objects = exports_schema_wide_objects(request);
    let collects_standalone_sequences = exports_standalone_sequence_objects(request, db_type);
    let collects_packages = exports_package_objects(request, db_type);

    let collects_sundb_sequences = collects_standalone_sequences && db_type == DatabaseType::Sundb;
    if collects_sundb_sequences {
        let kinds = ["SEQUENCE".to_string()];
        match crate::schema::list_objects_core(
            state,
            &request.connection_id,
            &request.database,
            &request.schema,
            None,
            None,
            None,
            Some(&kinds),
            None,
        )
        .await
        {
            Ok(objects) => standalone_sequences = objects,
            Err(error) => record_export_error(
                &mut file,
                request.fail_on_error,
                format!("listing SUNDB sequences: {error}"),
                &mut lenient_errors,
            )?,
        }
    }

    let collects_mysql_schema_objects = collects_schema_wide_objects && exports_mysql_trigger_objects(db_type);
    if collects_routines
        || collects_mysql_schema_objects
        || (collects_standalone_sequences && !collects_sundb_sequences)
        || collects_packages
    {
        let object_types = database_export_list_object_types(
            db_type,
            collects_routines,
            collects_schema_wide_objects,
            collects_standalone_sequences && !collects_sundb_sequences,
            collects_packages,
        );
        match crate::schema::list_objects_core(
            state,
            &request.connection_id,
            &request.database,
            &request.schema,
            None,
            None,
            None,
            object_types.as_deref(),
            None,
        )
        .await
        {
            Ok(objects) => {
                for obj in &objects {
                    let ot = obj.object_type.to_uppercase();
                    if is_postgres_extension_member_routine(obj, &postgres_extension_members) {
                        continue;
                    }
                    if ot == "SEQUENCE" {
                        if collects_standalone_sequences
                            && !collects_sundb_sequences
                            && !is_oracle_identity_sequence(&obj.name)
                        {
                            standalone_sequences.push(obj.clone());
                        }
                        continue;
                    }
                    if ot == "PACKAGE" || ot == "PACKAGE_BODY" || ot == "PACKAGE BODY" {
                        if collects_packages {
                            if ot == "PACKAGE" {
                                packages.push(obj.clone())
                            } else {
                                package_bodies.push(obj.clone())
                            }
                        }
                        continue;
                    }
                    if collects_routines && ot.contains("PROCEDURE") {
                        procedures.push(obj.clone());
                    } else if collects_routines && ot.contains("FUNCTION") {
                        functions.push(obj.clone());
                    } else if collects_mysql_schema_objects && ot.contains("TRIGGER") {
                        triggers.push(obj.clone());
                    } else if collects_mysql_schema_objects && ot.contains("EVENT") {
                        events.push(obj.clone());
                    }
                }
            }
            Err(error) => {
                record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("listing database objects: {error}"),
                    &mut lenient_errors,
                )?;
            }
        }
    }

    for (kind, objects) in [
        (DatabaseExportObjectKind::Sequence, &mut standalone_sequences),
        (DatabaseExportObjectKind::Procedure, &mut procedures),
        (DatabaseExportObjectKind::Function, &mut functions),
        (DatabaseExportObjectKind::Package, &mut packages),
        (DatabaseExportObjectKind::PackageBody, &mut package_bodies),
    ] {
        objects.retain(|object| selection.includes_object(kind, object));
    }

    // A determinate total must describe the same object categories guarded by
    // the execution branches below, not every object discovered in the schema.
    let total_objects = database_export_total_objects(
        request,
        &DatabaseExportObjectCounts {
            tables: tables.len(),
            views: views.len(),
            sequences: postgres_sequences
                .iter()
                .filter(|sequence| {
                    !sequence.created_by_table && (request.include_structure || sequence.owner_table.is_none())
                })
                .count(),
            standalone_sequences: standalone_sequences.len(),
            extensions: postgres_extensions.len(),
            enums: postgres_enums.len() + postgres_types.len(),
            procedures: procedures.len(),
            functions: functions.len(),
            packages: packages.len() + package_bodies.len(),
            triggers: triggers.len(),
            events: events.len(),
        },
    );

    let mut object_index: usize = 0;
    let mut total_rows_exported = 0_u64;
    let mut deferred_postgres_indexes = Vec::new();
    let mut deferred_postgres_triggers = Vec::new();
    // Inline foreign keys collected from table DDL while writing structure,
    // emitted at the end of the file (see `extract_deferred_foreign_keys`).
    let mut deferred_foreign_keys: Vec<String> = Vec::new();
    // total_objects is known later for the write phase; preparing updates stay
    // presence-only so the UI does not show a counter that later resets.
    emit_database_export_running(&on_progress, &request.export_id, "", 0, 0, 0, true);

    let batch_size = if request.batch_size == 0 { 1000 } else { request.batch_size };

    // 预取各表的 DDL 与列元数据：逐表串行往返在多表数据库上是整库导出耗时的
    // 主要来源（每表 1-2 次网络往返 × 表数）。有界并发预取后，下方写出循环仍按
    // 原顺序消费，文件内容与逐表查询完全一致。放在写出循环之前，避免准备态与导出态来回跳。
    struct PrefetchedTableMetadata {
        ddl: Option<Result<String, String>>,
        columns: Option<Result<Vec<crate::db::ColumnInfo>, String>>,
    }
    let mut prefetched_table_metadata: Vec<Option<PrefetchedTableMetadata>> = Vec::new();
    prefetched_table_metadata.resize_with(tables.len(), || None);
    // 防护门按「实际连接池种类」放行，而非数据库类型的能力标记：只有确认底层
    // 支持并发请求的多连接池（Postgres/MySQL/ClickHouse）才启用并发预取。反例：
    // 原生 SQL Server 是 Arc<Mutex<..>> 串行客户端；Agent/外部 JDBC（含 SQL Server
    // legacy profile、PrestoSQL 等路由结果）的插件请求超时覆盖排队时间且超时会
    // 终止 sidecar；SQLite/DuckDB 等为单连接。被挡住的场景预取 Vec 保持全 None，
    // 写出循环内的 None 回退路径即原有的逐表串行直查行为。
    //
    // 这里必须检查预取**真正使用**的那个池：下面的 DDL/列元数据都带
    // `client_session_id`，走的是导出会话的元数据池，而不是基础池。PostgreSQL
    // 的会话池只有一个物理连接，若按基础池（10 连接）放行 4 路预取，每张表的
    // `pg_ddl` 还会各自并发 8 个 checkout，32 个 checkout 挤在一条连接上，队尾
    // 等待超过 checkout 超时后整张表的 DDL 就会以 "DBX metadata pool is busy;
    // please retry" 失败（issue #10018）。
    let metadata_prefetch_pool = match state
        .get_or_create_metadata_pool_for_session(
            &request.connection_id,
            Some(&request.database),
            Some(&client_session_id),
        )
        .await
    {
        Ok(metadata_pool_key) => state.pool_handle(&metadata_pool_key).await,
        // 建池失败时不预取，让写出循环的直查路径按原有方式报告错误
        Err(_) => None,
    };
    let table_ddl_dialect =
        export_table_ddl_dialect(db_type, metadata_prefetch_pool.as_ref(), identifier_quote, !functions.is_empty());
    let metadata_prefetch_capacity = metadata_prefetch_pool_capacity(metadata_prefetch_pool.as_ref());
    if let Some(PoolKind::Postgres(pool)) = metadata_prefetch_pool.as_ref() {
        if native_postgres
            && request.include_structure
            && exports_database_tables(request)
            && !tables.is_empty()
            && citus_distributions.is_none()
        {
            // Share the snapshot between all schemas, including the empty result on plain PostgreSQL.
            *citus_distributions = Some(
                match await_export_operation(
                    &request.export_id,
                    Box::pin(crate::db::postgres::list_citus_distributions(pool)),
                )
                .await
                {
                    Ok(distributions) => distributions,
                    Err(error) if error == EXPORT_CANCELLED_ERROR => return Err(error),
                    Err(error) => {
                        log::debug!("[database-export] Citus metadata unavailable: {error}");
                        Default::default()
                    }
                },
            );
        }
    }
    let citus_by_table = citus_distributions.as_ref().and_then(|distributions| distributions.get(&request.schema));
    let citus_for_table = |table: &str| citus_by_table.and_then(|distributions| distributions.get(table)).cloned();

    let separately_exported_or_excluded_tables: Option<Arc<[String]>> = (db_type == DatabaseType::Postgres
        && request.include_structure
        && !exports_whole_schema(request))
    .then(|| tables.iter().map(|table| table.name.clone()).chain(request.excluded_tables.iter().cloned()).collect());
    let concurrent_prefetch_is_safe =
        metadata_prefetch_capacity > 1 && concurrent_metadata_prefetch_allowed(metadata_prefetch_pool.as_ref());
    if concurrent_prefetch_is_safe
        && exports_database_tables(request)
        && !tables.is_empty()
        && !is_export_cancelled(&request.export_id).await
    {
        use futures::StreamExt;
        let prefetch_targets: Vec<(usize, String)> =
            tables.iter().enumerate().map(|(index, table_info)| (index, table_info.name.clone())).collect();
        let mut prefetch_stream = futures::stream::iter(prefetch_targets.into_iter().map(|(index, table_name)| {
            let client_session_id = client_session_id.clone();
            let separately_exported_or_excluded_tables = separately_exported_or_excluded_tables.clone();
            let citus_distribution = citus_for_table(&table_name);
            Box::pin(async move {
                if is_export_cancelled_now(&request.export_id) {
                    return (index, PrefetchedTableMetadata { ddl: None, columns: None });
                }
                let ddl = if request.include_structure {
                    Some(
                        await_export_operation(
                            &request.export_id,
                            Box::pin(get_export_table_ddl_isolated(
                                state.clone(),
                                request.connection_id.clone(),
                                request.database.clone(),
                                request.schema.clone(),
                                table_name.clone(),
                                client_session_id.clone(),
                                separately_exported_or_excluded_tables,
                                citus_distribution,
                            )),
                        )
                        .await,
                    )
                } else {
                    None
                };
                if is_export_cancelled_now(&request.export_id) {
                    return (index, PrefetchedTableMetadata { ddl, columns: None });
                }
                let columns = if request.include_data {
                    Some(
                        await_export_operation(
                            &request.export_id,
                            Box::pin(get_export_table_columns_isolated(
                                state.clone(),
                                request.connection_id.clone(),
                                request.database.clone(),
                                request.schema.clone(),
                                table_name.clone(),
                                client_session_id.clone(),
                            )),
                        )
                        .await,
                    )
                } else {
                    None
                };
                (index, PrefetchedTableMetadata { ddl, columns })
            })
        }))
        .buffer_unordered(metadata_prefetch_concurrency(db_type, metadata_prefetch_capacity));
        while let Some((index, metadata)) = prefetch_stream.next().await {
            if metadata
                .ddl
                .as_ref()
                .is_some_and(|result| result.as_ref().err().is_some_and(|error| error == EXPORT_CANCELLED_ERROR))
                || metadata
                    .columns
                    .as_ref()
                    .is_some_and(|result| result.as_ref().err().is_some_and(|error| error == EXPORT_CANCELLED_ERROR))
            {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            prefetched_table_metadata[index] = Some(metadata);
            if let Some(table_info) = tables.get(index) {
                // Presence-only updates: no prepare counter that later resets to 0/N.
                emit_database_export_running(
                    &on_progress,
                    &request.export_id,
                    table_info.name.clone(),
                    0,
                    0,
                    total_rows_exported,
                    true,
                );
            }
            // 取消后不再调度新的预取任务（已在途的任务随 stream 释放而中止），
            // 写出循环入口的取消检查负责最终收尾
            if is_export_cancelled_now(&request.export_id) {
                break;
            }
        }
    }

    for extension in &postgres_extensions {
        if is_export_cancelled(&request.export_id).await {
            return Err("Export cancelled".to_string());
        }
        emit_database_export_running(
            &on_progress,
            &request.export_id,
            extension.name.clone(),
            object_index,
            total_objects,
            total_rows_exported,
            false,
        );
        writeln!(file, "{}\n", generate_postgres_extension_ddl(extension))
            .map_err(|e| format!("Failed to write file: {e}"))?;
        object_index += 1;
    }

    for enum_type in &postgres_enums {
        if is_export_cancelled(&request.export_id).await {
            return Err("Export cancelled".to_string());
        }
        emit_database_export_running(
            &on_progress,
            &request.export_id,
            enum_type.name.clone(),
            object_index,
            total_objects,
            total_rows_exported,
            false,
        );
        let enum_ddl = generate_postgres_enum_ddl(enum_type);
        writeln!(file, "{}\n", crate::transfer::opengauss::quote_postgres_ddl(&enum_ddl, identifier_quote))
            .map_err(|e| format!("Failed to write file: {e}"))?;
        object_index += 1;
    }

    for sequence in postgres_sequences.iter().filter(|sequence| sequence.owner_table.is_none()) {
        if is_export_cancelled(&request.export_id).await {
            return Err("Export cancelled".to_string());
        }

        emit_database_export_running(
            &on_progress,
            &request.export_id,
            sequence.name.clone(),
            object_index,
            total_objects,
            total_rows_exported,
            false,
        );

        let seq_ddl = generate_postgres_sequence_create_ddl(sequence, &request.schema);
        writeln!(file, "{};\n", crate::transfer::opengauss::quote_postgres_ddl(&seq_ddl, identifier_quote))
            .map_err(|e| format!("Failed to write file: {e}"))?;
        object_index += 1;
    }

    for sequence in &standalone_sequences {
        if is_export_cancelled(&request.export_id).await {
            return Err("Export cancelled".to_string());
        }

        emit_database_export_running(
            &on_progress,
            &request.export_id,
            sequence.name.clone(),
            object_index,
            total_objects,
            total_rows_exported,
            false,
        );

        match crate::schema::get_object_source_core(
            state,
            &request.connection_id,
            &request.database,
            &request.schema,
            &sequence.name,
            crate::db::ObjectSourceKind::Sequence,
            None,
            None,
        )
        .await
        {
            Ok(obj_source) => {
                let source = build_database_export_object_source_sql_with_quote(
                    db_type,
                    &ObjectSourceKind::Sequence,
                    &sequence.name,
                    &obj_source.source,
                    &request.schema,
                    request.drop_table_if_exists,
                    identifier_quote,
                );
                if !source.is_empty() {
                    writeln!(file, "{source}\n").map_err(|e| format!("Failed to write file: {e}"))?;
                }
            }
            Err(e) => {
                record_export_error(
                    &mut file,
                    request.fail_on_error,
                    format!("exporting sequence {}: {e}", sequence.name),
                    &mut lenient_errors,
                )?;
            }
        }
        object_index += 1;
    }

    // After the enums and sequences they can refer to, before the tables that use them.
    for exported_type in &postgres_types {
        if is_export_cancelled(&request.export_id).await {
            return Err("Export cancelled".to_string());
        }
        emit_database_export_running(
            &on_progress,
            &request.export_id,
            exported_type.name.clone(),
            object_index,
            total_objects,
            total_rows_exported,
            false,
        );
        writeln!(file, "{}\n", exported_type.ddl).map_err(|e| format!("Failed to write file: {e}"))?;
        object_index += 1;
    }

    for (table_index, table_info) in tables.iter().enumerate().filter(|_| exports_database_tables(request)) {
        if table_index > 0 {
            if preserve_table_boundaries && phases.is_none() {
                writeln!(file, "{DATABASE_EXPORT_TABLE_BOUNDARY_MARKER}")
                    .map_err(|e| format!("Failed to write file: {e}"))?;
            }
            writeln!(file).map_err(|e| format!("Failed to write file: {e}"))?;
        }

        // Check cancellation
        if is_export_cancelled(&request.export_id).await {
            emit_database_export_cancelled(
                &on_progress,
                &request.export_id,
                table_info.name.clone(),
                object_index,
                total_objects,
                total_rows_exported,
            );
            return Ok(());
        }

        let table_name = &table_info.name;
        if preserve_table_boundaries && phases.is_some() {
            let encoded_name = serde_json::to_string(table_name).map_err(|error| error.to_string())?;
            writeln!(file, "{POSTGRES_EXPORT_NAMED_TABLE_MARKER}{encoded_name}")
                .map_err(|error| format!("Failed to write table boundary: {error}"))?;
        }
        file.begin_named_sql_part(table_name);

        // Emit Running progress
        on_progress(ExportProgress {
            export_id: request.export_id.clone(),
            current_object: table_name.clone(),
            object_index,
            total_objects,
            rows_exported: total_rows_exported,
            total_rows: None,
            status: ExportStatus::Running,
            error: None,
            preparing: false,
            error_count: 0,
            error_summary: None,
        });

        let mut table_ddl_text: Option<String> = None;

        // Export structure
        if request.include_structure {
            // IoTDB supplies its own dialect-specific delete preamble with the DDL.
            if request.drop_table_if_exists && !matches!(db_type, DatabaseType::Postgres | DatabaseType::Iotdb) {
                writeln!(file, "{}", drop_table_if_exists_sql(table_name, &request.schema, &db_type, identifier_quote))
                    .map_err(|e| format!("Failed to write file: {e}"))?;
            }
            for sequence in postgres_sequences.iter().filter(|sequence| {
                !sequence.created_by_table && sequence.owner_table.as_deref() == Some(table_name.as_str())
            }) {
                on_progress(ExportProgress {
                    export_id: request.export_id.clone(),
                    current_object: sequence.name.clone(),
                    object_index,
                    total_objects,
                    rows_exported: total_rows_exported,
                    total_rows: None,
                    status: ExportStatus::Running,
                    error: None,
                    preparing: false,
                    error_count: 0,
                    error_summary: None,
                });

                let seq_ddl = generate_postgres_sequence_create_ddl(sequence, &request.schema);
                writeln!(file, "{};", crate::transfer::opengauss::quote_postgres_ddl(&seq_ddl, identifier_quote))
                    .map_err(|e| format!("Failed to write file: {e}"))?;
                object_index += 1;
            }
            let ddl_result = match prefetched_table_metadata
                .get_mut(table_index)
                .and_then(|m| m.as_mut())
                .and_then(|m| m.ddl.take())
            {
                Some(result) => result,
                None => {
                    await_export_operation(
                        &request.export_id,
                        Box::pin(get_export_table_ddl_isolated(
                            state.clone(),
                            request.connection_id.clone(),
                            request.database.clone(),
                            request.schema.clone(),
                            table_name.clone(),
                            client_session_id.clone(),
                            separately_exported_or_excluded_tables.clone(),
                            citus_for_table(table_name),
                        )),
                    )
                    .await
                }
            };
            if ddl_result.as_ref().err().is_some_and(|error| error == EXPORT_CANCELLED_ERROR) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            match ddl_result {
                Ok(ddl) => {
                    table_ddl_text = Some(ddl.clone());
                    let (ddl, indexes, triggers) = split_postgres_export_table_ddl(&ddl, table_ddl_dialect);
                    deferred_postgres_indexes.extend(indexes);
                    deferred_postgres_triggers.extend(triggers);
                    // Defer inline foreign keys so restore never has to satisfy
                    // the dependency graph's order (cycles and self-FK data included).
                    let ddl = if defers_export_inline_foreign_keys(db_type) {
                        let (stripped, deferred) =
                            extract_deferred_foreign_keys(&ddl, &request.schema, table_name, db_type);
                        deferred_foreign_keys.extend(deferred);
                        stripped
                    } else {
                        ddl
                    };
                    let ddl = if db_type == DatabaseType::Iotdb {
                        iotdb_export::structure_ddl(&ddl, request.drop_table_if_exists)
                    } else {
                        &ddl
                    };
                    let ddl = format_export_table_ddl(
                        ddl,
                        Some(db_type),
                        DdlNormalizeOptions { omit_auto_increment: request.omit_auto_increment },
                    );
                    // pg_get_tabledef can be supplemented with PG-style COMMENT statements.
                    // 金仓驱动已按兼容模式生成 DDL，不能将双引号字符串当作 PG 标识符改写
                    let pg_quote = identifier_quote
                        .filter(|_| matches!(db_type, DatabaseType::Postgres | DatabaseType::OpenGauss));
                    let ddl = crate::transfer::opengauss::quote_postgres_ddl(&ddl, pg_quote);
                    writeln!(file, "{ddl}").map_err(|e| format!("Failed to write file: {e}"))?;
                    if let Some(phases) = phases.as_deref_mut() {
                        if !ddl.trim().is_empty() {
                            phases.table_structures.push(PostgresExportRelation {
                                schema: request.schema.clone(),
                                name: table_name.clone(),
                            });
                        }
                    }
                }
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("exporting table structure {table_name}: {e}"),
                        &mut lenient_errors,
                    )?;
                }
            }
        }

        // Export data
        // A TDengine super table only carries the shared schema and tags; its rows
        // belong to the child tables, which are exported individually.
        if request.include_data
            && !(db_type == DatabaseType::Tdengine
                && crate::tdengine_export_sql::is_tdengine_stable_table_type(Some(table_info.table_type.as_str())))
        {
            // Get columns
            let columns_result = match prefetched_table_metadata
                .get_mut(table_index)
                .and_then(|m| m.as_mut())
                .and_then(|m| m.columns.take())
            {
                Some(result) => result,
                None => {
                    await_export_operation(
                        &request.export_id,
                        Box::pin(get_export_table_columns_isolated(
                            state.clone(),
                            request.connection_id.clone(),
                            request.database.clone(),
                            request.schema.clone(),
                            table_name.clone(),
                            client_session_id.clone(),
                        )),
                    )
                    .await
                }
            };
            if columns_result.as_ref().err().is_some_and(|error| error == EXPORT_CANCELLED_ERROR) {
                return Err(EXPORT_CANCELLED_ERROR.to_string());
            }
            let columns = match columns_result {
                Ok(cols) => cols,
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("exporting columns for table {table_name}: {e}"),
                        &mut lenient_errors,
                    )?;
                    object_index += 1;
                    continue;
                }
            };
            // TDengine keeps tags on the child table and restores them from the
            // `CREATE TABLE ... USING ... TAGS` DDL, so a tag column must not be part
            // of the INSERT column list (#14976).
            let export_columns: Vec<_> = columns
                .iter()
                .filter(|column| {
                    !(db_type == DatabaseType::Tdengine
                        && crate::tdengine_export_sql::is_tdengine_tag_column(
                            column.comment.as_deref(),
                            column.extra.as_deref(),
                        ))
                })
                .collect();
            let mut col_names = export_columns.iter().map(|c| c.name.clone()).collect::<Vec<_>>();
            let mut col_types = export_columns.iter().map(|c| Some(c.data_type.clone())).collect::<Vec<_>>();
            let mut col_extras = export_columns.iter().map(|c| c.extra.clone()).collect::<Vec<_>>();
            let tree_device = tree_mode.then(|| iotdb_export::device(Some(&request.schema), table_name));
            if tree_mode {
                iotdb_export::add_implicit_time(&mut col_names, &mut col_types, &mut col_extras);
            }
            // Primary-key columns that actually appear in the SELECT list: the
            // sorted capped read (#14799 review) ties its ORDER BY off with them.
            // Keyset pagination validates its own cursor columns separately below.
            let primary_keys_in_select = columns
                .iter()
                .filter(|column| column.is_primary_key && col_names.iter().any(|name| name == &column.name))
                .map(|column| column.name.clone())
                .collect::<Vec<_>>();

            if table_ddl_text.is_none()
                && db_type == DatabaseType::Dameng
                && col_extras
                    .iter()
                    .any(|extra| extra.as_deref().is_some_and(|e| e.to_ascii_lowercase().contains("identity")))
            {
                if let Ok(ddl) = await_export_operation(
                    &request.export_id,
                    Box::pin(get_export_table_ddl_isolated(
                        state.clone(),
                        request.connection_id.clone(),
                        request.database.clone(),
                        request.schema.clone(),
                        table_name.clone(),
                        client_session_id.clone(),
                        None,
                        None,
                    )),
                )
                .await
                {
                    table_ddl_text = Some(ddl);
                }
            }

            if !col_names.is_empty() {
                let primary_keys = columns
                    .iter()
                    .filter(|column| column.is_primary_key)
                    .map(|column| column.name.clone())
                    .collect::<Vec<_>>();
                let primary_key_indices = primary_keys
                    .iter()
                    .filter_map(|primary_key| col_names.iter().position(|column| column == primary_key))
                    .collect::<Vec<_>>();
                let has_complete_primary_key =
                    !primary_keys.is_empty() && primary_key_indices.len() == primary_keys.len();

                if let Some(snapshot_session_id) = request.snapshot_session_id.as_deref() {
                    // #14750: cap the self-generated snapshot SELECT so the engine stops
                    // sending rows at the limit instead of streaming the whole table to
                    // satisfy connection reuse. The batch guard below is the correctness
                    // backstop; this clause keeps the server-side work bounded too.
                    let mut table_exported_rows = 0_u64;
                    // Review on #14799: a sort column orders the capped snapshot read
                    // the same way the paged path does (latest N rows by `updated_at`,
                    // ...). MySQL and PostgreSQL manual transactions both take a
                    // trailing `ORDER BY ... LIMIT n` on this self-generated SELECT.
                    let snapshot_sort_column = matched_row_limit_sort_column(request, &col_names);
                    let mut sql = database_export_select_sql(
                        &col_names,
                        &col_types,
                        table_name,
                        &request.schema,
                        &db_type,
                        identifier_quote,
                    );
                    if let Some(remaining) =
                        remaining_rows_under_limit(request.row_limit_per_table, table_exported_rows)
                    {
                        write_row_limit_sort_fallback_comment(
                            &mut file,
                            request,
                            table_name,
                            snapshot_sort_column.as_deref(),
                        )?;
                        sql = snapshot_capped_select_sql(
                            &sql,
                            snapshot_sort_column.as_deref(),
                            request.row_limit_sort_descending,
                            &primary_keys_in_select,
                            has_complete_primary_key,
                            &db_type,
                            identifier_quote,
                            remaining,
                        );
                    }
                    let cancel_token = CancellationToken::new();
                    await_export_stream_operation(
                        &request.export_id,
                        &cancel_token,
                        crate::query::stream_rows_in_manual_transaction_with_cancel(
                            state,
                            snapshot_session_id,
                            &sql,
                            batch_size,
                            Some(cancel_token.clone()),
                            |rows| {
                                // PostgreSQL and MySQL consume the token while waiting for rows. Retain this
                                // batch-boundary check so cancellation also wins while a batch is being written.
                                if snapshot_batch_cancelled(&db_type, &request.export_id) {
                                    return Err(EXPORT_CANCELLED_ERROR.to_string());
                                }
                                // #14750: the per-table cap is a normal completion, not an error or a
                                // cancellation — write only the rows still owed and let the stream end
                                // naturally, so the snapshot session keeps its transaction/cleanup
                                // semantics instead of rolling back.
                                let writable =
                                    remaining_rows_under_limit(request.row_limit_per_table, table_exported_rows)
                                        .map_or(rows.len(), |remaining| remaining.min(rows.len()));
                                if writable == 0 {
                                    return Ok(());
                                }
                                write_database_export_rows_with_mode(
                                    &mut file,
                                    &rows[..writable],
                                    &col_names,
                                    &col_types,
                                    &col_extras,
                                    table_name,
                                    &request.schema,
                                    &db_type,
                                    identifier_quote,
                                    request.insert_dialect,
                                    request.insert_mode,
                                    request.preserve_original_language,
                                    table_ddl_text.as_deref(),
                                    request.omit_database_qualifier,
                                )?;
                                total_rows_exported += writable as u64;
                                table_exported_rows += writable as u64;
                                on_progress(ExportProgress {
                                    export_id: request.export_id.clone(),
                                    current_object: table_name.clone(),
                                    object_index,
                                    total_objects,
                                    rows_exported: total_rows_exported,
                                    total_rows: None,
                                    status: ExportStatus::Running,
                                    error: None,
                                    preparing: false,
                                    error_count: 0,
                                    error_summary: None,
                                });
                                Ok(())
                            },
                        ),
                    )
                    .await?;
                } else {
                    // Exact COUNT(*) is deliberately skipped for manual database exports. It adds a full
                    // table scan before the real read and does not improve correctness. Progress reports
                    // exported rows while total_rows remains indeterminate.
                    let total_rows = None;
                    // Review on #14799: an optional sort column orders the capped read,
                    // so the cap keeps the first/last N rows by that column (e.g.
                    // `updated_at` descending = the latest N rows). Keyset pagination
                    // walks the primary-key cursor, so a sorted read switches to the
                    // OFFSET paging path with the sorted order expression.
                    let sort_column = matched_row_limit_sort_column(request, &col_names);
                    let use_keyset =
                        database_export_uses_keyset(tree_mode, sort_column.as_deref(), has_complete_primary_key)
                            && crate::transfer::export_keyset_columns_supported(db_type, &primary_keys, &columns);
                    let default_offset_order = if db_type == DatabaseType::SqlServer && has_complete_primary_key {
                        primary_keys.as_slice()
                    } else {
                        &[]
                    };
                    let mut last_primary_key_values = Vec::new();
                    let mut offset = 0_u64;
                    // #14750: per-table read/write budget under the request's row cap.
                    // `None` (no limit) keeps the loop byte-identical to before.
                    let mut table_exported_rows = 0_u64;
                    // A requested sort column that this table does not have cannot order
                    // the read; fall back to the default read order and say so in the
                    // dump instead of silently returning different rows each run.
                    if table_exported_rows == 0 && remaining_rows_under_limit(request.row_limit_per_table, 0).is_some()
                    {
                        write_row_limit_sort_fallback_comment(&mut file, request, table_name, sort_column.as_deref())?;
                    }

                    // Native drivers can keep one ordered result stream open. This avoids
                    // re-running an OFFSET query for every batch, which is unstable for
                    // tied sort values and can duplicate or skip rows. Resolve the pool
                    // handle once so a concurrent pool removal cannot turn into a silent
                    // `Ok(false)` empty export.
                    let native_pool = match state.pool_handle(&pool_key).await {
                        Some(pool @ (PoolKind::Mysql(..) | PoolKind::Postgres(_) | PoolKind::SqlServer(_))) => {
                            Some(pool)
                        }
                        _ => None,
                    };
                    if let Some(native_pool) = native_pool {
                        let mut sql = database_export_select_sql(
                            &col_names,
                            &col_types,
                            table_name,
                            &request.schema,
                            &db_type,
                            identifier_quote,
                        );
                        if let Some(order) = native_stream_order_expression(
                            sort_column.as_deref(),
                            request.row_limit_sort_descending,
                            &primary_keys_in_select,
                            has_complete_primary_key,
                            &db_type,
                            identifier_quote,
                        ) {
                            sql.push_str(&format!(" ORDER BY {order}"));
                        }
                        let cancel_token = CancellationToken::new();
                        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
                        let cancel_watcher = tokio::spawn(crate::data::table_export::start_export_cancel_watcher(
                            request.export_id.clone(),
                            cancelled.clone(),
                            cancel_token.clone(),
                        ));
                        let mut batch = Vec::with_capacity(batch_size);
                        let stream_limit =
                            request.row_limit_per_table.map(|limit| limit.min(usize::MAX as u64) as usize);
                        let (stream_sql, server_bounded) = database_export_stream_sql(&sql, &db_type, stream_limit);
                        let driver_row_limit = database_export_driver_row_limit(stream_limit, server_bounded);
                        let stream_result = crate::data::table_export::stream_native_table_rows_on_pool(
                            &native_pool,
                            &db_type,
                            &stream_sql,
                            driver_row_limit,
                            &cancelled,
                            cancel_token.clone(),
                            |row| {
                                if is_export_cancelled_now(&request.export_id) {
                                    cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
                                    cancel_token.cancel();
                                    return Err(EXPORT_CANCELLED_ERROR.to_string());
                                }
                                if remaining_rows_under_limit(
                                    request.row_limit_per_table,
                                    table_exported_rows + batch.len() as u64,
                                ) == Some(0)
                                {
                                    return Ok(());
                                }
                                batch.push(row.to_vec());
                                if batch.len() >= batch_size {
                                    write_database_export_rows_with_mode(
                                        &mut file,
                                        &batch,
                                        &col_names,
                                        &col_types,
                                        &col_extras,
                                        table_name,
                                        &request.schema,
                                        &db_type,
                                        identifier_quote,
                                        request.insert_dialect,
                                        request.insert_mode,
                                        request.preserve_original_language,
                                        table_ddl_text.as_deref(),
                                        request.omit_database_qualifier,
                                    )?;
                                    total_rows_exported += batch.len() as u64;
                                    table_exported_rows += batch.len() as u64;
                                    on_progress(ExportProgress {
                                        export_id: request.export_id.clone(),
                                        current_object: table_name.clone(),
                                        object_index,
                                        total_objects,
                                        rows_exported: total_rows_exported,
                                        total_rows: None,
                                        status: ExportStatus::Running,
                                        error: None,
                                        preparing: false,
                                        error_count: 0,
                                        error_summary: None,
                                    });
                                    batch.clear();
                                }
                                Ok(())
                            },
                        );
                        let stream_result =
                            await_export_stream_operation(&request.export_id, &cancel_token, stream_result).await;
                        cancel_watcher.abort();
                        match normalize_native_stream_result(stream_result, table_name) {
                            Ok(()) => {
                                if !batch.is_empty() {
                                    write_database_export_rows_with_mode(
                                        &mut file,
                                        &batch,
                                        &col_names,
                                        &col_types,
                                        &col_extras,
                                        table_name,
                                        &request.schema,
                                        &db_type,
                                        identifier_quote,
                                        request.insert_dialect,
                                        request.insert_mode,
                                        request.preserve_original_language,
                                        table_ddl_text.as_deref(),
                                        request.omit_database_qualifier,
                                    )?;
                                    total_rows_exported += batch.len() as u64;
                                }
                                on_progress(ExportProgress {
                                    export_id: request.export_id.clone(),
                                    current_object: table_name.clone(),
                                    object_index,
                                    total_objects,
                                    rows_exported: total_rows_exported,
                                    total_rows: None,
                                    status: ExportStatus::Running,
                                    error: None,
                                    preparing: false,
                                    error_count: 0,
                                    error_summary: None,
                                });
                            }
                            Err(error) if error == EXPORT_CANCELLED_ERROR => return Err(error),
                            Err(error) => {
                                record_export_error(
                                    &mut file,
                                    request.fail_on_error,
                                    format!("exporting data for table {table_name}: {error}"),
                                    &mut lenient_errors,
                                )?;
                            }
                        }
                    } else {
                        loop {
                            if is_export_cancelled(&request.export_id).await {
                                emit_database_export_cancelled(
                                    &on_progress,
                                    &request.export_id,
                                    table_name.clone(),
                                    object_index,
                                    total_objects,
                                    total_rows_exported,
                                );
                                return Ok(());
                            }
                            // #14750: `None` means no cap — every page keeps the full
                            // batch size exactly as before. `Some(0)` means the cap is
                            // already satisfied, which is a normal completion for this
                            // table (not an error or a cancellation).
                            let remaining =
                                remaining_rows_under_limit(request.row_limit_per_table, table_exported_rows);
                            if remaining == Some(0) {
                                break;
                            }
                            // Never ask the engine for more rows than the cap still owes.
                            let page_size = remaining.map_or(batch_size, |remaining| remaining.min(batch_size));

                            let sql = if let Some(device) = &tree_device {
                                iotdb_export::page_sql(
                                    device,
                                    &col_names,
                                    sort_column.as_deref(),
                                    request.row_limit_sort_descending,
                                    page_size,
                                    offset,
                                )?
                            } else if use_keyset {
                                let sql = crate::transfer::keyset_pagination_sql_with_column_metadata(
                                    &col_names,
                                    table_name,
                                    &request.schema,
                                    &db_type,
                                    &primary_keys,
                                    &last_primary_key_values,
                                    page_size,
                                    identifier_quote,
                                    &columns,
                                );
                                replace_database_export_select_list(sql, &col_names, &col_types, &db_type)
                            } else if sort_column.is_some()
                                || identifier_quote.is_some()
                                || !default_offset_order.is_empty()
                            {
                                // Sorted read (#14799 review): every dialect gets a real
                                // ORDER BY through the shared filter/order pagination
                                // builder (Oracle rownum wrap, SQL Server ROW_NUMBER,
                                // Dameng OFFSET/FETCH, generic LIMIT/OFFSET ...). The
                                // primary key ties the order off so page boundaries and
                                // the cap stay deterministic.
                                let order = sort_column.as_deref().map(|column| {
                                    sorted_cap_order_expression(
                                        column,
                                        request.row_limit_sort_descending,
                                        &primary_keys_in_select,
                                        &db_type,
                                        identifier_quote,
                                    )
                                });
                                let sql = crate::transfer::pagination_sql_with_filter_order_and_identifier_quote(
                                    &col_names,
                                    table_name,
                                    &request.schema,
                                    &db_type,
                                    offset,
                                    page_size,
                                    None,
                                    order.as_deref(),
                                    default_offset_order,
                                    identifier_quote,
                                );
                                replace_database_export_select_list(sql, &col_names, &col_types, &db_type)
                            } else {
                                let sql = crate::transfer::pagination_sql(
                                    &col_names,
                                    table_name,
                                    &request.schema,
                                    &db_type,
                                    offset,
                                    page_size,
                                );
                                replace_database_export_select_list(sql, &col_names, &col_types, &db_type)
                            };
                            let options = database_export_query_options(
                                state,
                                &request.connection_id,
                                &client_session_id,
                                Some(page_size),
                            )
                            .await;
                            let mut result = match crate::query::execute_sql_statement_with_options(
                                state,
                                &request.connection_id,
                                &request.database,
                                &sql,
                                Some(&request.schema),
                                None,
                                options,
                            )
                            .await
                            {
                                Ok(result) => result,
                                Err(error) => {
                                    record_export_error(
                                        &mut file,
                                        request.fail_on_error,
                                        format!("exporting data for table {table_name}: {error}"),
                                        &mut lenient_errors,
                                    )?;
                                    break;
                                }
                            };
                            let row_count = result.rows.len();
                            if row_count == 0 {
                                break;
                            }
                            if let Err(error) = crate::data::sqlite_export_cells::tag_sqlite_cells(db_type, &mut result)
                            {
                                record_export_error(
                                    &mut file,
                                    request.fail_on_error,
                                    format!("exporting data for table {table_name}: {error}"),
                                    &mut lenient_errors,
                                )?;
                                break;
                            }
                            // Defensive backstop: the query already asked for `page_size` rows,
                            // but a driver that ignores the row cap must not push the file past it.
                            let writable = remaining.map_or(row_count, |remaining| remaining.min(row_count));
                            if let Some(device) = &tree_device {
                                iotdb_export::align_sql_rows(
                                    device,
                                    &col_names,
                                    &result.columns,
                                    &mut result.rows[..writable],
                                )?;
                            }
                            write_database_export_rows_with_mode(
                                &mut file,
                                &result.rows[..writable],
                                &col_names,
                                &col_types,
                                &col_extras,
                                table_name,
                                &request.schema,
                                &db_type,
                                identifier_quote,
                                request.insert_dialect,
                                request.insert_mode,
                                request.preserve_original_language,
                                table_ddl_text.as_deref(),
                                request.omit_database_qualifier,
                            )?;
                            total_rows_exported += writable as u64;
                            table_exported_rows += writable as u64;
                            // Stop paging once the page was short or the cap is now
                            // satisfied; the cursor update below only matters for a
                            // page that will actually be followed by another read.
                            let page_is_full = row_count == page_size;
                            let cap_reached = remaining.is_some_and(|remaining| writable >= remaining);
                            if page_is_full && !cap_reached && use_keyset {
                                if let Some(last_row) = result.rows.last() {
                                    last_primary_key_values = primary_key_indices
                                        .iter()
                                        .map(|&index| {
                                            let value = &last_row[index];
                                            let column_type = col_types.get(index).and_then(|value| value.as_deref());
                                            // Keep the internal marker out of the next WHERE boundary.
                                            // A spatial key compares using the original canonical value.
                                            Ok(postgres_spatial_export_hex(value, Some(db_type), column_type)?
                                                .map_or_else(|| value.clone(), |hex| Value::String(hex.to_string())))
                                        })
                                        .collect::<Result<Vec<_>, String>>()?;
                                }
                            } else if page_is_full && !cap_reached {
                                offset += row_count as u64;
                            }
                            on_progress(ExportProgress {
                                export_id: request.export_id.clone(),
                                current_object: table_name.clone(),
                                object_index,
                                total_objects,
                                rows_exported: total_rows_exported,
                                total_rows,
                                status: ExportStatus::Running,
                                error: None,
                                preparing: false,
                                error_count: 0,
                                error_summary: None,
                            });
                            if !page_is_full || cap_reached {
                                break;
                            }
                        }
                    }
                }
            }
        }

        object_index += 1;
    }

    file.begin_named_sql_part("postamble");
    if request.include_structure {
        for sequence in &postgres_sequences {
            if let Some(sql) = generate_postgres_sequence_post_table_ddl(sequence, &request.schema) {
                writeln!(file, "{};\n", crate::transfer::opengauss::quote_postgres_ddl(&sql, identifier_quote))
                    .map_err(|e| format!("Failed to write file: {e}"))?;
            }
        }
    }
    for sequence in &postgres_sequences {
        let sql = if restores_data_only_sequences && sequence.owner_table.is_some() {
            generate_postgres_data_only_sequence_setval_sql(sequence, &request.schema, identifier_quote)
        } else {
            generate_postgres_sequence_setval_sql(sequence, &request.schema)
        };
        if let Some(sql) = sql {
            writeln!(file, "{};\n", crate::transfer::opengauss::quote_postgres_ddl(&sql, identifier_quote))
                .map_err(|e| format!("Failed to write file: {e}"))?;
        }
    }

    // Only whole-database PostgreSQL exports opt into phase collection. The pre-view
    // stream is already complete; all remaining ordinary writes belong to the tail.
    if let Some(phases) = phases.as_deref_mut() {
        file.finish(&export_source_file_name(&request.file_path))?;
        let mut tail_request = request.clone();
        tail_request.file_path = phases.tail_path.display().to_string();
        file = create_database_export_writer(state, &tail_request).await?;
    }

    // Export views (if include_objects)
    if request.include_objects {
        for view_info in &views {
            if is_export_cancelled(&request.export_id).await {
                return Err("Export cancelled".to_string());
            }

            let view_name = &view_info.name;

            on_progress(ExportProgress {
                export_id: request.export_id.clone(),
                current_object: view_name.clone(),
                object_index,
                total_objects,
                rows_exported: total_rows_exported,
                total_rows: None,
                status: ExportStatus::Running,
                error: None,
                preparing: false,
                error_count: 0,
                error_summary: None,
            });

            match crate::schema::get_object_source_core(
                state,
                &request.connection_id,
                &request.database,
                &request.schema,
                view_name,
                crate::db::ObjectSourceKind::View,
                None,
                None,
            )
            .await
            {
                Ok(obj_source) => {
                    let source = build_database_export_object_source_sql_with_quote(
                        db_type,
                        &ObjectSourceKind::View,
                        view_name,
                        &obj_source.source,
                        &request.schema,
                        request.drop_table_if_exists,
                        identifier_quote,
                    );
                    let source = if request.omit_database_qualifier && supports_database_qualifier_omission(&db_type) {
                        mysql_view_without_database(&source, &request.schema)
                    } else {
                        source
                    };
                    let source = if db_type == DatabaseType::Postgres && !source.is_empty() {
                        let result = await_export_operation(
                            &request.export_id,
                            Box::pin(crate::schema::enrich_postgres_view_ddl_with_comments(
                                state,
                                &request.connection_id,
                                &request.database,
                                &request.schema,
                                view_name,
                                &source,
                                None,
                            )),
                        )
                        .await;
                        let source = postgres_view_comments_or_definition(
                            result,
                            source,
                            view_name,
                            &mut file,
                            request.fail_on_error,
                            &mut lenient_errors,
                        )?;
                        crate::transfer::opengauss::quote_postgres_ddl(&source, identifier_quote).into_owned()
                    } else {
                        source
                    };
                    if is_export_cancelled(&request.export_id).await {
                        return Err("Export cancelled".to_string());
                    }
                    if !source.is_empty() {
                        if let Some(phases) = phases.as_deref_mut() {
                            phases.push_view(&request.schema, view_info, &source)?;
                        } else {
                            writeln!(file, "{source}\n").map_err(|e| format!("Failed to write file: {e}"))?;
                        }
                    }
                }
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("exporting view {view_name}: {e}"),
                        &mut lenient_errors,
                    )?;
                }
            }

            object_index += 1;
        }

        // Package specs go first because standalone routines may call into them;
        // package bodies go last because they may call standalone routines.
        let routine_objects = packages
            .iter()
            .map(|object| (object, ObjectSourceKind::Package, "package"))
            .chain(procedures.iter().map(|object| (object, ObjectSourceKind::Procedure, "procedure")))
            .chain(functions.iter().map(|object| (object, ObjectSourceKind::Function, "function")))
            .chain(package_bodies.iter().map(|object| (object, ObjectSourceKind::PackageBody, "package body")));
        // Oracle's package DDL also carries the body; it is held back for the body's slot
        // instead of being written with the spec or fetched a second time.
        let mut deferred_package_bodies: HashMap<String, String> = HashMap::new();
        for (routine, object_type, kind_label) in routine_objects {
            if is_export_cancelled(&request.export_id).await {
                return Err("Export cancelled".to_string());
            }

            let routine_name = &routine.name;

            on_progress(ExportProgress {
                export_id: request.export_id.clone(),
                current_object: routine_name.clone(),
                object_index,
                total_objects,
                rows_exported: total_rows_exported,
                total_rows: None,
                status: ExportStatus::Running,
                error: None,
                preparing: false,
                error_count: 0,
                error_summary: None,
            });

            let deferred_body = if object_type == ObjectSourceKind::PackageBody {
                deferred_package_bodies.remove(routine_name)
            } else {
                None
            };
            let routine_source = match deferred_body {
                Some(body) => Ok(body),
                None => crate::schema::get_object_source_core(
                    state,
                    &request.connection_id,
                    &request.database,
                    &request.schema,
                    routine_name,
                    object_type.clone(),
                    routine.signature.as_deref(),
                    None,
                )
                .await
                .map(|obj_source| obj_source.source),
            };
            match routine_source {
                Ok(routine_source) => {
                    let routine_source = if object_type == ObjectSourceKind::Package {
                        let (spec, body) = crate::object_source_sql::split_package_spec_and_body(&routine_source);
                        if let Some(body) = body {
                            deferred_package_bodies.insert(routine_name.clone(), body.to_string());
                        }
                        spec.to_string()
                    } else {
                        routine_source
                    };
                    let source = build_database_export_object_source_sql_with_quote(
                        db_type,
                        &object_type,
                        routine_name,
                        &routine_source,
                        &request.schema,
                        request.drop_table_if_exists,
                        identifier_quote,
                    );
                    if !source.is_empty() {
                        writeln!(file, "{source}\n").map_err(|e| format!("Failed to write file: {e}"))?;
                    }
                }
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("exporting {kind_label} {routine_name}: {e}"),
                        &mut lenient_errors,
                    )?;
                }
            }

            object_index += 1;
        }
        // A body that arrived with its spec but has no listed slot of its own is still written.
        let mut unlisted_package_bodies: Vec<_> = deferred_package_bodies.into_iter().collect();
        unlisted_package_bodies.sort();
        for (name, body) in unlisted_package_bodies {
            let source = build_database_export_object_source_sql_with_quote(
                db_type,
                &ObjectSourceKind::PackageBody,
                &name,
                &body,
                &request.schema,
                request.drop_table_if_exists,
                identifier_quote,
            );
            if !source.is_empty() {
                writeln!(file, "{source}\n").map_err(|e| format!("Failed to write file: {e}"))?;
            }
        }

        // Export triggers and events after routines: a trigger body may call a routine,
        // and an event body may call one too.
        for (trigger, object_type) in triggers
            .iter()
            .map(|t| (t, ObjectSourceKind::Trigger))
            .chain(events.iter().map(|e| (e, ObjectSourceKind::Event)))
        {
            if is_export_cancelled(&request.export_id).await {
                return Err("Export cancelled".to_string());
            }

            let object_name = &trigger.name;

            on_progress(ExportProgress {
                export_id: request.export_id.clone(),
                current_object: object_name.clone(),
                object_index,
                total_objects,
                rows_exported: total_rows_exported,
                total_rows: None,
                status: ExportStatus::Running,
                error: None,
                preparing: false,
                error_count: 0,
                error_summary: None,
            });

            let kind_label = if object_type == ObjectSourceKind::Trigger { "trigger" } else { "event" };
            match crate::schema::get_object_source_core(
                state,
                &request.connection_id,
                &request.database,
                &request.schema,
                object_name,
                object_type.clone(),
                None,
                None,
            )
            .await
            {
                Ok(obj_source) => {
                    let source = build_database_export_object_source_sql_with_quote(
                        db_type,
                        &object_type,
                        object_name,
                        &obj_source.source,
                        &request.schema,
                        request.drop_table_if_exists,
                        identifier_quote,
                    );
                    if !source.is_empty() {
                        writeln!(file, "{source}\n").map_err(|e| format!("Failed to write file: {e}"))?;
                    }
                }
                Err(e) => {
                    record_export_error(
                        &mut file,
                        request.fail_on_error,
                        format!("exporting {kind_label} {object_name}: {e}"),
                        &mut lenient_errors,
                    )?;
                }
            }

            object_index += 1;
        }
    }

    // PostgreSQL index expressions and trigger definitions can reference
    // user-defined functions. The table DDL builder returns them together with
    // the table, while schema-wide routines are exported below the tables. Keep
    // them part of table structure, but write them only after routines so the
    // resulting script is executable in file order.
    for index in deferred_postgres_indexes {
        writeln!(file, "{}\n", crate::transfer::opengauss::quote_postgres_ddl(&index, identifier_quote))
            .map_err(|e| format!("Failed to write file: {e}"))?;
    }
    for trigger in deferred_postgres_triggers {
        writeln!(file, "{}\n", crate::transfer::opengauss::quote_postgres_ddl(&trigger, identifier_quote))
            .map_err(|e| format!("Failed to write file: {e}"))?;
    }

    // Deferred foreign keys (PostgreSQL & Dameng) come after every table and
    // row exists, so the script replays into an empty database no matter what
    // order (or cycle) the schema's foreign key graph has (issues #10575, #17256).
    for statement in deferred_foreign_keys {
        writeln!(file, "{}\n", crate::transfer::opengauss::quote_postgres_ddl(&statement, identifier_quote))
            .map_err(|e| format!("Failed to write file: {e}"))?;
    }
    if type_export.last_schema {
        for statement in std::mem::take(&mut type_export.not_valid) {
            writeln!(file, "{statement}\n").map_err(|e| format!("Failed to write file: {e}"))?;
        }
    }

    // For MySQL: re-enable foreign key checks
    if matches!(db_type, DatabaseType::Mysql) {
        writeln!(file, "SET FOREIGN_KEY_CHECKS = 1;").map_err(|e| format!("Failed to write file: {e}"))?;
    }

    file.finish(&export_source_file_name(&request.file_path))?;
    if let Some(phases) = phases {
        if let Some(mut spool) = phases.view_spool.take() {
            spool.flush().map_err(|e| format!("Failed to finalize view spool: {e}"))?;
        }
    }

    // Emit Done progress
    on_progress(ExportProgress {
        export_id: request.export_id.clone(),
        current_object: String::new(),
        object_index,
        total_objects,
        rows_exported: total_rows_exported,
        total_rows: None,
        status: ExportStatus::Done,
        error: None,
        preparing: false,
        error_count: lenient_errors.count as u64,
        error_summary: lenient_errors.first.clone(),
    });

    Ok(())
}

fn filter_export_table_infos(
    tables: Vec<crate::types::TableInfo>,
    selected_tables: &[String],
    excluded_tables: &[String],
) -> Vec<crate::types::TableInfo> {
    let selected: HashSet<&str> = selected_tables.iter().map(String::as_str).collect();
    let excluded: HashSet<&str> = excluded_tables.iter().map(String::as_str).collect();
    tables
        .into_iter()
        .filter(|table| selected.is_empty() || selected.contains(table.name.as_str()))
        .filter(|table| !excluded.contains(table.name.as_str()))
        .collect()
}

fn drop_table_if_exists_sql(
    table_name: &str,
    schema: &str,
    db_type: &DatabaseType,
    identifier_quote: Option<&str>,
) -> String {
    format!(
        "DROP TABLE IF EXISTS {};",
        qualified_table_with_explicit_quote(table_name, schema, db_type, None, identifier_quote)
    )
}

/// Takes the exported database out of the definition of a MySQL view, so that the script can
/// be restored into a database of another name. MySQL writes it before every table, unless it
/// is the current one: `db`.`table`.`column`. A table may also have the alias `db`.
fn mysql_view_without_database(definition: &str, database: &str) -> String {
    // The quotes depend on `ANSI_QUOTES` in the SQL mode of the session.
    let quote = definition.chars().find(|character| matches!(character, '`' | '"')).unwrap_or('`');
    let database = format!("{quote}{}{quote}", database.replace(quote, &format!("{quote}{quote}")));
    let between_names = format!("{quote}.{quote}");
    let name = format!("{quote}(?:{quote}{quote}|[^{quote}])*{quote}");
    let parts = regex::Regex::new(&format!(r"'(?:''|\\.|[^'\\])*'|{name}(?:\.{name})*")).expect("valid pattern");
    // After a table or a subquery, or as the name of a common table expression.
    let aliased = regex::Regex::new(&format!(
        r"[{quote})]\s+{0}(?:[^.]|$)|{0}\s*(?:\([^)]*\)\s*)?as\s*\(",
        regex::escape(&database)
    ))
    .expect("valid pattern");
    let aliased = aliased.is_match(definition);
    parts
        .replace_all(definition, |found: &regex::Captures<'_>| {
            let text = &found[0];
            match text.strip_prefix(&database).and_then(|rest| rest.strip_prefix('.')) {
                // Two names may be a column of that alias.
                Some(rest) if !aliased || rest.contains(&between_names) => rest.to_string(),
                _ => text.to_string(),
            }
        })
        .into_owned()
}

/// 构建写入导出文件的对象 DDL。
///
/// MySQL 系的对象定义（`SHOW CREATE VIEW/PROCEDURE/FUNCTION/TRIGGER/EVENT`）会带上
/// `DEFINER=`user`@`host``：该账号在目标环境常常不存在（例如源库属主是 `root`@`%`，
/// 目标库只有 `root`@`localhost`），导入时 MySQL 会因 definer 校验失败而拒绝创建对象
/// （#12322）。因此这里与复制/传输路径保持一致，先剥离 definer 再写出；`SQL SECURITY
/// DEFINER` 保留，导入后的 definer 即为执行导入的用户，与 Navicat 导出的行为一致。
#[cfg(test)]
fn build_database_export_object_source_sql(
    database_type: DatabaseType,
    object_type: &ObjectSourceKind,
    object_name: &str,
    source: &str,
    schema: &str,
    drop_if_exists: bool,
) -> String {
    build_database_export_object_source_sql_with_quote(
        database_type,
        object_type,
        object_name,
        source,
        schema,
        drop_if_exists,
        None,
    )
}

fn build_database_export_object_source_sql_with_quote(
    database_type: DatabaseType,
    object_type: &ObjectSourceKind,
    object_name: &str,
    source: &str,
    schema: &str,
    drop_if_exists: bool,
    identifier_quote: Option<&str>,
) -> String {
    // SQL Server 的 GO 批次包裹由 dbx-sql-core 的 build_export_object_source_sql 统一完成
    // （#14295），这里不能再包一层，否则会输出 `GO\nGO ... GO\nGO`。
    build_database_export_object_source_sql_unwrapped(
        database_type,
        object_type,
        object_name,
        source,
        schema,
        drop_if_exists,
        identifier_quote,
    )
}

fn build_database_export_object_source_sql_unwrapped(
    database_type: DatabaseType,
    object_type: &ObjectSourceKind,
    object_name: &str,
    source: &str,
    schema: &str,
    drop_if_exists: bool,
    identifier_quote: Option<&str>,
) -> String {
    let wrapped_source;
    let source = if matches!(object_type, ObjectSourceKind::View | ObjectSourceKind::MaterializedView)
        && !source.trim().to_ascii_uppercase().starts_with("CREATE")
    {
        wrapped_source = crate::object_source_sql::build_view_ddl_sql(crate::object_source_sql::BuildViewDdlInput {
            database_type: Some(database_type),
            schema: Some(schema.to_string()),
            name: object_name.to_string(),
            source: source.to_string(),
            identifier_quote: identifier_quote.map(str::to_owned),
        });
        &wrapped_source
    } else {
        source
    };
    // 独立序列在表之前导出，而 agent 序列源内嵌的 `alter sequence ... owned by`
    // 引用所属表，重放时表还不存在；导出侧直接去掉该语句（DBeaver 同样不导出 OWNED BY）。
    let stripped_source;
    let source = if matches!(object_type, ObjectSourceKind::Sequence)
        && matches!(database_type, DatabaseType::Kingbase | DatabaseType::Vastbase)
    {
        stripped_source = strip_agent_sequence_owned_by(source);
        &stripped_source
    } else {
        source
    };
    let source = build_export_object_source_sql(database_type, object_type.clone(), source);
    // 非 MySQL 系没有这种 definer 语法；且 strip_mysql_definer 对不含该片段的 DDL 是空操作，
    // 所以放宽到整个 MySQL 系是安全的，能顺带覆盖 Doris/StarRocks 等同族方言。
    let source = if crate::data::transfer::is_mysql_family_target(&database_type) {
        crate::data::transfer::strip_mysql_definer(&source)
    } else if matches!(database_type, DatabaseType::OpenGauss | DatabaseType::Postgres)
        && identifier_quote == Some("`")
        && matches!(
            object_type,
            ObjectSourceKind::View | ObjectSourceKind::MaterializedView | ObjectSourceKind::Sequence
        )
    {
        // Only synthesized/deparsed PG-quoted objects (views, matviews, sequences)
        // need identifier requoting; native B-mode procedures/functions/triggers
        // can legally contain double-quoted string literals such as `SET status = "active"`.
        crate::transfer::opengauss::quote_postgres_ddl(&source, identifier_quote).into_owned()
    } else {
        source
    };
    if source.is_empty() || !drop_if_exists || database_type != DatabaseType::Mysql {
        return source;
    }

    let object_type = match object_type {
        ObjectSourceKind::View => "VIEW",
        ObjectSourceKind::Procedure => "PROCEDURE",
        ObjectSourceKind::Function => "FUNCTION",
        ObjectSourceKind::Trigger => "TRIGGER",
        ObjectSourceKind::Event => "EVENT",
        _ => return source,
    };
    let object_name = quote_identifier(object_name, &DatabaseType::Mysql);
    format!("DROP {object_type} IF EXISTS {object_name};\n{source}")
}

/// agent 序列源以空行分块（create sequence / alter ... owner to / alter ... owned by），
/// 导出时整块剔除 `owned by` 语句，其余内容原样保留。
fn strip_agent_sequence_owned_by(source: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for block in source.split("\n\n") {
        let lower = block.trim().to_ascii_lowercase();
        if lower.starts_with("alter sequence ") && lower.contains(" owned by ") {
            continue;
        }
        kept.push(block);
    }
    kept.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::{
        append_snapshot_order_and_limit, begin_database_backup_snapshot_core_for_export,
        build_database_export_object_source_sql, build_database_export_object_source_sql_with_quote,
        build_database_sql_export, build_export_insert_statements, build_export_insert_statements_excluding,
        build_export_insert_statements_excluding_with_dialect, build_export_object_source_sql, build_export_sql_insert,
        create_database_export_writer, database_export_driver_row_limit, database_export_query_options_for_timeout,
        database_export_select_sql, database_export_stream_sql, database_export_total_objects,
        decode_unicode_escapes_for_export, drop_table_if_exists_sql, ensure_export_destination_dir,
        export_destination_identity_mismatch, extract_postgres_deferred_foreign_keys, filter_export_table_infos,
        format_export_sql_literal, format_export_table_ddl, format_mysql_spatial_export_literal,
        format_postgres_spatial_export_literal_with_srid, format_sqlserver_spatial_export_literal,
        format_standard_sql_literal, format_xugu_spatial_export_literal, generate_postgres_enum_ddl,
        generate_postgres_extension_ddl, generate_postgres_sequence_create_ddl,
        generate_postgres_sequence_post_table_ddl, generate_postgres_sequence_setval_sql, generate_postgres_type_ddl,
        is_dameng_auto_increment_ddl, is_postgres_extension_member_routine, linux_f_type_is_network_filesystem,
        linux_mount_source_from_mountinfo, linux_mount_source_from_proc, linux_network_file_identity_from_mountinfo,
        matched_row_limit_sort_column, mysql_database_export_preamble, mysql_view_dependencies_from_rows,
        mysql_view_dependencies_sql, native_stream_order_expression, normalize_export_table_ddl,
        normalize_native_stream_result, postgres_restore_cleanup_sql, postgres_type_requirements,
        record_export_destination_identity, record_export_error, remaining_rows_under_limit,
        replace_database_export_select_list, snapshot_capped_select_sql, sort_export_views_by_dependencies,
        sort_postgres_export_types, sorted_cap_order_expression, split_postgres_export_table_ddl,
        write_database_export_rows, write_database_export_rows_with_mode, write_row_limit_sort_fallback_comment,
        BuildDatabaseSqlExportOptions, BuildExportInsertStatementsOptions, BuildExportSqlInsertOptions,
        DatabaseExportObjectCounts, DatabaseExportRequest, DatabaseExportWriter, DdlNormalizeOptions,
        ExportDestinationIdentity, ExportedTableSql, PostgresExportEnum, PostgresExportExtension,
        PostgresExportSequence, PostgresExportType, PostgresExtensionMembers, SqlInsertDialect, SqlInsertMode,
        DATABASE_EXPORT_INSERT_BATCH_SIZE, DATABASE_EXPORT_ROW_LIMIT, POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL,
        POSTGRES_EXPORT_SEQUENCES_SQL, POSTGRES_EXPORT_SEQUENCE_LAST_VALUES_SQL,
        POSTGRES_EXPORT_TABLE_DEPENDENT_VIEWS_SQL, POSTGRES_EXPORT_VIEW_DEPENDENCIES_SQL,
    };
    use super::{
        await_export_operation, await_export_stream_operation, clear_export_cancelled, combine_schema_sql_export,
        concurrent_metadata_prefetch_allowed, database_export_metadata_prefetch_concurrency,
        emit_database_export_cancelled, metadata_prefetch_concurrency, metadata_prefetch_pool_capacity,
        postgres_create_schema_sql, postgres_export_schema_names, set_export_cancelled, snapshot_batch_cancelled,
        ExportStatus, EXPORT_CANCELLED_ERROR, EXPORT_DESTINATION_IDENTITY_NETWORK_MOUNT_SOURCE_KIND,
    };
    use super::{ExportProgress, LenientExportErrors};
    use crate::connection::{AppState, PoolKind};
    use crate::data::transfer::strip_mysql_definer;
    use crate::models::connection::{ConnectionConfig, DatabaseType};
    use crate::types::SpatialColumn;
    use crate::types::{ObjectInfo, ObjectSourceKind, TableInfo};
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    };
    use tokio_util::sync::CancellationToken;

    #[test]
    fn row_limit_budget_keeps_unlimited_and_rejects_zero_requests() {
        // No cap: the paged loop and the snapshot stream must behave exactly as before.
        assert_eq!(remaining_rows_under_limit(None, 0), None);
        assert_eq!(remaining_rows_under_limit(None, u64::MAX), None);
        // A satisfied cap owes zero further rows; readers stop instead of paging on.
        assert_eq!(remaining_rows_under_limit(Some(500), 500), Some(0));
        assert_eq!(remaining_rows_under_limit(Some(500), 499), Some(1));
        // Overshoot (a driver that ignored the cap) never grows the budget again.
        assert_eq!(remaining_rows_under_limit(Some(500), 700), Some(0));
    }

    #[test]
    fn snapshot_row_limit_appends_a_trailing_clause() {
        let sql = database_export_select_sql(
            &["id".to_string()],
            &[Some("INT".to_string())],
            "orders",
            "sales",
            &DatabaseType::Mysql,
            None,
        );
        assert_eq!(append_snapshot_order_and_limit(&sql, None, 100), format!("{sql} LIMIT 100"));
        // Review on #14799: a sort column orders the capped snapshot read before
        // the limit, so the cap keeps the first/last N rows by that column.
        assert_eq!(
            append_snapshot_order_and_limit(&sql, Some("\"id\" DESC"), 100),
            format!("{sql} ORDER BY \"id\" DESC LIMIT 100")
        );
    }

    #[test]
    fn missing_row_limit_sort_column_writes_a_fallback_comment() {
        let mut request = export_request(true, true, true, Vec::new());
        request.row_limit_per_table = Some(10);
        request.row_limit_sort_column = Some("created_at".to_string());

        let mut output = Vec::new();
        write_row_limit_sort_fallback_comment(&mut output, &request, "orders", None).unwrap();
        assert_eq!(
            String::from_utf8(output).unwrap(),
            "-- Table orders: sort column 'created_at' not found; the row cap follows the default read order\n"
        );

        let mut output = Vec::new();
        write_row_limit_sort_fallback_comment(&mut output, &request, "orders", Some("created_at")).unwrap();
        assert!(output.is_empty(), "a matched sort column must not emit a fallback comment");
    }

    #[test]
    fn sorted_cap_order_expression_tiebreaks_with_primary_keys() {
        // A sort column that is the whole primary key already orders uniquely.
        assert_eq!(
            sorted_cap_order_expression("id", true, &["id".to_string()], &DatabaseType::Mysql, None),
            "`id` DESC"
        );
        // A non-key sort column gets the key as an ascending tiebreaker, so a tie
        // at the cap boundary keeps the same rows on every run.
        assert_eq!(
            sorted_cap_order_expression("updated_at", false, &["id".to_string()], &DatabaseType::Mysql, None),
            "`updated_at` ASC, `id` ASC"
        );
        // Composite keys contribute only the parts the sort column does not cover.
        assert_eq!(
            sorted_cap_order_expression(
                "id",
                true,
                &["tenant".to_string(), "id".to_string()],
                &DatabaseType::Mysql,
                None
            ),
            "`id` DESC, `tenant` ASC"
        );
        // No key: the sort column alone; ties fall back to the engine order and
        // the dialog warns about run-to-run differences.
        assert_eq!(
            sorted_cap_order_expression("created_at", true, &[], &DatabaseType::Mysql, None),
            "`created_at` DESC"
        );
        // Postgres quotes with double quotes; the tiebreak rule is dialect-agnostic.
        assert_eq!(
            sorted_cap_order_expression("updated_at", true, &["id".to_string()], &DatabaseType::Postgres, None),
            "\"updated_at\" DESC, \"id\" ASC"
        );
    }

    #[test]
    fn row_limit_sort_column_is_gated_by_row_limit_and_column_presence() {
        let mut request = export_request(true, true, true, Vec::new());
        request.row_limit_sort_column = Some("updated_at".to_string());
        let columns = vec!["id".to_string(), "updated_at".to_string()];

        assert_eq!(matched_row_limit_sort_column(&request, &columns), None);
        request.row_limit_per_table = Some(100);
        assert_eq!(matched_row_limit_sort_column(&request, &columns), Some("updated_at".to_string()));
        request.row_limit_sort_column = Some("missing".to_string());
        assert_eq!(matched_row_limit_sort_column(&request, &columns), None);
    }

    #[test]
    fn native_stream_sql_pushes_limits_for_supported_dialects() {
        let mysql = "SELECT id FROM items ORDER BY grp ASC";
        assert_eq!(
            database_export_stream_sql(mysql, &DatabaseType::Mysql, Some(500)),
            ("SELECT id FROM items ORDER BY grp ASC LIMIT 500".to_string(), true)
        );
        assert_eq!(
            database_export_stream_sql(mysql, &DatabaseType::Postgres, Some(500)),
            ("SELECT id FROM items ORDER BY grp ASC LIMIT 500".to_string(), true)
        );
        let sqlserver = "SELECT id FROM items ORDER BY grp DESC";
        assert_eq!(
            database_export_stream_sql(sqlserver, &DatabaseType::SqlServer, Some(500)),
            ("SELECT TOP (500) id FROM items ORDER BY grp DESC".to_string(), true)
        );
        assert_eq!(database_export_stream_sql(mysql, &DatabaseType::Mysql, None), (mysql.to_string(), false));
        assert_eq!(
            database_export_stream_sql("select id from items", &DatabaseType::SqlServer, Some(500)),
            ("select id from items".to_string(), false)
        );
        assert_eq!(database_export_driver_row_limit(Some(500), true), None);
        assert_eq!(database_export_driver_row_limit(Some(500), false), Some(500));
    }

    #[test]
    fn native_stream_order_expression_preserves_primary_key_order_without_sort_column() {
        let composite_pk = vec!["tenant_id".to_string(), "id".to_string()];
        assert_eq!(
            native_stream_order_expression(None, false, &composite_pk, true, &DatabaseType::Mysql, None),
            Some("`tenant_id` ASC, `id` ASC".to_string())
        );
        assert_eq!(
            native_stream_order_expression(None, false, &composite_pk, true, &DatabaseType::Postgres, None),
            Some("\"tenant_id\" ASC, \"id\" ASC".to_string())
        );
        assert_eq!(
            native_stream_order_expression(None, false, &composite_pk, true, &DatabaseType::SqlServer, None),
            Some("[tenant_id] ASC, [id] ASC".to_string())
        );
        assert_eq!(native_stream_order_expression(None, false, &composite_pk, false, &DatabaseType::Mysql, None), None);
        assert_eq!(native_stream_order_expression(None, false, &[], true, &DatabaseType::Mysql, None), None);
        assert_eq!(
            native_stream_order_expression(Some("grp"), true, &composite_pk, false, &DatabaseType::Mysql, None),
            Some("`grp` DESC, `tenant_id` ASC, `id` ASC".to_string())
        );
    }

    #[test]
    fn snapshot_capped_select_sql_preserves_composite_primary_key_order_when_sort_column_omitted_or_missing() {
        let base_pg = "SELECT \"tenant_id\", \"id\", \"label\" FROM \"public\".\"items\"";
        let base_mysql = "SELECT `tenant_id`, `id`, `label` FROM `items`";
        let columns = vec!["tenant_id".to_string(), "id".to_string(), "label".to_string()];
        let composite_pk = vec!["tenant_id".to_string(), "id".to_string()];

        // Omitted sort column still orders by composite primary key before LIMIT.
        let mut omitted = export_request(false, true, false, Vec::new());
        omitted.row_limit_per_table = Some(2);
        omitted.row_limit_sort_column = None;
        let matched = matched_row_limit_sort_column(&omitted, &columns);
        assert_eq!(matched, None);
        assert_eq!(
            snapshot_capped_select_sql(base_pg, matched.as_deref(), false, &composite_pk, true, &DatabaseType::Postgres, None, 2),
            "SELECT \"tenant_id\", \"id\", \"label\" FROM \"public\".\"items\" ORDER BY \"tenant_id\" ASC, \"id\" ASC LIMIT 2"
        );
        assert_eq!(
            snapshot_capped_select_sql(
                base_mysql,
                matched.as_deref(),
                false,
                &composite_pk,
                true,
                &DatabaseType::Mysql,
                None,
                2
            ),
            "SELECT `tenant_id`, `id`, `label` FROM `items` ORDER BY `tenant_id` ASC, `id` ASC LIMIT 2"
        );

        // Missing sort column falls back to the same composite primary key order and emits fallback comment.
        let mut missing = export_request(false, true, false, Vec::new());
        missing.row_limit_per_table = Some(2);
        missing.row_limit_sort_column = Some("nonexistent".to_string());
        let matched_missing = matched_row_limit_sort_column(&missing, &columns);
        assert_eq!(matched_missing, None);
        let mut comment = Vec::new();
        write_row_limit_sort_fallback_comment(&mut comment, &missing, "items", matched_missing.as_deref()).unwrap();
        assert!(String::from_utf8(comment).unwrap().contains("sort column 'nonexistent' not found"));
        assert_eq!(
            snapshot_capped_select_sql(
                base_pg,
                matched_missing.as_deref(),
                false,
                &composite_pk,
                true,
                &DatabaseType::Postgres,
                None,
                2,
            ),
            "SELECT \"tenant_id\", \"id\", \"label\" FROM \"public\".\"items\" ORDER BY \"tenant_id\" ASC, \"id\" ASC LIMIT 2"
        );
    }

    fn mock_postgres_connection_config(id: &str, database: &str) -> ConnectionConfig {
        serde_json::from_value(json!({
            "id": id,
            "name": id,
            "db_type": "postgres",
            "host": "127.0.0.1",
            "port": 5432,
            "username": "postgres",
            "password": "",
            "database": database,
            "save_password": true
        }))
        .expect("mock postgres connection config")
    }

    struct SchemaQueryPause {
        started: tokio::sync::oneshot::Sender<()>,
        release: tokio::sync::oneshot::Receiver<()>,
    }

    struct MockPostgresExportConnect {
        pause_schema_query: Arc<tokio::sync::Mutex<Option<SchemaQueryPause>>>,
    }

    impl deadpool_postgres::Connect for MockPostgresExportConnect {
        fn connect(
            &self,
            config: &tokio_postgres::Config,
        ) -> futures::future::BoxFuture<
            '_,
            Result<(tokio_postgres::Client, tokio::task::JoinHandle<()>), tokio_postgres::Error>,
        > {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};

            let mut config = config.clone();
            config.user("test").ssl_mode(tokio_postgres::config::SslMode::Disable);
            let pause_schema_query = Arc::clone(&self.pause_schema_query);
            Box::pin(async move {
                let (client_socket, mut server_socket) = tokio::io::duplex(8192);
                tokio::spawn(async move {
                    let Ok(startup_length) = server_socket.read_u32().await else {
                        return;
                    };
                    let mut startup = vec![0; startup_length.saturating_sub(4) as usize];
                    if server_socket.read_exact(&mut startup).await.is_err() {
                        return;
                    }
                    if server_socket.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I").await.is_err() {
                        return;
                    }
                    let mut statement = String::new();
                    while let Ok(message_type) = server_socket.read_u8().await {
                        let Ok(length) = server_socket.read_u32().await else {
                            break;
                        };
                        let mut payload = vec![0; length.saturating_sub(4) as usize];
                        if server_socket.read_exact(&mut payload).await.is_err() {
                            break;
                        }
                        let (response_type, response) = match message_type {
                            b'P' => {
                                if let Some(parsed) = payload
                                    .split(|byte| *byte == 0)
                                    .nth(1)
                                    .and_then(|sql_bytes| String::from_utf8(sql_bytes.to_vec()).ok())
                                {
                                    statement = parsed;
                                }
                                (b'1', Vec::new())
                            }
                            b'B' => (b'2', Vec::new()),
                            b'D' => {
                                if payload.first() == Some(&b'S')
                                    && server_socket.write_all(b"t\0\0\0\x06\0\0").await.is_err()
                                {
                                    break;
                                }
                                (b'n', Vec::new())
                            }
                            b'E' => {
                                let pause_slot = if statement.contains("pg_catalog.pg_namespace") {
                                    pause_schema_query.lock().await.take()
                                } else {
                                    None
                                };
                                if let Some(pause) = pause_slot {
                                    let _ = pause.started.send(());
                                    let _ = pause.release.await;
                                }
                                let tag = if statement.starts_with("BEGIN") {
                                    "BEGIN"
                                } else if statement.starts_with("ROLLBACK") {
                                    "ROLLBACK"
                                } else {
                                    "SELECT 0"
                                };
                                (b'C', format!("{tag}\0").into_bytes())
                            }
                            b'Q' => {
                                if server_socket.write_all(b"C\0\0\0\x0dSELECT 0\0").await.is_err() {
                                    break;
                                }
                                (b'Z', vec![b'I'])
                            }
                            b'S' => (b'Z', vec![b'I']),
                            b'C' => (b'3', Vec::new()),
                            b'X' => break,
                            _ => break,
                        };
                        if server_socket.write_u8(response_type).await.is_err()
                            || server_socket.write_u32((response.len() + 4) as u32).await.is_err()
                            || server_socket.write_all(&response).await.is_err()
                        {
                            break;
                        }
                    }
                });
                let (client, connection) = config.connect_raw(client_socket, tokio_postgres::NoTls).await?;
                let task = tokio::spawn(async move {
                    let _ = connection.await;
                });
                Ok((client, task))
            })
        }
    }

    #[tokio::test]
    async fn postgres_snapshot_cancel_during_schema_discovery_removes_transaction_session() {
        let scratch_dir = tempfile::tempdir().unwrap();
        let state = test_app_state(scratch_dir.path()).await;
        let config = mock_postgres_connection_config("pg-snap-cancel", "testdb");
        state.configs.write().await.insert(config.id.clone(), config.clone());

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (_release_tx, release_rx) = tokio::sync::oneshot::channel();
        let manager = deadpool_postgres::Manager::from_connect(
            tokio_postgres::Config::new(),
            MockPostgresExportConnect {
                pause_schema_query: Arc::new(tokio::sync::Mutex::new(Some(SchemaQueryPause {
                    started: started_tx,
                    release: release_rx,
                }))),
            },
            deadpool_postgres::ManagerConfig::default(),
        );
        let pool = deadpool_postgres::Pool::builder(manager).max_size(1).build().unwrap();
        state
            .insert_connection_pool("pg-snap-cancel:testdb".to_string(), PoolKind::Postgres(pool.clone()), &config)
            .await
            .unwrap();

        let export_id = format!("pg-snap-cancel-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        let state = Arc::new(state);
        let task_state = Arc::clone(&state);
        let task_export_id = export_id.clone();
        let task = tokio::spawn(async move {
            begin_database_backup_snapshot_core_for_export(
                &task_state,
                "pg-snap-cancel",
                "testdb",
                Some(&task_export_id),
            )
            .await
        });

        tokio::time::timeout(std::time::Duration::from_secs(2), started_rx)
            .await
            .expect("schema discovery query should start")
            .expect("schema discovery signal");
        assert_eq!(
            state.transaction_sessions.read().await.len(),
            1,
            "BEGIN should have registered the snapshot transaction session before schema discovery"
        );

        set_export_cancelled(&export_id).await;
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("cancelled snapshot init should finish promptly")
            .expect("snapshot init task should not panic");
        assert_eq!(result.unwrap_err(), EXPORT_CANCELLED_ERROR);
        assert!(
            state.transaction_sessions.read().await.is_empty(),
            "cancelling PostgreSQL schema discovery must immediately remove the transaction session"
        );
        assert_eq!(pool.status().size, 0, "a stalled connection must not be recycled");
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            let next = pool.get().await.expect("replacement connection");
            next.execute_typed("SELECT 1", &[]).await.expect("replacement query");
        })
        .await
        .expect("a new query must not queue behind the stalled schema discovery");
        clear_export_cancelled(&export_id).await;
    }

    #[tokio::test]
    async fn removed_native_stream_pool_never_reports_successful_empty_export() {
        let scratch_dir = tempfile::tempdir().unwrap();
        let state = test_app_state(scratch_dir.path()).await;
        let config = mock_postgres_connection_config("pg-pool-race", "testdb");
        state.configs.write().await.insert(config.id.clone(), config.clone());

        let manager = deadpool_postgres::Manager::from_connect(
            tokio_postgres::Config::new(),
            MockPostgresExportConnect { pause_schema_query: Arc::new(tokio::sync::Mutex::new(None)) },
            deadpool_postgres::ManagerConfig::default(),
        );
        let pool = deadpool_postgres::Pool::builder(manager).max_size(2).build().unwrap();
        let pool_key = "pg-pool-race:testdb".to_string();
        state.insert_connection_pool(pool_key.clone(), PoolKind::Postgres(pool), &config).await.unwrap();

        let captured_pool = state.pool_handle(&pool_key).await.expect("pool exists before removal");
        let cancelled = std::sync::atomic::AtomicBool::new(false);
        let cancel_token = CancellationToken::new();

        let attached_result = crate::data::table_export::stream_native_table_rows_on_pool(
            &captured_pool,
            &DatabaseType::Postgres,
            "SELECT \"id\" FROM \"public\".\"items\"",
            None,
            &cancelled,
            cancel_token.clone(),
            |_| Ok(()),
        )
        .await;
        assert_eq!(attached_result, Ok(true), "streaming on the captured pool handle succeeds while attached");

        assert!(state.detach_pool_by_key(&pool_key, false).await, "pool should detach cleanly");
        assert!(state.pool_handle(&pool_key).await.is_none());
        if let PoolKind::Postgres(ref pg_pool) = captured_pool {
            // `detach_pool_by_key` closes the detached pool asynchronously; close it here
            // deterministically so the assertion below does not race the background task.
            pg_pool.close();
        }

        let missing_lookup = crate::data::table_export::stream_native_table_rows(
            &state,
            &pool_key,
            &DatabaseType::Postgres,
            "SELECT \"id\" FROM \"public\".\"items\"",
            None,
            &cancelled,
            cancel_token.clone(),
            |_| Ok(()),
        )
        .await;
        assert_eq!(missing_lookup, Ok(false), "a second lookup after pool removal returns Ok(false)");

        let normalized = normalize_native_stream_result(missing_lookup, "items");
        assert!(normalized.is_err(), "Ok(false) must never be treated as a successful empty table export");

        let mut strict_output = Vec::new();
        let mut strict_errors = LenientExportErrors::default();
        assert!(
            record_export_error(&mut strict_output, true, normalized.clone().unwrap_err(), &mut strict_errors).is_err(),
            "fail_on_error=true must abort the export when the native stream pool disappears"
        );

        let mut lenient_output = Vec::new();
        let mut lenient_errors = LenientExportErrors::default();
        record_export_error(&mut lenient_output, false, normalized.unwrap_err(), &mut lenient_errors).unwrap();
        assert_eq!(lenient_errors.count, 1);
        assert_eq!(
            String::from_utf8(lenient_output).unwrap(),
            "-- ERROR Native stream connection for table items became unavailable before streaming started\n"
        );

        let detached_handle_result = crate::data::table_export::stream_native_table_rows_on_pool(
            &captured_pool,
            &DatabaseType::Postgres,
            "SELECT \"id\" FROM \"public\".\"items\"",
            None,
            &cancelled,
            cancel_token,
            |_| Ok(()),
        )
        .await;
        assert!(
            detached_handle_result.is_err(),
            "streaming on a detached/closed pool handle must return an error instead of Ok(false): {detached_handle_result:?}"
        );
        assert!(
            normalize_native_stream_result(detached_handle_result, "items").is_err(),
            "normalized detached pool stream must surface an error rather than a successful empty table"
        );
    }

    #[tokio::test]
    async fn row_limit_per_table_zero_is_rejected_without_touching_the_destination() {
        // Zero would export nothing while looking like a successful "limit";
        // refuse it up front as caller error (#14750).
        let scratch_dir = std::env::temp_dir().join(format!("dbx-row-limit-zero-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch_dir).expect("scratch dir");
        let request = DatabaseExportRequest {
            export_id: "row-limit-zero".to_string(),
            connection_id: "missing-connection".to_string(),
            database: "db".to_string(),
            schema: String::new(),
            file_path: scratch_dir.join("should-not-exist.sql").to_string_lossy().into_owned(),
            selected_tables: Vec::new(),
            selected_objects: None,
            excluded_tables: Vec::new(),
            include_structure: false,
            include_data: true,
            include_objects: false,
            include_create_database: false,
            drop_table_if_exists: false,
            omit_database_qualifier: false,
            omit_auto_increment: false,
            preserve_original_language: false,
            fail_on_error: false,
            prevent_overwrite: false,
            output_compression: Default::default(),
            insert_dialect: Default::default(),
            insert_mode: Default::default(),
            snapshot_session_id: None,
            batch_size: 100,
            split_max_mb: None,
            row_limit_per_table: Some(0),
            row_limit_sort_column: None,
            row_limit_sort_descending: false,
        };
        let state = Arc::new(test_app_state(&scratch_dir).await);
        let error = crate::data::database_export::export_database_sql_core(&state, &request, |_| {}).await;
        assert!(error.is_err(), "a zero row limit must be rejected");
        assert!(error.unwrap_err().contains("row_limit_per_table"), "error should name the field");
        assert!(!std::path::Path::new(&request.file_path).exists(), "no destination file may be created");
    }

    #[test]
    fn database_export_query_options_preserve_connection_timeout() {
        let options = database_export_query_options_for_timeout(7, "database-export-session", Some(500));

        assert_eq!(options.timeout_secs, Some(7));
        assert_eq!(options.max_rows, Some(500));
        assert_eq!(options.client_session_id.as_deref(), Some("database-export-session"));

        let unlimited = database_export_query_options_for_timeout(0, "database-export-session", None);
        assert_eq!(unlimited.timeout_secs, Some(0));
        assert_eq!(unlimited.max_rows, None);
    }

    #[tokio::test]
    async fn await_export_operation_drops_pending_metadata_after_cancel() {
        let export_id = format!("cancel-pending-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        let task_export_id = export_id.clone();
        let task = tokio::spawn(async move {
            await_export_operation(
                &task_export_id,
                Box::pin(async {
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    Ok::<_, String>(())
                }),
            )
            .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        set_export_cancelled(&export_id).await;
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("cancellation should stop a pending metadata future")
            .expect("cancellation task should not panic");
        assert_eq!(result, Err(EXPORT_CANCELLED_ERROR.to_string()));
        clear_export_cancelled(&export_id).await;
    }

    #[tokio::test]
    async fn postgres_pending_comment_query_cancel_is_never_a_lenient_error() {
        for strict in [true, false] {
            let export_id = format!("cancel-view-comments-{}", uuid::Uuid::new_v4());
            let task_export_id = export_id.clone();
            let (started, pending) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let result = await_export_operation(
                    &task_export_id,
                    Box::pin(async move {
                        started.send(()).unwrap();
                        std::future::pending::<Result<String, String>>().await
                    }),
                )
                .await;
                let mut file = Vec::new();
                let mut errors = LenientExportErrors::default();
                let result = super::postgres_view_comments_or_definition(
                    result,
                    "CREATE VIEW v AS SELECT 1;".into(),
                    "v",
                    &mut file,
                    strict,
                    &mut errors,
                );
                (result, file, errors.count)
            });
            pending.await.unwrap();
            set_export_cancelled(&export_id).await;
            let (result, file, errors) = tokio::time::timeout(std::time::Duration::from_secs(1), task)
                .await
                .expect("pending comment query must cancel promptly")
                .unwrap();
            clear_export_cancelled(&export_id).await;
            assert_eq!(result, Err(EXPORT_CANCELLED_ERROR.to_string()));
            assert!(file.is_empty(), "cancellation must not write an ERROR marker or definition");
            assert_eq!(errors, 0, "cancellation is not an incomplete metadata export");
        }
    }

    #[tokio::test]
    async fn await_export_operation_preserves_completed_metadata() {
        let export_id = format!("complete-metadata-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        let result = await_export_operation(&export_id, Box::pin(async { Ok::<_, String>(42_u32) })).await;
        assert_eq!(result, Ok(42));
    }

    #[tokio::test]
    async fn await_export_stream_signals_cancel_and_waits_for_cleanup() {
        let export_id = format!("cancel-stream-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        let cancel_token = CancellationToken::new();
        let stream_cancel_token = cancel_token.clone();
        let cleaned = Arc::new(AtomicBool::new(false));
        let cleaned_after_cancel = cleaned.clone();
        let task_export_id = export_id.clone();
        let task = tokio::spawn(async move {
            await_export_stream_operation(&task_export_id, &cancel_token, async move {
                stream_cancel_token.cancelled().await;
                cleaned_after_cancel.store(true, Ordering::SeqCst);
                Err::<(), _>(crate::query::QUERY_CANCELED.to_string())
            })
            .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        set_export_cancelled(&export_id).await;
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("export stream cancellation should finish cleanup")
            .expect("cancellation task should not panic");

        assert_eq!(result, Err(EXPORT_CANCELLED_ERROR.to_string()));
        assert!(cleaned.load(Ordering::SeqCst));
        clear_export_cancelled(&export_id).await;
    }

    #[tokio::test]
    async fn await_export_stream_prioritizes_existing_cancel_over_completion() {
        let export_id = format!("cancel-ready-stream-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        set_export_cancelled(&export_id).await;
        let cancel_token = CancellationToken::new();

        let result = await_export_stream_operation(&export_id, &cancel_token, async { Ok::<_, String>(42) }).await;

        assert_eq!(result, Err(EXPORT_CANCELLED_ERROR.to_string()));
        assert!(cancel_token.is_cancelled());
        clear_export_cancelled(&export_id).await;
    }

    #[tokio::test]
    async fn await_export_stream_preserves_normal_completion() {
        let export_id = format!("complete-stream-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        let cancel_token = CancellationToken::new();

        let result = await_export_stream_operation(&export_id, &cancel_token, async { Ok::<_, String>(42) }).await;

        assert_eq!(result, Ok(42));
        assert!(!cancel_token.is_cancelled());
    }

    #[tokio::test]
    async fn non_postgres_snapshot_batches_keep_existing_cancel_check() {
        let export_id = format!("cancel-non-postgres-batch-{}", uuid::Uuid::new_v4());
        clear_export_cancelled(&export_id).await;
        set_export_cancelled(&export_id).await;

        assert!(snapshot_batch_cancelled(&DatabaseType::Mysql, &export_id));
        assert!(!snapshot_batch_cancelled(&DatabaseType::Postgres, &export_id));

        clear_export_cancelled(&export_id).await;
    }

    #[test]
    fn cancelled_progress_is_terminal_and_has_no_error() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        emit_database_export_cancelled(&|progress| sink.lock().unwrap().push(progress), "export-1", "seq", 3, 9, 17);

        let progress = events.lock().unwrap().pop().expect("cancelled progress");
        assert_eq!(progress.export_id, "export-1");
        assert_eq!(progress.current_object, "seq");
        assert_eq!(progress.object_index, 3);
        assert_eq!(progress.total_objects, 9);
        assert_eq!(progress.rows_exported, 17);
        assert!(matches!(progress.status, ExportStatus::Cancelled));
        assert!(progress.error.is_none());
        assert!(!progress.preparing);
    }

    fn table(name: &str, table_type: &str) -> TableInfo {
        TableInfo {
            name: name.to_string(),
            table_type: table_type.to_string(),
            valid: None,
            comment: None,
            parent_schema: None,
            parent_name: None,
        }
    }

    fn routine(name: &str, signature: &str) -> ObjectInfo {
        ObjectInfo {
            name: name.to_string(),
            object_type: "FUNCTION".to_string(),
            schema: Some("public".to_string()),
            valid: None,
            signature: Some(signature.to_string()),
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

    fn export_request(
        include_structure: bool,
        include_data: bool,
        include_objects: bool,
        selected_tables: Vec<String>,
    ) -> DatabaseExportRequest {
        DatabaseExportRequest {
            export_id: "export-1".to_string(),
            connection_id: "connection-1".to_string(),
            database: "database-1".to_string(),
            schema: "public".to_string(),
            file_path: "export.sql".to_string(),
            selected_tables,
            selected_objects: None,
            excluded_tables: Vec::new(),
            include_structure,
            include_data,
            include_objects,
            include_create_database: false,
            drop_table_if_exists: false,
            omit_auto_increment: false,
            omit_database_qualifier: false,
            fail_on_error: false,
            prevent_overwrite: false,
            output_compression: Default::default(),
            insert_dialect: Default::default(),
            insert_mode: Default::default(),
            snapshot_session_id: None,
            batch_size: 1000,
            split_max_mb: None,
            row_limit_per_table: None,
            row_limit_sort_column: None,
            row_limit_sort_descending: false,
            preserve_original_language: false,
        }
    }

    #[test]
    fn database_export_request_defaults_to_source_insert_dialect_and_accepts_standard() {
        let mut payload = json!({
            "exportId": "export-1",
            "connectionId": "connection-1",
            "database": "app",
            "schema": "dbo",
            "filePath": "app.sql",
            "includeStructure": false,
            "includeData": true,
            "includeObjects": false,
            "batchSize": 1000
        });

        let legacy: DatabaseExportRequest =
            serde_json::from_value(payload.clone()).expect("deserialize legacy database export request");
        assert_eq!(legacy.insert_dialect, SqlInsertDialect::Source);

        payload["insertDialect"] = json!("standard");
        let standard: DatabaseExportRequest =
            serde_json::from_value(payload).expect("deserialize Standard SQL database export request");
        assert_eq!(standard.insert_dialect, SqlInsertDialect::Standard);
        assert_eq!(serde_json::to_value(standard).unwrap()["insertDialect"], json!("standard"));
    }

    #[test]
    fn gzip_export_writer_finishes_a_readable_stream() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.sql.gz");
        let file = std::fs::File::create(&path).unwrap();
        let mut writer = DatabaseExportWriter::Gzip(Box::new(flate2::write::GzEncoder::new(
            std::io::BufWriter::new(file),
            flate2::Compression::default(),
        )));
        writer.write_all(b"SELECT 1;\n").unwrap();
        writer.finish("backup.sql").unwrap();

        let mut output = String::new();
        flate2::read::GzDecoder::new(std::fs::File::open(path).unwrap()).read_to_string(&mut output).unwrap();
        assert_eq!(output, "SELECT 1;\n");
    }

    #[tokio::test]
    async fn scheduled_backup_destination_tracking_grants_ownership_only_after_create_new() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tracked.sql");
        let state = Arc::new(test_app_state(directory.path()).await);
        let mut request = export_request(true, true, true, Vec::new());
        request.file_path = path.to_string_lossy().into_owned();
        request.prevent_overwrite = true;
        let created = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = super::track_backup_destination(
            path.clone(),
            created.clone(),
            create_database_export_writer(&state, &request),
        )
        .await
        .unwrap();
        assert!(created.load(std::sync::atomic::Ordering::Relaxed));
        drop(writer);
        std::fs::write(&path, b"keep existing").unwrap();
        let collision = Arc::new(std::sync::atomic::AtomicBool::new(false));
        assert!(super::track_backup_destination(
            path.clone(),
            collision.clone(),
            create_database_export_writer(&state, &request)
        )
        .await
        .is_err());
        assert!(!collision.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(std::fs::read(path).unwrap(), b"keep existing");
    }

    #[tokio::test]
    async fn backup_writers_write_after_the_destination_identity_check() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(directory.path()).await);
        for (name, split_max_mb) in [("plain.sql", None), ("split.sql", Some(1))] {
            let path = directory.path().join(name);
            let mut request = export_request(true, true, true, Vec::new());
            request.file_path = path.to_string_lossy().into_owned();
            request.split_max_mb = split_max_mb;

            let mut writer = create_database_export_writer(&state, &request).await.expect("writer");
            writer.write_all(b"SELECT 1;\n").unwrap();
            writer.finish(name).unwrap();

            assert!(path.is_file(), "{name} should exist after a successful write");
        }
    }

    #[tokio::test]
    async fn backup_writer_does_not_overwrite_an_existing_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("existing.sql");
        std::fs::write(&path, b"keep me").unwrap();
        let state = Arc::new(test_app_state(directory.path()).await);
        let mut request = export_request(true, true, true, Vec::new());
        request.file_path = path.to_string_lossy().to_string();
        request.prevent_overwrite = true;

        let error = match create_database_export_writer(&state, &request).await {
            Ok(_) => panic!("existing backup should not be overwritten"),
            Err(error) => error,
        };

        assert!(error.contains("already exists"));
        assert_eq!(std::fs::read(&path).unwrap(), b"keep me");
    }

    #[test]
    fn export_progress_total_counts_only_requested_object_categories() {
        let counts = DatabaseExportObjectCounts {
            tables: 2,
            views: 1,
            sequences: 2,
            extensions: 1,
            enums: 1,
            procedures: 1,
            functions: 1,
            triggers: 2,
            events: 1,
            ..Default::default()
        };

        let cases = [
            ("structure", export_request(true, false, false, Vec::new()), 6),
            ("data", export_request(false, true, false, Vec::new()), 2),
            ("objects", export_request(false, false, true, Vec::new()), 8),
            ("all", export_request(true, true, true, Vec::new()), 12),
            ("nothing", export_request(false, false, false, Vec::new()), 0),
        ];

        for (name, request, expected) in cases {
            assert_eq!(database_export_total_objects(&request, &counts), expected, "{name}");
        }
    }

    #[test]
    fn mysql_database_export_preamble_preserves_database_settings() {
        assert_eq!(
            mysql_database_export_preamble("app`db", Some("utf8mb4"), Some("utf8mb4_unicode_ci")),
            "CREATE DATABASE IF NOT EXISTS `app``db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\nUSE `app``db`;\n"
        );
        assert_eq!(
            mysql_database_export_preamble("app", None, None),
            "CREATE DATABASE IF NOT EXISTS `app`;\nUSE `app`;\n"
        );
    }

    #[test]
    fn export_progress_total_counts_selected_routines_but_not_schema_wide_objects() {
        // Counts are already filtered to the selection before workload
        // calculation, so selected routines count while triggers/events stay out.
        let counts = DatabaseExportObjectCounts {
            tables: 1,
            views: 1,
            sequences: 1,
            extensions: 1,
            enums: 1,
            procedures: 4,
            functions: 5,
            triggers: 2,
            events: 3,
            ..Default::default()
        };
        let mut request = object_selection_request(vec![
            selected_object("TABLE", "users", None),
            selected_object("FUNCTION", "refresh_cache", None),
        ]);
        request.include_structure = true;
        request.include_data = true;
        assert_eq!(database_export_total_objects(&request, &counts), 14);

        // A table-name selection collects no routines, so none are counted either.
        let table_names = export_request(true, true, true, vec!["users".to_string()]);
        assert_eq!(database_export_total_objects(&table_names, &counts), 5);
    }

    #[test]
    fn export_progress_total_counts_collected_standalone_sequences_and_packages() {
        // These lists are only filled when their objects are exported, so they always
        // count, including the objects-only export that used to report 10/7 (#13940).
        let counts = DatabaseExportObjectCounts {
            views: 2,
            standalone_sequences: 3,
            procedures: 3,
            functions: 2,
            packages: 4,
            ..Default::default()
        };

        assert_eq!(database_export_total_objects(&export_request(false, false, true, Vec::new()), &counts), 14);
    }

    fn selected_object(object_type: &str, name: &str, signature: Option<&str>) -> super::DatabaseExportSelectedObject {
        super::DatabaseExportSelectedObject {
            object_type: object_type.to_string(),
            name: name.to_string(),
            signature: signature.map(str::to_string),
        }
    }

    fn object_selection_request(objects: Vec<super::DatabaseExportSelectedObject>) -> DatabaseExportRequest {
        let mut request = export_request(false, false, true, Vec::new());
        request.selected_objects = Some(objects);
        request
    }

    fn routine_object(object_type: &str, name: &str, signature: Option<&str>) -> ObjectInfo {
        ObjectInfo {
            object_type: object_type.to_string(),
            signature: signature.map(str::to_string),
            ..routine(name, "")
        }
    }

    #[test]
    fn routines_and_packages_follow_include_objects_and_typed_selections() {
        use super::{exports_database_routines, exports_package_objects};

        let picked = || vec![selected_object("PROCEDURE", "PRC_CLEAR_ORDERS", None)];
        let cases = [
            (
                "objects only, object browser selection",
                DatabaseType::Oracle,
                object_selection_request(picked()),
                true,
                true,
            ),
            (
                "objects only, whole schema",
                DatabaseType::Oracle,
                export_request(false, false, true, Vec::new()),
                true,
                true,
            ),
            // Table names carry no type, so they must not pull in routines of the same name.
            (
                "table name selection",
                DatabaseType::Oracle,
                export_request(true, true, true, vec!["ORDERS".to_string()]),
                false,
                false,
            ),
            ("structure only", DatabaseType::Oracle, export_request(true, false, false, Vec::new()), false, false),
            ("oceanbase oracle", DatabaseType::OceanbaseOracle, object_selection_request(picked()), true, true),
            ("dameng", DatabaseType::Dameng, object_selection_request(picked()), true, true),
            ("postgres has no packages", DatabaseType::Postgres, object_selection_request(picked()), true, false),
        ];
        for (name, db_type, request, routines, packages) in cases {
            assert_eq!(exports_database_routines(&request), routines, "{name}");
            assert_eq!(exports_package_objects(&request, db_type), packages, "{name}");
        }
    }

    #[test]
    fn selections_match_objects_by_type_name_and_signature() {
        use super::{DatabaseExportObjectKind as Kind, DatabaseExportSelection};

        let orders_table = selected_object("TABLE", "orders", None);
        let orders_function = selected_object("FUNCTION", "orders", Some("integer"));
        let cases = [
            (
                "a table does not select a function of the same name",
                object_selection_request(vec![orders_table.clone()]),
                Kind::Function,
                routine_object("FUNCTION", "orders", Some("integer")),
                false,
            ),
            (
                "a function does not select a procedure of the same name",
                object_selection_request(vec![selected_object("FUNCTION", "sync", None)]),
                Kind::Procedure,
                routine_object("PROCEDURE", "sync", None),
                false,
            ),
            (
                "a picked overload selects that overload",
                object_selection_request(vec![orders_function.clone()]),
                Kind::Function,
                routine_object("FUNCTION", "orders", Some(" integer ")),
                true,
            ),
            (
                "a picked overload does not select another one",
                object_selection_request(vec![orders_function.clone()]),
                Kind::Function,
                routine_object("FUNCTION", "orders", Some("integer, text")),
                false,
            ),
            (
                "a routine picked without a signature selects every overload",
                object_selection_request(vec![selected_object("PROCEDURE", "PRC_CLEAR_ORDERS", None)]),
                Kind::Procedure,
                routine_object("PROCEDURE", "PRC_CLEAR_ORDERS", Some("p_days NUMBER")),
                true,
            ),
            (
                "a package selects its body",
                object_selection_request(vec![selected_object("PACKAGE", "PKG_ORDER", None)]),
                Kind::PackageBody,
                routine_object("PACKAGE BODY", "PKG_ORDER", None),
                true,
            ),
            (
                "a package body does not select its spec",
                object_selection_request(vec![selected_object("PACKAGE_BODY", "PKG_ORDER", None)]),
                Kind::Package,
                routine_object("PACKAGE", "PKG_ORDER", None),
                false,
            ),
            (
                "a sequence is matched as a sequence",
                object_selection_request(vec![selected_object("SEQUENCE", "SEQ_ORDER", None)]),
                Kind::Sequence,
                routine_object("SEQUENCE", "SEQ_ORDER", None),
                true,
            ),
            (
                "table names do not select a routine of the same name",
                export_request(true, true, true, vec!["orders".to_string()]),
                Kind::Function,
                routine_object("FUNCTION", "orders", None),
                false,
            ),
            (
                "table names still select a standalone sequence",
                export_request(true, false, true, vec!["SEQ_ORDER".to_string()]),
                Kind::Sequence,
                routine_object("SEQUENCE", "SEQ_ORDER", None),
                true,
            ),
            (
                "the whole schema selects everything",
                export_request(false, false, true, Vec::new()),
                Kind::Function,
                routine_object("FUNCTION", "orders", None),
                true,
            ),
        ];
        for (name, request, kind, object, expected) in cases {
            assert_eq!(
                DatabaseExportSelection::from_request(&request).includes_object(kind, &object),
                expected,
                "{name}"
            );
        }

        let functions_only = DatabaseExportSelection::from_request(&object_selection_request(vec![orders_function]));
        assert!(!functions_only.includes_relation("orders"), "a function does not select a table of the same name");
        assert!(functions_only.relation_names().is_empty());
        let tables_and_views = DatabaseExportSelection::from_request(&object_selection_request(vec![
            orders_table,
            selected_object("VIEW", "v_orders", None),
            selected_object("MATERIALIZED_VIEW", "mv_orders", None),
        ]));
        for relation in ["orders", "v_orders", "mv_orders"] {
            assert!(tables_and_views.includes_relation(relation), "{relation}");
        }
    }

    #[test]
    fn postgres_sequences_follow_their_table_or_an_object_browser_pick() {
        use super::exports_postgres_sequence;
        use std::collections::HashSet;

        let none = HashSet::new();
        let orders = HashSet::from(["orders"]);
        let picked = HashSet::from(["invoice_seq".to_string()]);
        let nothing_picked = HashSet::new();
        let cases = [
            ("whole schema, owned", "orders_id_seq", Some("orders"), &none, true, None, true),
            ("whole schema, standalone", "invoice_seq", None, &none, true, None, true),
            ("whole schema without objects, standalone", "invoice_seq", None, &none, false, None, false),
            ("table names, owned by a picked table", "orders_id_seq", Some("orders"), &orders, true, None, true),
            ("table names, standalone", "invoice_seq", None, &orders, true, None, false),
            ("object pick, standalone", "invoice_seq", None, &none, true, Some(&picked), true),
            ("object pick, other standalone", "other_seq", None, &none, true, Some(&picked), false),
            ("object pick without objects", "invoice_seq", None, &none, false, Some(&picked), false),
            (
                "object pick, owned by an unpicked table",
                "orders_id_seq",
                Some("orders"),
                &none,
                true,
                Some(&picked),
                false,
            ),
            (
                "object pick, owned by a picked table",
                "orders_id_seq",
                Some("orders"),
                &orders,
                true,
                Some(&nothing_picked),
                true,
            ),
        ];
        for (name, sequence, owner, selected_tables, include_objects, selected_sequences, expected) in cases {
            assert_eq!(
                exports_postgres_sequence(
                    sequence,
                    owner,
                    selected_tables,
                    &none,
                    true,
                    include_objects,
                    selected_sequences,
                ),
                expected,
                "{name}"
            );
        }

        // Objects-only exports skip owned sequences. Data-only exports opt in
        // to owned sequences for the tables whose rows are actually exported.
        let without_structure_cases = [
            ("objects only whole schema, standalone", "invoice_seq", None, &none, true, None, true),
            ("objects only whole schema, owned", "orders_id_seq", Some("orders"), &none, true, None, false),
            ("objects only table selection, standalone", "invoice_seq", None, &orders, true, None, false),
            ("objects only table selection, owned", "orders_id_seq", Some("orders"), &orders, true, None, false),
            ("objects only object pick, standalone", "invoice_seq", None, &none, true, Some(&picked), true),
            ("without structure or objects, standalone", "invoice_seq", None, &none, false, None, false),
        ];
        for (name, sequence, owner, selected_tables, include_objects, selected_sequences, expected) in
            without_structure_cases
        {
            assert_eq!(
                exports_postgres_sequence(
                    sequence,
                    owner,
                    selected_tables,
                    &none,
                    false,
                    include_objects,
                    selected_sequences,
                ),
                expected,
                "{name}"
            );
        }
    }

    #[test]
    fn database_export_list_object_types_narrows_postgres_to_routines() {
        use super::database_export_list_object_types;

        assert_eq!(
            database_export_list_object_types(DatabaseType::Postgres, true, true, false, false),
            Some(vec!["PROCEDURE".to_string(), "FUNCTION".to_string()])
        );
        assert_eq!(
            database_export_list_object_types(DatabaseType::OpenGauss, true, true, false, false),
            Some(vec!["PROCEDURE".to_string(), "FUNCTION".to_string()])
        );
        // MySQL needs triggers/events, Oracle needs packages/sequences, Kingbase needs sequences.
        assert_eq!(database_export_list_object_types(DatabaseType::Mysql, true, true, false, false), None);
        assert_eq!(database_export_list_object_types(DatabaseType::Oracle, true, true, true, true), None);
        assert_eq!(database_export_list_object_types(DatabaseType::Kingbase, true, true, true, false), None);
    }

    #[test]
    fn object_selections_never_fall_back_to_the_whole_schema() {
        use super::{exports_oracle_sequence_objects, exports_schema_wide_objects, exports_whole_schema};

        let mut request = object_selection_request(vec![selected_object("FUNCTION", "orders", None)]);
        request.include_structure = true;
        assert!(!exports_whole_schema(&request));
        assert!(!exports_schema_wide_objects(&request));
        assert!(!exports_oracle_sequence_objects(&request, DatabaseType::Oracle));

        let empty: DatabaseExportRequest = serde_json::from_value(json!({
            "exportId": "export-1",
            "connectionId": "connection-1",
            "database": "app",
            "schema": "public",
            "filePath": "app.sql",
            "selectedObjects": [],
            "includeStructure": false,
            "includeData": false,
            "includeObjects": true,
            "batchSize": 1000
        }))
        .expect("deserialize an empty object selection");
        assert_eq!(empty.selected_objects, Some(Vec::new()));
        assert!(!exports_whole_schema(&empty), "an empty selection is not the whole schema");
    }

    #[tokio::test]
    async fn empty_object_selection_is_rejected_before_exporting() {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(test_app_state(directory.path()).await);
        let mut request = object_selection_request(Vec::new());
        request.file_path = directory.path().join("empty.sql").to_string_lossy().into_owned();

        let error = super::export_database_sql_core(&state, &request, |_| {}).await.unwrap_err();

        assert_eq!(error, "No objects are selected for export");
        assert!(!directory.path().join("empty.sql").exists());
    }

    #[test]
    fn oracle_sequences_are_exported_with_whole_schema_structure() {
        use super::{exports_oracle_sequence_objects, is_oracle_identity_sequence};

        let cases = [
            ("structure", DatabaseType::Oracle, export_request(true, false, false, Vec::new()), true),
            ("all", DatabaseType::Oracle, export_request(true, true, true, Vec::new()), true),
            ("data only", DatabaseType::Oracle, export_request(false, true, true, Vec::new()), false),
            (
                "selected tables",
                DatabaseType::Oracle,
                export_request(true, true, true, vec!["ORDERS".to_string()]),
                false,
            ),
            ("postgres", DatabaseType::Postgres, export_request(true, true, true, Vec::new()), false),
            ("oceanbase oracle", DatabaseType::OceanbaseOracle, export_request(true, true, true, Vec::new()), false),
        ];
        for (name, db_type, request, expected) in cases {
            assert_eq!(exports_oracle_sequence_objects(&request, db_type), expected, "{name}");
        }

        assert!(is_oracle_identity_sequence("ISEQ$$_115126"));
        assert!(!is_oracle_identity_sequence("ORDER_SEQ"));
        assert!(!is_oracle_identity_sequence("iseq$$_custom"));
    }

    #[test]
    fn standalone_sequence_export_follows_the_selected_scope() {
        use super::exports_standalone_sequence_objects;

        let cases = [
            ("kingbase include objects", DatabaseType::Kingbase, export_request(false, false, true, Vec::new()), true),
            ("kingbase structure only", DatabaseType::Kingbase, export_request(true, false, false, Vec::new()), false),
            ("vastbase include objects", DatabaseType::Vastbase, export_request(false, false, true, Vec::new()), true),
            ("oracle include objects", DatabaseType::Oracle, export_request(false, false, true, Vec::new()), true),
            ("oracle structure only", DatabaseType::Oracle, export_request(true, false, false, Vec::new()), true),
            (
                "oceanbase oracle include objects",
                DatabaseType::OceanbaseOracle,
                export_request(false, false, true, Vec::new()),
                true,
            ),
            (
                "oceanbase oracle selected sequence",
                DatabaseType::OceanbaseOracle,
                object_selection_request(vec![selected_object("SEQUENCE", "ORDER_SEQ", None)]),
                true,
            ),
            (
                "oceanbase oracle structure only",
                DatabaseType::OceanbaseOracle,
                export_request(true, false, false, Vec::new()),
                false,
            ),
            ("sundb structure only", DatabaseType::Sundb, export_request(true, false, false, Vec::new()), true),
            ("sundb data only", DatabaseType::Sundb, export_request(false, true, false, Vec::new()), false),
            (
                "sundb selected table",
                DatabaseType::Sundb,
                export_request(true, false, false, vec!["ORDERS".to_string()]),
                false,
            ),
            ("postgres include objects", DatabaseType::Postgres, export_request(false, false, true, Vec::new()), false),
            ("mysql include objects", DatabaseType::Mysql, export_request(false, false, true, Vec::new()), false),
        ];
        for (name, db_type, request, expected) in cases {
            assert_eq!(exports_standalone_sequence_objects(&request, db_type), expected, "{name}");
        }
    }

    #[test]
    fn kingbase_view_definition_without_create_is_wrapped() {
        let view_def = "SELECT id, name FROM public.users WHERE active = true";
        let ddl = build_database_export_object_source_sql(
            DatabaseType::Kingbase,
            &ObjectSourceKind::View,
            "v_active_users",
            view_def,
            "public",
            false,
        );
        assert!(ddl.starts_with(
            "CREATE OR REPLACE VIEW \"public\".\"v_active_users\" AS\nSELECT id, name FROM public.users WHERE active = true;"
        ));
    }

    #[test]
    fn agent_sequence_owned_by_is_stripped_from_kingbase_export() {
        let source = "-- auto-generated definition\ncreate sequence permissions_id_seq\n    increment by 1\n    minvalue 1\n    maxvalue 9223372036854775807\n    start with 1\n    no cycle;\n\nalter sequence permissions_id_seq owner to app_user;\n\nalter sequence permissions_id_seq owned by permissions.id;";
        let ddl = build_database_export_object_source_sql(
            DatabaseType::Kingbase,
            &ObjectSourceKind::Sequence,
            "permissions_id_seq",
            source,
            "public",
            false,
        );
        // 独立序列在表之前写入导出文件，owned by 引用的表此时还不存在。
        assert!(!ddl.to_ascii_lowercase().contains("owned by"));
        assert!(ddl.contains("alter sequence permissions_id_seq owner to app_user;"));
        assert!(ddl.contains("create sequence permissions_id_seq"));
    }

    #[test]
    fn kingbase_view_definition_with_create_is_not_double_wrapped() {
        let view_def = "CREATE VIEW \"v_users\" AS SELECT id FROM public.users;";
        let ddl = build_database_export_object_source_sql(
            DatabaseType::Kingbase,
            &ObjectSourceKind::View,
            "v_users",
            view_def,
            "public",
            false,
        );
        assert_eq!(ddl, "CREATE VIEW \"v_users\" AS SELECT id FROM public.users;");
    }

    #[test]
    fn mysql_database_export_drops_triggers_and_events_before_create() {
        let trigger = "CREATE DEFINER=`root`@`%` TRIGGER `trg_orders_ai` AFTER INSERT ON `orders` FOR EACH ROW INSERT INTO audit_log(msg) VALUES ('x')";
        let event =
            "CREATE DEFINER=`root`@`%` EVENT `ev_purge` ON SCHEDULE EVERY 1 DAY DO DELETE FROM audit_log WHERE id < 0";
        // MySQL 系导出会剥离 DEFINER（#12322），所以期望值按剥离后的原文构造。
        let stripped_trigger = strip_mysql_definer(trigger);
        let stripped_event = strip_mysql_definer(event);

        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Mysql,
                &ObjectSourceKind::Trigger,
                "trg_orders_ai",
                trigger,
                "public",
                true
            ),
            format!(
                "DROP TRIGGER IF EXISTS `trg_orders_ai`;\n{}",
                build_export_object_source_sql(DatabaseType::Mysql, ObjectSourceKind::Trigger, &stripped_trigger)
            )
        );
        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Mysql,
                &ObjectSourceKind::Event,
                "ev_purge",
                event,
                "public",
                true
            ),
            format!(
                "DROP EVENT IF EXISTS `ev_purge`;\n{}",
                build_export_object_source_sql(DatabaseType::Mysql, ObjectSourceKind::Event, &stripped_event)
            )
        );
        // Without `dropTableIfExists` the source is written as-is.
        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Mysql,
                &ObjectSourceKind::Trigger,
                "trg_orders_ai",
                trigger,
                "public",
                false
            ),
            build_export_object_source_sql(DatabaseType::Mysql, ObjectSourceKind::Trigger, &stripped_trigger)
        );
    }

    /// #12322：导出的视图 DDL 不能带 DEFINER —— 目标环境缺少该账号时导入会直接失败；
    /// `ALGORITHM` / `SQL SECURITY` 等其余选项必须原样保留。
    #[test]
    fn mysql_database_export_strips_view_definer() {
        let view = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `mysql_table` AS select 1";

        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Mysql,
                &ObjectSourceKind::View,
                "mysql_table",
                view,
                "public",
                true
            ),
            "DROP VIEW IF EXISTS `mysql_table`;\nCREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `mysql_table` AS select 1;"
        );
    }

    /// 同族方言（Doris/StarRocks 等）同样剥离，避免只覆盖 MySQL 造成漏修。
    #[test]
    fn doris_database_export_also_strips_definer() {
        let view = "CREATE DEFINER=`root`@`%` VIEW `v` AS select 1";

        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Doris,
                &ObjectSourceKind::View,
                "v",
                view,
                "public",
                true
            ),
            "CREATE VIEW `v` AS select 1;"
        );
    }

    /// 非 MySQL 系不受影响。这里刻意用带 `DEFINER=`u`@`h`` 的源文本（真实 Postgres DDL
    /// 不会有这种片段），以便在有人把同族判定写宽时立刻失败。
    #[test]
    fn non_mysql_database_export_keeps_object_source_verbatim() {
        let view = "CREATE DEFINER=`root`@`%` VIEW public.v AS SELECT 1";

        assert_eq!(
            build_database_export_object_source_sql(
                DatabaseType::Postgres,
                &ObjectSourceKind::View,
                "v",
                view,
                "public",
                true
            ),
            "CREATE DEFINER=`root`@`%` VIEW public.v AS SELECT 1;"
        );
    }

    #[test]
    fn sqlserver_export_wraps_batch_scoped_objects_with_go() {
        let cases = [
            (ObjectSourceKind::View, "CREATE VIEW [dbo].[v] AS SELECT 1;"),
            (ObjectSourceKind::Procedure, "CREATE PROCEDURE [dbo].[p] AS SELECT 1;"),
            (ObjectSourceKind::Function, "CREATE FUNCTION [dbo].[f]() RETURNS INT AS BEGIN RETURN 1 END;"),
            (ObjectSourceKind::Trigger, "CREATE TRIGGER [dbo].[trg] ON [dbo].[orders] AFTER INSERT AS SELECT 1;"),
        ];
        for (kind, source) in cases {
            let ddl =
                build_database_export_object_source_sql(DatabaseType::SqlServer, &kind, "obj", source, "dbo", false);
            assert_eq!(ddl, format!("GO\n{source}\nGO"), "{kind:?}");
        }
    }

    #[test]
    fn sqlserver_export_keeps_non_batch_scoped_objects_unchanged() {
        let source = "CREATE SEQUENCE [dbo].[s] START WITH 1;";
        let ddl = build_database_export_object_source_sql(
            DatabaseType::SqlServer,
            &ObjectSourceKind::Sequence,
            "s",
            source,
            "dbo",
            false,
        );
        assert_eq!(ddl, source);
    }

    #[test]
    fn sqlserver_export_batches_place_each_create_first() {
        let view = build_database_export_object_source_sql(
            DatabaseType::SqlServer,
            &ObjectSourceKind::View,
            "v",
            "CREATE VIEW [dbo].[v] AS SELECT 1;",
            "dbo",
            false,
        );
        let trigger = build_database_export_object_source_sql(
            DatabaseType::SqlServer,
            &ObjectSourceKind::Trigger,
            "trg",
            "CREATE TRIGGER [dbo].[trg] ON [dbo].[orders] AFTER INSERT AS SELECT 1;",
            "dbo",
            false,
        );
        let script = format!(
            "CREATE TABLE [dbo].[orders] ([id] int);\nINSERT INTO [dbo].[orders] VALUES (1);\n{view}\n{trigger}\n"
        );

        let batches = crate::sql::split_sql_batches(&script);
        assert!(
            batches.iter().any(|batch| batch.trim_start().starts_with("CREATE VIEW [dbo].[v]")),
            "view must start its own batch: {batches:?}"
        );
        assert!(
            batches.iter().any(|batch| batch.trim_start().starts_with("CREATE TRIGGER [dbo].[trg]")),
            "trigger must start its own batch: {batches:?}"
        );
    }

    #[test]
    fn postgres_extension_ddl_uses_target_default_version_and_source_schema() {
        let extension = PostgresExportExtension { name: "pg_trgm".to_string(), schema: "addons".to_string() };

        let ddl = generate_postgres_extension_ddl(&extension);

        assert_eq!(ddl, "CREATE EXTENSION IF NOT EXISTS \"pg_trgm\" WITH SCHEMA \"addons\";");
        assert!(!ddl.contains("VERSION"));
    }

    #[test]
    fn postgres_enum_ddl_preserves_schema_order_and_escapes_labels() {
        let enum_type = PostgresExportEnum {
            name: "status\"type".to_string(),
            schema: "app".to_string(),
            labels: vec!["pending".to_string(), "it's\\ready".to_string(), "已完成".to_string()],
        };

        assert_eq!(
            generate_postgres_enum_ddl(&enum_type),
            "CREATE TYPE \"app\".\"status\"\"type\" AS ENUM ('pending', E'it''s\\\\ready', '已完成');"
        );
    }

    #[test]
    fn postgres_types_follow_what_they_use() {
        let exported = |key: &str| PostgresExportType {
            key: key.to_string(),
            schema: "public".to_string(),
            name: key.to_string(),
            ddl: String::new(),
        };
        // t1 was altered to use the newer t3, and t3 calls f5, which calls f6. c9 is not exported here.
        let dependencies = [("t1", "t3"), ("t3", "f5"), ("f5", "f6"), ("t2", "s7"), ("f8", "s7"), ("c9", "f4")]
            .map(|(dependent, dependency)| (dependent.to_string(), dependency.to_string()));
        let keys = |keys: &[&str]| keys.iter().map(|key| key.to_string()).collect::<Vec<_>>();
        assert_eq!(
            postgres_type_requirements(keys(&["c9", "t1", "t2", "t3"]), &dependencies),
            keys(&["c9", "t1", "t2", "t3", "f4", "s7", "f5", "f6"])
        );
        let sorted = sort_postgres_export_types(
            ["t1", "t2", "t3", "f4", "f5", "f6", "s7"].map(exported).to_vec(),
            &dependencies,
        );
        let sorted = sorted.iter().map(|item| item.key.as_str()).collect::<Vec<_>>();
        assert_eq!(sorted, ["f4", "f6", "s7", "t2", "f5", "t3", "t1"]);
    }

    #[test]
    fn postgres_type_ddl_quotes_definitions_that_hold_its_own_tag() {
        let ddl = generate_postgres_type_ddl("CREATE DOMAIN a.b AS text DEFAULT '$dbx$'::text");
        assert!(ddl.starts_with("DO $dbx_$ BEGIN\nCREATE DOMAIN a.b AS text DEFAULT '$dbx$'::text;\n"), "{ddl}");
        assert!(ddl.ends_with("END $dbx_$;"), "{ddl}");
    }

    #[test]
    fn postgres_all_schema_export_filters_system_schemas_and_deduplicates() {
        assert_eq!(
            postgres_export_schema_names(vec![
                " public ".to_string(),
                "pg_catalog".to_string(),
                "information_schema".to_string(),
                "private".to_string(),
                "private".to_string(),
                "".to_string(),
            ]),
            vec!["public".to_string(), "private".to_string()]
        );
    }

    #[test]
    fn postgres_all_schema_export_creates_quoted_schema_if_missing() {
        assert_eq!(
            postgres_create_schema_sql("tenant\"data", &DatabaseType::Postgres, None),
            "CREATE SCHEMA IF NOT EXISTS \"tenant\"\"data\";"
        );
    }

    #[test]
    fn postgres_single_schema_backup_prepares_namespace_before_qualified_ddl() {
        let mut request = export_request(true, true, true, vec!["orders".into()]);
        request.schema = "tenant\"s'日志;".into();
        let mut script = Vec::new();
        super::write_postgres_export_schemas(
            &mut script,
            &request,
            std::slice::from_ref(&request.schema),
            DatabaseType::Postgres,
            None,
        )
        .unwrap();
        let preamble = String::from_utf8(script).unwrap();
        let create = r#"CREATE TABLE "tenant""s'日志;"."orders" (id integer)"#;
        let statements =
            crate::sql::split_sql_statements_for_database(&format!("{preamble}{create};"), DatabaseType::Postgres);
        assert_eq!(statements.len(), 2, "{statements:?}");
        assert!(statements[0].contains("IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace"));
        assert!(statements[0].contains("nspname = ''tenant\"s''''日志;''"));
        assert!(statements[0].contains(r#"CREATE SCHEMA IF NOT EXISTS "tenant""s''日志;";"#));
        assert_eq!(statements[1], create);
    }

    #[test]
    fn postgres_single_schema_backup_creates_namespace_for_objects_without_tables() {
        let mut request = export_request(false, false, true, Vec::new());
        request.schema = "reports".into();
        let mut script = Vec::new();
        super::write_postgres_export_schemas(
            &mut script,
            &request,
            std::slice::from_ref(&request.schema),
            DatabaseType::Postgres,
            None,
        )
        .unwrap();
        assert!(String::from_utf8(script).unwrap().contains(r#"CREATE SCHEMA IF NOT EXISTS "reports";"#));
    }

    #[test]
    fn postgres_single_schema_backup_skips_data_only_archives_and_compatibility_modes() {
        let mut request = export_request(false, true, false, Vec::new());
        let mut script = Vec::new();
        let schemas = vec![request.schema.clone()];
        super::write_postgres_export_schemas(&mut script, &request, &schemas, DatabaseType::Postgres, None).unwrap();
        request.include_structure = true;
        request.output_compression = super::DatabaseExportOutputCompression::Nb3;
        super::write_postgres_export_schemas(&mut script, &request, &schemas, DatabaseType::Postgres, None).unwrap();
        request.output_compression = super::DatabaseExportOutputCompression::None;
        super::write_postgres_export_schemas(&mut script, &request, &schemas, DatabaseType::Postgres, Some("`"))
            .unwrap();
        super::write_postgres_export_schemas(&mut script, &request, &schemas, DatabaseType::OpenGauss, None).unwrap();
        assert!(script.is_empty());
    }

    #[test]
    fn postgres_extension_member_filter_keeps_user_overload_with_same_name() {
        let mut members = PostgresExtensionMembers::default();
        members.function_keys.insert(("similarity".to_string(), "text, text".to_string()));

        assert!(is_postgres_extension_member_routine(&routine("similarity", "text, text"), &members));
        assert!(!is_postgres_extension_member_routine(&routine("similarity", "integer, integer"), &members));
        assert!(!is_postgres_extension_member_routine(&routine("user_similarity", "text, text"), &members));
    }

    #[test]
    fn postgres_database_export_defers_table_triggers_without_splitting_function_bodies() {
        let ddl = "CREATE TABLE \"public\".\"work_log\" (\n  \"id\" bigint,\n  \"note\" text DEFAULT ';'::text\n);\n\nCREATE INDEX \"idx_work_log\" ON \"public\".\"work_log\" (\"id\");\n\nCREATE TRIGGER trg_work_log BEFORE INSERT OR UPDATE ON public.work_log FOR EACH ROW EXECUTE FUNCTION fn_work_log_update();";

        let (table_ddl, indexes, triggers) = split_postgres_export_table_ddl(ddl, DatabaseType::Postgres);

        assert!(table_ddl.contains("CREATE TABLE"));
        assert!(table_ddl.contains("DEFAULT ';'::text"));
        assert!(!table_ddl.contains("CREATE INDEX"));
        assert_eq!(indexes, vec!["CREATE INDEX \"idx_work_log\" ON \"public\".\"work_log\" (\"id\");"]);
        assert!(!table_ddl.contains("CREATE TRIGGER"));
        assert_eq!(triggers.len(), 1);
        assert!(triggers[0].starts_with("CREATE TRIGGER trg_work_log"));
    }

    fn kingbase_table_ddl_dialect(mode: Option<&str>, quote: Option<&str>, has_functions: bool) -> DatabaseType {
        let client = crate::db::agent_driver::AgentDriverClient::test_stub();
        let pool =
            crate::db::agent_driver::PooledAgentClient::new(client).with_compatibility_mode(mode.map(str::to_owned));
        let pool = PoolKind::Agent(Arc::new(pool));
        super::export_table_ddl_dialect(DatabaseType::Kingbase, Some(&pool), quote, has_functions)
    }

    #[test]
    fn kingbase_pg_export_defers_function_indexes_and_triggers_with_their_comments() {
        let table = r#"CREATE TABLE "public"."orders" ("id" integer, "note" text DEFAULT ';');"#;
        let comment = r#"COMMENT ON TABLE "public"."orders" IS 'orders; CREATE INDEX';"#;
        let index = "CREATE UNIQUE INDEX orders_id_idx ON public.orders USING btree (public.normalize_id(id));";
        let index_comment = r#"COMMENT ON INDEX "public"."orders_id_idx" IS 'lookup; index';"#;
        let trigger =
            "CREATE TRIGGER orders_audit BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION audit_orders();";
        let ddl = [table, comment, index, index_comment, trigger].join("\n\n");

        let dialect = kingbase_table_ddl_dialect(Some("pg"), Some("\""), true);
        let (structure, indexes, triggers) = split_postgres_export_table_ddl(&ddl, dialect);
        assert_eq!(structure, format!("{table}\n{comment}"));
        assert_eq!(indexes, [index, index_comment]);
        assert_eq!(triggers, [trigger]);
    }

    #[test]
    fn kingbase_export_preserves_native_ddl_outside_pg_function_exports() {
        for mode in [" PostgreSQL ", "POSTGRES"] {
            assert_eq!(kingbase_table_ddl_dialect(Some(mode), Some("\""), true), DatabaseType::Postgres);
        }
        for (mode, quote, has_functions) in [
            (Some("mysql"), Some("`"), true),
            (Some("oracle"), Some("\""), true),
            (Some("sqlserver"), Some("\""), true),
            (None, None, true),
            (Some("pg"), Some("`"), true),
            (Some("pg"), Some("\""), false),
        ] {
            let dialect = kingbase_table_ddl_dialect(mode, quote, has_functions);
            assert_eq!(dialect, DatabaseType::Kingbase, "{mode:?} {quote:?} {has_functions}");
        }
    }

    #[test]
    fn postgres_database_export_defers_constraint_triggers_only_for_postgres() {
        let ddl = "CREATE TABLE \"public\".\"items\" (\"id\" bigint);\nCREATE CONSTRAINT TRIGGER items_check AFTER INSERT ON public.items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_items();";

        let (postgres_table, _, postgres_triggers) = split_postgres_export_table_ddl(ddl, DatabaseType::Postgres);
        assert!(!postgres_table.contains("CREATE CONSTRAINT TRIGGER"));
        assert_eq!(postgres_triggers.len(), 1);

        let (mysql_ddl, mysql_indexes, mysql_triggers) = split_postgres_export_table_ddl(ddl, DatabaseType::Mysql);
        assert_eq!(mysql_ddl, ddl);
        assert!(mysql_indexes.is_empty());
        assert!(mysql_triggers.is_empty());
    }

    #[test]
    fn postgres_database_export_defers_indexes_and_their_comments() {
        let ddl = "CREATE TABLE \"public\".\"tagged_items\" (\n  \"id\" integer NOT NULL,\n  \"labels\" text[] NOT NULL\n);\n\nCOMMENT ON COLUMN \"public\".\"tagged_items\".\"labels\" IS 'index labels';\nCREATE UNIQUE INDEX \"tagged_items_labels_idx\" ON \"public\".\"tagged_items\" USING btree (immutable_array_to_string(labels) ASC NULLS LAST);\nCOMMENT ON INDEX \"public\".\"tagged_items_labels_idx\" IS 'CREATE INDEX; inside a comment';";

        let (table_ddl, indexes, triggers) = split_postgres_export_table_ddl(ddl, DatabaseType::Postgres);

        assert_eq!(
            table_ddl,
            "CREATE TABLE \"public\".\"tagged_items\" (\n  \"id\" integer NOT NULL,\n  \"labels\" text[] NOT NULL\n);\nCOMMENT ON COLUMN \"public\".\"tagged_items\".\"labels\" IS 'index labels';"
        );
        assert_eq!(
            indexes,
            vec![
                "CREATE UNIQUE INDEX \"tagged_items_labels_idx\" ON \"public\".\"tagged_items\" USING btree (immutable_array_to_string(labels) ASC NULLS LAST);",
                "COMMENT ON INDEX \"public\".\"tagged_items_labels_idx\" IS 'CREATE INDEX; inside a comment';",
            ]
        );
        assert!(triggers.is_empty());
    }

    #[test]
    fn postgres_export_defers_inline_foreign_keys_to_file_tail_statements() {
        let ddl = "CREATE TABLE \"public\".\"child_versions\" (\n  \"id\" uuid NOT NULL,\n  \"parent_id\" uuid NOT NULL,\n  CONSTRAINT \"child_versions_pkey\" PRIMARY KEY (id),\n  CONSTRAINT \"fk_child_parent\" FOREIGN KEY (\"parent_id\") REFERENCES \"public\".\"parent_entities\"(\"id\")\n);";

        let (stripped, deferred) = extract_postgres_deferred_foreign_keys(ddl, "public", "child_versions");

        assert!(!stripped.contains("FOREIGN KEY"), "stripped: {stripped}");
        // Removing the trailing foreign key must also drop the comma it left behind.
        assert!(stripped.contains("CONSTRAINT \"child_versions_pkey\" PRIMARY KEY (id)\n)"), "stripped: {stripped}");
        assert_eq!(
            deferred,
            vec![
                "ALTER TABLE \"public\".\"child_versions\" ADD CONSTRAINT \"fk_child_parent\" FOREIGN KEY (\"parent_id\") REFERENCES \"public\".\"parent_entities\"(\"id\");".to_string()
            ]
        );
    }

    #[test]
    fn postgres_export_defers_foreign_keys_and_keeps_other_constraints() {
        let ddl = "CREATE TABLE \"public\".\"assignments\" (\n  \"id\" integer NOT NULL,\n  \"owner_id\" integer NOT NULL,\n  \"reviewer_id\" integer NOT NULL,\n  CONSTRAINT \"assignments_owner_fk\" FOREIGN KEY (\"owner_id\") REFERENCES \"users\"(\"id\"),\n  CONSTRAINT \"assignments_owner_check\" CHECK (owner_id > 0),\n  CONSTRAINT \"assignments_reviewer_fk\" FOREIGN KEY (\"reviewer_id\") REFERENCES \"users\"(\"id\"),\n  CONSTRAINT \"assignments_pair_unique\" UNIQUE (\"owner_id\", \"reviewer_id\")\n);";

        let (stripped, deferred) = extract_postgres_deferred_foreign_keys(ddl, "public", "assignments");

        assert!(!stripped.contains("FOREIGN KEY"), "stripped: {stripped}");
        assert!(
            stripped.contains("CONSTRAINT \"assignments_owner_check\" CHECK (owner_id > 0),"),
            "stripped: {stripped}"
        );
        assert!(
            stripped.contains("CONSTRAINT \"assignments_pair_unique\" UNIQUE (\"owner_id\", \"reviewer_id\")"),
            "stripped: {stripped}"
        );
        assert_eq!(deferred.len(), 2);
        assert!(deferred[0]
            .starts_with("ALTER TABLE \"public\".\"assignments\" ADD CONSTRAINT \"assignments_owner_fk\" FOREIGN KEY"));
        assert!(deferred[1].starts_with(
            "ALTER TABLE \"public\".\"assignments\" ADD CONSTRAINT \"assignments_reviewer_fk\" FOREIGN KEY"
        ));
    }

    #[test]
    fn postgres_export_defers_foreign_keys_across_multiple_statements() {
        let no_foreign_keys = "CREATE TABLE \"public\".\"parent_entities\" (\n  \"id\" integer NOT NULL,\n  CONSTRAINT \"parent_entities_pkey\" PRIMARY KEY (id)\n);\nALTER TABLE ONLY \"public\".\"events_2027_h1\" ALTER COLUMN \"status\" DROP DEFAULT;";
        let (stripped, deferred) = extract_postgres_deferred_foreign_keys(no_foreign_keys, "public", "parent_entities");
        assert_eq!(stripped, no_foreign_keys);
        assert!(deferred.is_empty());

        let with_cycle = "CREATE TABLE \"public\".\"cyc_x\" (\n  \"id\" integer NOT NULL,\n  CONSTRAINT \"cyc_x_pkey\" PRIMARY KEY (id),\n  CONSTRAINT \"cyc_x_y_fk\" FOREIGN KEY (\"id\") REFERENCES \"public\".\"cyc_y\"(\"id\")\n);\nALTER TABLE ONLY \"public\".\"cyc_x\" ALTER COLUMN \"id\" DROP DEFAULT;";
        let (stripped, deferred) = extract_postgres_deferred_foreign_keys(with_cycle, "public", "cyc_x");
        assert!(!stripped.contains("cyc_x_y_fk"), "stripped: {stripped}");
        assert!(
            stripped.contains("ALTER TABLE ONLY \"public\".\"cyc_x\" ALTER COLUMN \"id\" DROP DEFAULT;"),
            "stripped: {stripped}"
        );
        assert_eq!(
            deferred,
            vec![
                "ALTER TABLE \"public\".\"cyc_x\" ADD CONSTRAINT \"cyc_x_y_fk\" FOREIGN KEY (\"id\") REFERENCES \"public\".\"cyc_y\"(\"id\");".to_string()
            ]
        );
    }

    #[test]
    fn postgres_export_deferred_foreign_keys_use_the_statement_schema() {
        // Whole-database exports leave the request schema empty; the ALTER must
        // still target the schema the CREATE TABLE statement itself carries.
        let ddl = "CREATE TABLE \"inventory\".\"orders\" (\n  \"id\" integer NOT NULL,\n  \"product_id\" integer NOT NULL,\n  CONSTRAINT \"orders_product_fk\" FOREIGN KEY (\"product_id\") REFERENCES \"inventory\".\"products\"(\"id\")\n);";

        let (stripped, deferred) = extract_postgres_deferred_foreign_keys(ddl, "", "orders");

        assert!(!stripped.contains("FOREIGN KEY"), "stripped: {stripped}");
        assert_eq!(
            deferred,
            vec![
                "ALTER TABLE \"inventory\".\"orders\" ADD CONSTRAINT \"orders_product_fk\" FOREIGN KEY (\"product_id\") REFERENCES \"inventory\".\"products\"(\"id\");".to_string()
            ]
        );
    }

    #[test]
    fn postgres_export_defers_foreign_keys_after_standard_and_escape_strings() {
        for literal in [r"'\'", r"E'it\'s, (here);'"] {
            let ddl = format!(
                r#"CREATE TABLE "s"."t" (
  id int PRIMARY KEY,
  pid int,
  path text DEFAULT {literal},
  FOREIGN KEY (pid) REFERENCES "s"."t"(id)
);
COMMENT ON TABLE "s"."t" IS 'kept';"#
            );
            let (stripped, deferred) = extract_postgres_deferred_foreign_keys(&ddl, "s", "t");
            assert!(stripped.contains(&format!("path text DEFAULT {literal}\n);")), "{stripped}");
            assert!(stripped.ends_with(r#"COMMENT ON TABLE "s"."t" IS 'kept';"#));
            assert_eq!(deferred, [r#"ALTER TABLE "s"."t" ADD FOREIGN KEY (pid) REFERENCES "s"."t"(id);"#]);
        }
    }

    #[test]
    fn dameng_export_defers_inline_foreign_keys_preserving_storage_comments_and_indexes() {
        assert!(super::defers_export_inline_foreign_keys(DatabaseType::Dameng));
        assert!(super::defers_export_inline_foreign_keys(DatabaseType::Postgres));
        assert!(!super::defers_export_inline_foreign_keys(DatabaseType::Mysql));

        let ddl = concat!(
            "CREATE TABLE \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\"\n",
            "(\n",
            "\"ID_\" NVARCHAR2(64) NOT NULL,\n",
            "\"EXECUTION_ID_\" NVARCHAR2(64),\n",
            "\"PROCESS_INSTANCE_ID_\" NVARCHAR2(64),\n",
            "NOT CLUSTER PRIMARY KEY(\"ID_\"),\n",
            "CONSTRAINT \"ACT_FK_DJOB_EXECUTION\" FOREIGN KEY(\"EXECUTION_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\"),\n",
            "CONSTRAINT \"ACT_FK_DJOB_PROC_INST\" FOREIGN KEY(\"PROCESS_INSTANCE_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\")) STORAGE(ON \"MAIN\", CLUSTERBTR) ;\n",
            "COMMENT ON TABLE \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" IS 'deadletter jobs';\n",
            "CREATE INDEX \"SECRECY_DB2\".\"ACT_IDX_DJOB_CORRELATION_ID\" ON \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" (\"CORRELATION_ID_\");"
        );

        let (stripped, deferred) =
            super::extract_deferred_foreign_keys(ddl, "SECRECY_DB2", "ACT_RU_DEADLETTER_JOB", DatabaseType::Dameng);

        assert!(!stripped.contains("FOREIGN KEY"), "stripped: {stripped}");
        assert!(
            stripped.contains("NOT CLUSTER PRIMARY KEY(\"ID_\")) STORAGE(ON \"MAIN\", CLUSTERBTR) ;"),
            "stripped: {stripped}"
        );
        assert!(
            stripped.contains("COMMENT ON TABLE \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" IS 'deadletter jobs';"),
            "stripped: {stripped}"
        );
        assert!(
            stripped.contains("CREATE INDEX \"SECRECY_DB2\".\"ACT_IDX_DJOB_CORRELATION_ID\" ON \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" (\"CORRELATION_ID_\");"),
            "stripped: {stripped}"
        );
        assert_eq!(
            deferred,
            vec![
                "ALTER TABLE \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" ADD CONSTRAINT \"ACT_FK_DJOB_EXECUTION\" FOREIGN KEY(\"EXECUTION_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\");".to_string(),
                "ALTER TABLE \"SECRECY_DB2\".\"ACT_RU_DEADLETTER_JOB\" ADD CONSTRAINT \"ACT_FK_DJOB_PROC_INST\" FOREIGN KEY(\"PROCESS_INSTANCE_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\");".to_string(),
            ]
        );
    }

    #[test]
    fn dameng_export_defers_unnamed_and_self_referencing_foreign_keys_and_leaves_plain_tables_intact() {
        let plain = "CREATE TABLE \"SECRECY_DB2\".\"ACT_RE_DEPLOYMENT\"\n(\n\"ID_\" NVARCHAR2(64) NOT NULL,\nNOT CLUSTER PRIMARY KEY(\"ID_\")) STORAGE(ON \"MAIN\", CLUSTERBTR) ;";
        let (stripped, deferred) =
            super::extract_deferred_foreign_keys(plain, "SECRECY_DB2", "ACT_RE_DEPLOYMENT", DatabaseType::Dameng);
        assert_eq!(stripped, plain);
        assert!(deferred.is_empty());

        let self_ref = concat!(
            "CREATE TABLE \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"\n",
            "(\n",
            "\"ID_\" NVARCHAR2(64) NOT NULL,\n",
            "\"PARENT_ID_\" NVARCHAR2(64),\n",
            "NOT CLUSTER PRIMARY KEY(\"ID_\"),\n",
            "FOREIGN KEY(\"PARENT_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\") ON DELETE CASCADE) STORAGE(ON \"MAIN\", CLUSTERBTR) ;"
        );
        let (stripped, deferred) =
            super::extract_deferred_foreign_keys(self_ref, "", "ACT_RU_EXECUTION", DatabaseType::Dameng);
        assert!(!stripped.contains("FOREIGN KEY"), "stripped: {stripped}");
        assert!(
            stripped.contains("NOT CLUSTER PRIMARY KEY(\"ID_\")) STORAGE(ON \"MAIN\", CLUSTERBTR) ;"),
            "stripped: {stripped}"
        );
        assert_eq!(
            deferred,
            vec![
                "ALTER TABLE \"SECRECY_DB2\".\"ACT_RU_EXECUTION\" ADD FOREIGN KEY(\"PARENT_ID_\") REFERENCES \"SECRECY_DB2\".\"ACT_RU_EXECUTION\"(\"ID_\") ON DELETE CASCADE;".to_string()
            ]
        );
    }

    #[test]
    fn concurrent_prefetch_only_allowed_for_multi_connection_pools() {
        use crate::connection::PoolKind;

        // ChClient::new 只构造 HTTP 客户端，不发起连接
        let clickhouse = PoolKind::ClickHouse(crate::db::clickhouse_driver::ChClient::new(
            "http://127.0.0.1:1",
            None,
            None,
            std::time::Duration::from_secs(1),
        ));
        assert!(concurrent_metadata_prefetch_allowed(Some(&clickhouse)));

        // Agent（JDBC sidecar）请求超时覆盖排队时间，必须回退串行
        let agent = PoolKind::agent(crate::db::agent_driver::AgentDriverClient::test_stub());
        assert!(!concurrent_metadata_prefetch_allowed(Some(&agent)));

        assert!(!concurrent_metadata_prefetch_allowed(None));
    }

    #[test]
    fn postgres_metadata_prefetch_reserves_pool_capacity() {
        assert_eq!(database_export_metadata_prefetch_concurrency(DatabaseType::Postgres), 4);
        assert_eq!(database_export_metadata_prefetch_concurrency(DatabaseType::OpenGauss), 4);
        assert_eq!(database_export_metadata_prefetch_concurrency(DatabaseType::Mysql), 8);
    }

    #[tokio::test]
    async fn metadata_prefetch_capacity_follows_the_pool_the_prefetch_uses() {
        use crate::connection::PoolKind;

        let postgres_pool = |max_size: usize| {
            let manager = deadpool_postgres::Manager::new(tokio_postgres::Config::new(), tokio_postgres::NoTls);
            PoolKind::Postgres(
                deadpool_postgres::Pool::builder(manager)
                    .runtime(deadpool_postgres::Runtime::Tokio1)
                    .max_size(max_size)
                    .build()
                    .expect("build PostgreSQL test pool"),
            )
        };
        // 导出会话池（issue #10018）：PostgreSQL 会话池只有一条物理连接，
        // 并发预取只会把 checkout 排到同一个连接后面。
        assert_eq!(metadata_prefetch_pool_capacity(Some(&postgres_pool(1))), 1);
        // 基础池（无会话）保留多连接并发。
        assert_eq!(metadata_prefetch_pool_capacity(Some(&postgres_pool(10))), 10);

        // 会话级 MySQL 池同样单连接；非会话池按连接数放行。
        let session_mysql = PoolKind::Mysql(
            crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:1/app", 1),
            crate::connection::MysqlMode::Bare,
        );
        assert_eq!(metadata_prefetch_pool_capacity(Some(&session_mysql)), 1);
        let shared_mysql = PoolKind::Mysql(
            crate::db::mysql::MySqlPool::new("mysql://root@127.0.0.1:1/app", 10),
            crate::connection::MysqlMode::Bare,
        );
        assert_eq!(metadata_prefetch_pool_capacity(Some(&shared_mysql)), 10);

        let clickhouse = PoolKind::ClickHouse(crate::db::clickhouse_driver::ChClient::new(
            "http://127.0.0.1:1",
            None,
            None,
            std::time::Duration::from_secs(1),
        ));
        assert_eq!(metadata_prefetch_pool_capacity(Some(&clickhouse)), usize::MAX);

        let agent = PoolKind::agent(crate::db::agent_driver::AgentDriverClient::test_stub());
        assert_eq!(metadata_prefetch_pool_capacity(Some(&agent)), 1);
        assert_eq!(metadata_prefetch_pool_capacity(None), 1);
    }

    #[test]
    fn metadata_prefetch_concurrency_never_exceeds_one_for_single_connection_pools() {
        // 会话级 PostgreSQL/MySQL 池只有一条连接：并发预取在这里没有任何收益，
        // 只会把 checkout 排到同一个连接后面并最终超时（issue #10018）。
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Postgres, 1), 1);
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Mysql, 1), 1);
        // 多连接池保留原有上限。
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Postgres, 10), 4);
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Mysql, 10), 8);
        // 池容量小于类型上限时按池容量收敛。
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Mysql, 3), 3);
        assert_eq!(metadata_prefetch_concurrency(DatabaseType::Postgres, usize::MAX), 4);
    }

    #[test]
    fn filters_export_tables_by_selected_names() {
        let tables = vec![table("users", "TABLE"), table("orders", "TABLE"), table("active_users", "VIEW")];

        let filtered = filter_export_table_infos(tables, &["active_users".to_string(), "users".to_string()], &[]);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["users", "active_users"]);
    }

    #[test]
    fn keeps_all_export_tables_when_selection_is_empty() {
        let tables = vec![table("users", "TABLE"), table("orders", "TABLE")];

        let filtered = filter_export_table_infos(tables.clone(), &[], &[]);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["users", "orders"]);
    }

    #[test]
    fn excludes_export_tables_by_name() {
        let tables = vec![table("users", "TABLE"), table("audit_log", "TABLE"), table("active_users", "VIEW")];

        let filtered = filter_export_table_infos(tables, &[], &["audit_log".to_string(), "active_users".to_string()]);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["users"]);
    }

    #[test]
    fn mysql_export_orders_referenced_views_before_dependents() {
        let tables = [table("a_view", "VIEW"), table("z_view", "VIEW")];
        let views = tables.iter().collect::<Vec<_>>();
        let dependencies =
            vec![("a_view".to_string(), "z_view".to_string()), ("z_view".to_string(), "base_table".to_string())];

        let sorted = sort_export_views_by_dependencies(&views, &dependencies);

        assert_eq!(sorted.iter().map(|view| view.name.as_str()).collect::<Vec<_>>(), vec!["z_view", "a_view"]);
    }

    fn postgres_view_relation(schema: &str, name: &str) -> super::PostgresExportRelation {
        super::PostgresExportRelation { schema: schema.to_string(), name: name.to_string() }
    }

    #[test]
    fn postgres_all_schema_view_order_follows_objects_not_schema_blocks() {
        let views = vec![
            postgres_view_relation("a", "last"),
            postgres_view_relation("z", "middle"),
            postgres_view_relation("a", "first"),
        ];
        let dependencies = vec![(views[0].clone(), views[1].clone()), (views[1].clone(), views[2].clone())];
        assert_eq!(super::sort_postgres_all_schema_views(&views, &dependencies).unwrap(), vec![2, 1, 0]);
    }

    #[test]
    fn postgres_all_schema_view_order_preserves_qualified_identity_and_selection() {
        let views = vec![
            postgres_view_relation("a.b", "c"),
            postgres_view_relation("a", "b.c"),
            postgres_view_relation("a", "same"),
            postgres_view_relation("z", "same"),
            postgres_view_relation("Quoted\"Schema", "Case.Sensitive"),
        ];
        let mut dependencies = vec![
            (views[0].clone(), views[1].clone()),
            (views[2].clone(), views[3].clone()),
            (views[2].clone(), views[3].clone()), // duplicate edge
            (views[4].clone(), views[4].clone()), // rewrite rule's own relation
            (views[4].clone(), postgres_view_relation("outside", "omitted")),
            (postgres_view_relation("outside", "unselected"), views[0].clone()),
        ];
        let order = super::sort_postgres_all_schema_views(&views, &dependencies).unwrap();
        assert_eq!(order, vec![1, 3, 4, 0, 2]);
        dependencies.reverse();
        assert_eq!(super::sort_postgres_all_schema_views(&views, &dependencies).unwrap(), order);
        assert_eq!(super::sort_postgres_all_schema_views(&views, &[]).unwrap(), vec![0, 1, 2, 3, 4]);
    }

    #[test]
    fn postgres_all_schema_view_order_rejects_cycles_and_duplicate_nodes() {
        let views = vec![postgres_view_relation("a", "v"), postgres_view_relation("z", "v")];
        let cycle = vec![(views[0].clone(), views[1].clone()), (views[1].clone(), views[0].clone())];
        assert!(super::sort_postgres_all_schema_views(&views, &cycle).unwrap_err().contains("cyclic"));
        assert!(super::sort_postgres_all_schema_views(&[views[0].clone(), views[0].clone()], &[]).is_err());
    }

    #[test]
    fn postgres_all_schema_layout_preserves_valid_schema_blocks() {
        let schemas = vec!["a".to_string(), "z".to_string()];
        let views = vec![postgres_view_relation("a", "base"), postgres_view_relation("z", "report")];
        let tables = vec![postgres_view_relation("z", "items")];
        // No relation edges: a.function -> z.table DEFAULT / z.view must retain
        // a's tail before z's prefix/views. Function edges are deliberately not modeled.
        assert!(!super::postgres_export_requires_global_view_phase(&schemas, &views, &tables, &[]));
        // A forward cross-schema relation edge does not justify disturbing that layout.
        let forward = vec![(views[1].clone(), views[0].clone())];
        assert!(!super::postgres_export_requires_global_view_phase(&schemas, &views, &tables, &forward));
        let local = vec![(views[1].clone(), tables[0].clone())];
        assert!(!super::postgres_export_requires_global_view_phase(&schemas, &views, &tables, &local));
    }

    #[test]
    fn postgres_all_schema_layout_reorders_backward_included_view_or_table_edges() {
        let schemas = vec!["a".to_string(), "z".to_string()];
        let views = vec![postgres_view_relation("a", "report"), postgres_view_relation("z", "base")];
        let tables = vec![postgres_view_relation("z", "items")];
        let backward_view = vec![(views[0].clone(), views[1].clone())];
        assert!(super::postgres_export_requires_global_view_phase(&schemas, &views, &tables, &backward_view));
        let backward_table = vec![(views[0].clone(), tables[0].clone())];
        assert!(
            super::postgres_export_requires_global_view_phase(&schemas, &views[..1], &tables, &backward_table),
            "even a single exported view can require a later table structure"
        );
    }

    #[test]
    fn postgres_all_schema_layout_ignores_omitted_and_data_only_relations() {
        let schemas = vec!["a".to_string(), "z".to_string()];
        let views = vec![postgres_view_relation("a", "report")];
        let later_table = postgres_view_relation("z", "items");
        let dependencies = vec![(views[0].clone(), later_table.clone())];
        // An excluded/extension-owned/failed-DDL/data-only table is not a created
        // relation. Moving schema blocks cannot supply its missing structure.
        assert!(!super::postgres_export_requires_global_view_phase(&schemas, &views, &[], &dependencies));
        let omitted_view = vec![(postgres_view_relation("a", "unselected"), later_table.clone())];
        assert!(!super::postgres_export_requires_global_view_phase(&schemas, &views, &[later_table], &omitted_view));
    }

    #[test]
    fn postgres_all_schema_view_order_failure_policy_is_explicit() {
        let mut file = Vec::new();
        let mut errors = LenientExportErrors::default();
        let failure = "catalog lookup failed".to_string();
        assert!(super::postgres_view_order_or_fallback(Err(failure.clone()), 2, &mut file, true, &mut errors).is_err());
        assert!(file.is_empty());
        assert_eq!(errors.count, 0);
        assert_eq!(
            super::postgres_view_order_or_fallback(Err(failure), 2, &mut file, false, &mut errors).unwrap(),
            vec![0, 1]
        );
        assert_eq!(errors.count, 1);
        assert!(String::from_utf8(file.clone())
            .unwrap()
            .contains("-- ERROR resolving global view dependency order: catalog lookup failed"));
        let before = file.clone();
        assert_eq!(
            super::postgres_view_order_or_fallback(
                Err(super::EXPORT_CANCELLED_ERROR.to_string()),
                2,
                &mut file,
                false,
                &mut errors
            )
            .unwrap_err(),
            super::EXPORT_CANCELLED_ERROR
        );
        assert_eq!(file, before, "cancellation is never converted into a lenient success");
        assert_eq!(errors.count, 1);
    }

    #[test]
    fn postgres_all_schema_view_spool_keeps_exact_ddl_ranges() {
        use std::io::Seek;
        let dir = tempfile::tempdir().unwrap();
        let mut phases = super::PostgresSchemaExportPhases::new(dir.path(), 0).unwrap();
        let sources = [
            "CREATE VIEW \"a.b\".\"c\" AS SELECT 'x;y' AS value;",
            "CREATE MATERIALIZED VIEW a.\"b.c\" AS SELECT 42 AS value;",
        ];
        phases.push_view("a.b", &table("c", "VIEW"), sources[0]).unwrap();
        phases.push_view("a", &table("b.c", "MATERIALIZED VIEW"), sources[1]).unwrap();
        phases.view_spool.take().unwrap().flush().unwrap();
        assert!(matches!(phases.views[1].kind, ObjectSourceKind::MaterializedView));
        let mut output = Vec::new();
        for index in [1, 0] {
            let view = &phases.views[index];
            let mut file = std::fs::File::open(&phases.view_path).unwrap();
            file.seek(std::io::SeekFrom::Start(view.offset)).unwrap();
            let mut source = std::io::BufReader::new(file.take(view.length));
            super::copy_postgres_export_phase(&mut source, &mut output, "view-spool-unit").unwrap();
        }
        assert_eq!(String::from_utf8(output).unwrap(), format!("{}\n{}\n", sources[1], sources[0]));
    }

    #[tokio::test]
    async fn postgres_all_schema_phase_copy_observes_cancellation() {
        let export_id = uuid::Uuid::new_v4().to_string();
        super::set_export_cancelled(&export_id).await;
        let mut source = std::io::Cursor::new("CREATE TABLE a.t (id int);\n");
        let mut output = Vec::new();
        let result = super::copy_postgres_export_phase(&mut source, &mut output, &export_id);
        super::clear_export_cancelled(&export_id).await;
        assert_eq!(result.unwrap_err(), super::EXPORT_CANCELLED_ERROR);
        assert!(output.is_empty());
    }

    #[test]
    fn postgres_view_dependency_query_reads_view_and_materialized_view_rules_in_one_schema() {
        let sql = POSTGRES_EXPORT_VIEW_DEPENDENCIES_SQL;
        assert!(sql.contains("dep.classid = 'pg_catalog.pg_rewrite'::regclass"), "{sql}");
        assert!(sql.contains("src.relkind IN ('v', 'm')"), "{sql}");
        assert!(sql.contains("src.oid <> tgt.oid"), "{sql}");
        assert!(sql.contains("src_ns.nspname = $1") && sql.contains("tgt_ns.nspname = $1"), "{sql}");
    }

    #[test]
    fn mysql_view_dependency_metadata_is_escaped_and_parsed() {
        let sql = mysql_view_dependencies_sql("prod'o");
        assert!(sql.contains("VIEW_SCHEMA = 'prod''o'"));
        assert!(sql.contains("TABLE_SCHEMA = 'prod''o'"));

        let rows = vec![
            vec![json!(" a_view "), json!(" z_view ")],
            vec![Value::Null, json!("ignored")],
            vec![json!(""), json!("ignored")],
        ];
        assert_eq!(mysql_view_dependencies_from_rows(&rows), vec![("a_view".to_string(), "z_view".to_string())]);
    }

    #[test]
    fn exclusions_take_precedence_over_selected_tables() {
        let tables = vec![table("users", "TABLE"), table("orders", "TABLE")];

        let filtered =
            filter_export_table_infos(tables, &["users".to_string(), "orders".to_string()], &["orders".to_string()]);

        assert_eq!(filtered.iter().map(|table| table.name.as_str()).collect::<Vec<_>>(), vec!["users"]);
    }

    #[test]
    fn builds_drop_table_if_exists_with_qualified_mysql_name() {
        let sql = drop_table_if_exists_sql("users", "app", &DatabaseType::Mysql, None);

        assert_eq!(sql, "DROP TABLE IF EXISTS `users`;");
    }

    #[test]
    fn postgres_cleanup_is_one_statement_with_restrict_and_grouped_tables() {
        let sql = postgres_restore_cleanup_sql(
            &[r#""public"."children""#.to_string(), r#""public"."parents""#.to_string()],
            &[(r#""public"."it's $dbx_cleanup$""#.to_string(), false, true)],
        )
        .unwrap();
        assert!(sql.contains("it''s $dbx_cleanup$"));
        assert!(sql.contains("DO $dbx_cleanup_$"));
        assert!(sql.contains(r#"DROP TABLE IF EXISTS "public"."children", "public"."parents" RESTRICT;"#));
        assert!(!sql.contains("CASCADE"));
        let mut splitter = super::SqlStatementSplitter::with_options(super::SqlParsingOptions::for_database_type(
            DatabaseType::Postgres,
        ));
        let mut statements = splitter.push_chunk(&sql);
        statements.extend(splitter.finish());
        assert_eq!(statements.len(), 1);
        assert!(postgres_restore_cleanup_sql(&[], &[]).is_none());
    }

    #[test]
    fn postgres_dependent_view_lookup_walks_view_to_view_dependencies() {
        // A view that reads another view inherits the table dependency; a single
        // pg_depend hop would leave it out of the source cleanup candidates.
        let sql = POSTGRES_EXPORT_TABLE_DEPENDENT_VIEWS_SQL;
        assert!(sql.contains("WITH RECURSIVE"), "{sql}");
        assert!(sql.contains("dep.refobjid = dependents.view_oid"), "{sql}");
        assert!(sql.contains("src.relkind IN ('v', 'm')"), "{sql}");
    }

    #[test]
    fn postgres_materialized_view_definition_does_not_include_a_drop() {
        let source = "CREATE MATERIALIZED VIEW public.user_rollup AS SELECT 1";
        for drop_if_exists in [false, true] {
            let sql = build_database_export_object_source_sql(
                DatabaseType::Postgres,
                &ObjectSourceKind::View,
                "user_rollup",
                source,
                "public",
                drop_if_exists,
            );
            assert_eq!(sql, format!("{source};"));
        }
    }

    #[test]
    fn plain_postgres_view_export_keeps_create_or_replace() {
        let sql = build_database_export_object_source_sql(
            DatabaseType::Postgres,
            &ObjectSourceKind::View,
            "active_users",
            "CREATE OR REPLACE VIEW public.active_users AS SELECT 1",
            "public",
            true,
        );

        assert_eq!(sql, "CREATE OR REPLACE VIEW public.active_users AS SELECT 1;");
    }

    #[test]
    fn mysql_export_adds_drop_if_exists_for_views_and_escapes_names() {
        let sql = build_database_export_object_source_sql(
            DatabaseType::Mysql,
            &ObjectSourceKind::View,
            "active`rows",
            "CREATE VIEW `active``rows` AS SELECT 1",
            "public",
            true,
        );

        assert_eq!(sql, "DROP VIEW IF EXISTS `active``rows`;\nCREATE VIEW `active``rows` AS SELECT 1;");
    }

    #[test]
    fn mysql_export_adds_drop_if_exists_before_delimited_routines() {
        let procedure = build_database_export_object_source_sql(
            DatabaseType::Mysql,
            &ObjectSourceKind::Procedure,
            "refresh_cache",
            "CREATE PROCEDURE `refresh_cache`() BEGIN SELECT 1; END",
            "public",
            true,
        );
        let function = build_database_export_object_source_sql(
            DatabaseType::Mysql,
            &ObjectSourceKind::Function,
            "active_count",
            "CREATE FUNCTION `active_count`() RETURNS INT RETURN 1",
            "public",
            true,
        );

        assert_eq!(
            procedure,
            "DROP PROCEDURE IF EXISTS `refresh_cache`;\nDELIMITER //\nCREATE PROCEDURE `refresh_cache`() BEGIN SELECT 1; END//\nDELIMITER ;"
        );
        assert_eq!(
            function,
            "DROP FUNCTION IF EXISTS `active_count`;\nDELIMITER //\nCREATE FUNCTION `active_count`() RETURNS INT RETURN 1//\nDELIMITER ;"
        );
    }

    #[test]
    fn object_drop_option_does_not_change_disabled_or_non_mysql_exports() {
        let mysql_without_drop = build_database_export_object_source_sql(
            DatabaseType::Mysql,
            &ObjectSourceKind::View,
            "active_rows",
            "CREATE VIEW `active_rows` AS SELECT 1",
            "public",
            false,
        );
        let postgres_with_drop = build_database_export_object_source_sql(
            DatabaseType::Postgres,
            &ObjectSourceKind::View,
            "active_rows",
            "CREATE VIEW active_rows AS SELECT 1",
            "public",
            true,
        );

        assert_eq!(mysql_without_drop, "CREATE VIEW `active_rows` AS SELECT 1;");
        assert_eq!(postgres_with_drop, "CREATE VIEW active_rows AS SELECT 1;");
    }

    #[test]
    fn formats_sql_literals_for_export_inserts() {
        assert_eq!(format_export_sql_literal(&Value::Null), "NULL");
        assert_eq!(format_export_sql_literal(&json!(42)), "42");
        assert_eq!(format_export_sql_literal(&json!(true)), "TRUE");
        assert_eq!(format_export_sql_literal(&json!("O'Hara")), "'O''Hara'");
    }

    #[test]
    fn mysql_spatial_export_uses_wkb_constructor_and_preserves_srid() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("places".to_string()),
            qualified_table_name: None,
            columns: vec!["location".to_string(), "shape".to_string()],
            column_types: vec![Some("point".to_string()), Some("geometry".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!("DBX_WKB:4326:0101000000AE47E17A14AE5C4052B81E85EBF34240"),
                json!("DBX_WKB:0:0101000000000000000000F03F0000000000000040"),
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `places` (`location`, `shape`) VALUES (ST_GeomFromWKB(0x0101000000AE47E17A14AE5C4052B81E85EBF34240, 4326), ST_GeomFromWKB(0x0101000000000000000000F03F0000000000000040));"
            ]
        );
    }

    #[test]
    fn mysql_spatial_export_rejects_markers_for_unknown_or_nonspatial_types() {
        let marker = json!("DBX_WKB:4326:0101000000AE47E17A14AE5C4052B81E85EBF34240");
        assert!(format_mysql_spatial_export_literal(&marker, Some(DatabaseType::Mysql), None).is_none());
        assert!(format_mysql_spatial_export_literal(&marker, Some(DatabaseType::Mysql), Some("varchar")).is_none());
        assert!(format_mysql_spatial_export_literal(
            &json!("DBX_WKB:4326:0101000000"),
            Some(DatabaseType::Mysql),
            Some("geometry"),
        )
        .is_none());
    }

    #[test]
    fn mysql_spatial_export_select_normalizes_geometry_columns_to_wkb_markers() {
        let sql = database_export_select_sql(
            &["id".to_string(), "location".to_string(), "name".to_string()],
            &[Some("int".to_string()), Some("point".to_string()), Some("varchar(32)".to_string())],
            "places",
            "app",
            &DatabaseType::Mysql,
            None,
        );

        assert_eq!(
            sql,
            "SELECT `id`, CASE WHEN `location` IS NULL THEN NULL ELSE CONCAT('DBX_WKB:', ST_SRID(`location`), ':', HEX(ST_AsWKB(`location`))) END AS `location`, `name` FROM `places`"
        );
    }

    #[test]
    fn mysql_spatial_export_keeps_keyset_pagination_when_replacing_select_list() {
        let columns = vec!["id".to_string(), "location".to_string()];
        let column_types = vec![Some("bigint".to_string()), Some("geometry".to_string())];
        let sql = crate::transfer::keyset_pagination_sql_with_identifier_quote(
            &columns,
            "places",
            "app",
            &DatabaseType::Mysql,
            &["id".to_string()],
            &[json!(7)],
            1000,
            None,
        );

        let sql = replace_database_export_select_list(sql, &columns, &column_types, &DatabaseType::Mysql);

        assert!(sql.starts_with(
            "SELECT `id`, CASE WHEN `location` IS NULL THEN NULL ELSE CONCAT('DBX_WKB:', ST_SRID(`location`), ':', HEX(ST_AsWKB(`location`))) END AS `location` FROM `places`"
        ));
        assert!(sql.contains("WHERE `id` > 7"), "sql: {sql}");
        assert!(sql.contains("ORDER BY `id` ASC LIMIT 1000"), "sql: {sql}");
    }

    #[test]
    fn postgres_spatial_export_type_preserves_quoted_identifier_boundaries() {
        for data_type in
            ["geometry", "GEOGRAPHY(Point,4326)", "spatial.geometry", "\"spatial.schema(1)\".\"geometry\"(PointZ,4326)"]
        {
            assert!(super::is_postgres_spatial_export_type(data_type), "{data_type}");
        }
        for data_type in [
            "text",
            "geometry[]",
            "geometry(Point,4326)[]",
            "geography(Point,4326)[]",
            "\"spatial\".\"geometry\"(PointZ,4326)[]",
            "\"fake.geometry\"",
            "spatial.\"fake.geometry\"",
            "\"GEOMETRY\"",
        ] {
            assert!(!super::is_postgres_spatial_export_type(data_type), "{data_type}");
        }
    }

    #[test]
    fn postgres_spatial_database_export_preserves_canonical_ewkb_in_both_dialects() {
        let hex = "0101000020E6100000000000000000F03F0000000000000040";
        for dialect in [SqlInsertDialect::Source, SqlInsertDialect::Standard] {
            let mut output = Vec::new();
            super::write_database_export_rows_with_mode(
                &mut output,
                &[vec![json!(format!("DBX_PG_EWKB:{hex}")), Value::Null, json!("DBX_PG_EWKB:not geometry")]],
                &["shape".into(), "location".into(), "label".into()],
                &[Some("geometry(Point,4326)".into()), Some("geography".into()), Some("text".into())],
                &[],
                "places",
                "public",
                &DatabaseType::Postgres,
                None,
                dialect,
                Default::default(),
                false,
                None,
                false,
            )
            .unwrap();
            let output = String::from_utf8(output).unwrap();
            assert!(output.contains(&format!("VALUES ('{hex}', NULL, 'DBX_PG_EWKB:not geometry');")), "{output}");
        }
    }

    #[test]
    fn postgres_spatial_database_export_rejects_corrupt_internal_values() {
        for value in ["DBX_PG_EWKB:", "DBX_PG_EWKB:0", "DBX_PG_EWKB:xx", "DBX_PG_EWKB:00');--"] {
            let mut output = Vec::new();
            let error = write_database_export_rows(
                &mut output,
                &[vec![json!(value)]],
                &["shape".into()],
                &[Some("geometry".into())],
                &[],
                "places",
                "public",
                &DatabaseType::Postgres,
                SqlInsertDialect::Source,
            )
            .unwrap_err();
            assert!(error.contains("expected hexadecimal EWKB"));
            assert!(output.is_empty());
        }
        let marker = json!("DBX_PG_EWKB:0101000000000000000000F03F0000000000000040");
        for (db, column_type) in [
            (Some(DatabaseType::Mysql), Some("geometry")),
            (Some(DatabaseType::Xugu), Some("geometry")),
            (Some(DatabaseType::Postgres), Some("text")),
            (Some(DatabaseType::Postgres), Some("geometry(Point,4326)[]")),
            (Some(DatabaseType::Postgres), Some("geography(Point,4326)[]")),
            (Some(DatabaseType::Postgres), None),
            (None, Some("geometry")),
        ] {
            assert!(super::postgres_spatial_export_hex(&marker, db, column_type).unwrap().is_none());
        }
    }

    #[test]
    fn postgres_spatial_export_projection_handles_qualified_types_and_quoted_identifiers() {
        let columns = vec!["id".into(), "shape\"quoted".into(), "location".into(), "label".into()];
        let types = vec![
            Some("int".into()),
            Some("\"spatial\".\"geometry\"(PointZ,4326)".into()),
            Some("spatial.geography".into()),
            Some("text".into()),
        ];
        let sql = database_export_select_sql(&columns, &types, "places", "public", &DatabaseType::Postgres, None);
        assert_eq!(sql, "SELECT \"id\", 'DBX_PG_EWKB:' || \"shape\"\"quoted\"::text, 'DBX_PG_EWKB:' || \"location\"::text, \"label\" FROM \"public\".\"places\"");
        let paged = crate::transfer::keyset_pagination_sql_with_identifier_quote(
            &columns,
            "places",
            "public",
            &DatabaseType::Postgres,
            &["id".into()],
            &[json!(7)],
            2,
            None,
        );
        let rewritten = replace_database_export_select_list(paged, &columns, &types, &DatabaseType::Postgres);
        assert!(rewritten.contains("WHERE \"id\" > 7"), "{rewritten}");
        assert!(rewritten.contains("ORDER BY \"id\" ASC LIMIT 2"), "{rewritten}");
        assert!(rewritten.contains("'DBX_PG_EWKB:' || \"location\"::text"));
    }

    #[test]
    fn xugu_spatial_export_selects_ewkt_to_preserve_srid() {
        let sql = database_export_select_sql(
            &["id".to_string(), "shape".to_string(), "location".to_string(), "name".to_string()],
            &[
                Some("INTEGER".to_string()),
                Some("GEOMETRY".to_string()),
                Some("GEOGRAPHY".to_string()),
                Some("VARCHAR(32)".to_string()),
            ],
            "places",
            "app",
            &DatabaseType::Xugu,
            None,
        );

        assert_eq!(
            sql,
            "SELECT \"id\", ST_AsEWKT(\"shape\") AS \"shape\", ST_AsEWKT(\"location\") AS \"location\", \"name\" FROM \"app\".\"places\""
        );
    }

    #[test]
    fn xugu_spatial_export_replays_ewkt_and_keeps_plain_wkt_compatible() {
        assert_eq!(
            format_xugu_spatial_export_literal(
                &json!("SRID=3857;POINT(1 2)"),
                Some(DatabaseType::Xugu),
                Some("GEOMETRY"),
            ),
            Some("ST_GeomFromEWKT('SRID=3857;POINT(1 2)')".to_string())
        );
        assert_eq!(
            format_xugu_spatial_export_literal(&json!("POINT(1 2)"), Some(DatabaseType::Xugu), Some("GEOGRAPHY"),),
            Some("'POINT(1 2)'".to_string())
        );
        assert_eq!(
            format_xugu_spatial_export_literal(&Value::Null, Some(DatabaseType::Xugu), Some("GEOMETRY")),
            Some("NULL".to_string())
        );
        assert!(format_xugu_spatial_export_literal(
            &json!("SRID=3857;POINT(1 2)"),
            Some(DatabaseType::Xugu),
            Some("VARCHAR")
        )
        .is_none());
        assert!(format_xugu_spatial_export_literal(
            &json!("SRID=3857;POINT(1 2)"),
            Some(DatabaseType::Postgres),
            Some("GEOMETRY")
        )
        .is_none());
    }

    #[test]
    fn xugu_spatial_metadata_recovers_missing_type_and_cell_srid() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Xugu),
            identifier_quote: None,
            schema: Some("app".to_string()),
            table_name: Some("places".to_string()),
            qualified_table_name: None,
            columns: vec!["shape".to_string()],
            column_types: vec![None],
            column_extras: vec![None],
            spatial_columns: vec![SpatialColumn { column_index: 0, srid: Some(3857) }],
            spatial_values: vec![vec![Some(3857)]],
            rows: vec![vec![json!("POINT(1 2)")]],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "app"."places" ("shape") VALUES (ST_GeomFromEWKT('SRID=3857;POINT(1 2)'));"#.to_string()
            ]
        );
    }

    #[test]
    fn sqlserver_spatial_export_literal_formatting() {
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("geometry")
            ),
            Some("geometry::STGeomFromText('POINT (1 2)', 0)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("geography")
            ),
            Some("geography::STGeomFromText('POINT (1 2)', 4326)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("SRID=3857;POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("geometry")
            ),
            Some("geometry::STGeomFromText('POINT (1 2)', 3857)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("SRID=4326;POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("geography")
            ),
            Some("geography::STGeomFromText('POINT (1 2)', 4326)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("geometry::STGeomFromText('POINT (1 2)', 0)"),
                Some(DatabaseType::SqlServer),
                Some("geometry")
            ),
            Some("geometry::STGeomFromText('POINT (1 2)', 0)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(&Value::Null, Some(DatabaseType::SqlServer), Some("geometry")),
            Some("NULL".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("[sys].[geometry]")
            ),
            Some("geometry::STGeomFromText('POINT (1 2)', 0)".to_string())
        );
        assert_eq!(
            format_sqlserver_spatial_export_literal(
                &json!("POINT (1 2)"),
                Some(DatabaseType::SqlServer),
                Some("sys.geography")
            ),
            Some("geography::STGeomFromText('POINT (1 2)', 4326)".to_string())
        );
        assert!(format_sqlserver_spatial_export_literal(
            &json!("POINT (1 2)"),
            Some(DatabaseType::SqlServer),
            Some("varchar")
        )
        .is_none());
        assert!(format_sqlserver_spatial_export_literal(
            &json!("POINT (1 2)"),
            Some(DatabaseType::Postgres),
            Some("geometry")
        )
        .is_none());
    }

    #[test]
    fn sqlserver_spatial_export_with_real_driver_mixed_srid() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("spatial_data".to_string()),
            qualified_table_name: None,
            columns: vec!["geom".to_string(), "geog".to_string()],
            column_types: vec![Some("geometry".to_string()), Some("geography".to_string())],
            column_extras: vec![None, None],
            spatial_columns: vec![
                SpatialColumn { column_index: 0, srid: Some(0) },
                SpatialColumn { column_index: 1, srid: Some(4326) },
            ],
            // Real driver result shape: rows contain plain WKT without SRID prefix,
            // while spatial_values holds per-cell SRIDs.
            spatial_values: vec![
                vec![Some(3857), Some(4326)],
                vec![Some(2154), Some(4269)],
                vec![None, None], // column fallback: 0 for geometry, 4326 for geography
            ],
            rows: vec![
                vec![json!("POINT (1 2)"), json!("POINT (10 20)")],
                vec![json!("POINT (3 4)"), json!("POINT (30 40)")],
                vec![json!("POINT (5 6)"), json!("POINT (50 60)")],
            ],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO [dbo].[spatial_data] ([geom], [geog]) VALUES\n(geometry::STGeomFromText('POINT (1 2)', 3857), geography::STGeomFromText('POINT (10 20)', 4326)),\n(geometry::STGeomFromText('POINT (3 4)', 2154), geography::STGeomFromText('POINT (30 40)', 4269)),\n(geometry::STGeomFromText('POINT (5 6)', 0), geography::STGeomFromText('POINT (50 60)', 4326));".to_string()
            ]
        );
    }

    #[test]
    fn sqlserver_spatial_metadata_recovers_missing_type_and_cell_srid() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("places".to_string()),
            qualified_table_name: None,
            columns: vec!["geom".to_string(), "geog".to_string(), "untyped_geom".to_string()],
            column_types: vec![Some("geometry".to_string()), Some("geography".to_string()), None],
            column_extras: vec![None, None, None],
            spatial_columns: vec![
                SpatialColumn { column_index: 0, srid: Some(0) },
                SpatialColumn { column_index: 1, srid: Some(4326) },
                SpatialColumn { column_index: 2, srid: Some(3857) },
            ],
            spatial_values: vec![vec![Some(0), Some(4326), Some(3857)]],
            rows: vec![vec![json!("POINT (1 2)"), json!("POINT (3 4)"), json!("POINT (5 6)")]],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO [dbo].[places] ([geom], [geog], [untyped_geom]) VALUES (geometry::STGeomFromText('POINT (1 2)', 0), geography::STGeomFromText('POINT (3 4)', 4326), geometry::STGeomFromText('POINT (5 6)', 3857));"#.to_string()
            ]
        );
    }

    #[test]
    fn sqlserver_spatial_standard_insert_dialect_keeps_plain_literal() {
        let statements = build_export_insert_statements_excluding_with_dialect(
            BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::SqlServer),
                identifier_quote: None,
                schema: Some("dbo".to_string()),
                table_name: Some("places".to_string()),
                qualified_table_name: None,
                columns: vec!["geom".to_string()],
                column_types: vec![Some("geometry".to_string())],
                column_extras: vec![None],
                spatial_columns: vec![SpatialColumn { column_index: 0, srid: Some(0) }],
                spatial_values: vec![vec![Some(0)]],
                rows: vec![vec![json!("POINT (1 2)")]],
                batch_size: None,
                preserve_original_language: false,
            },
            &[],
            SqlInsertDialect::Standard,
        )
        .unwrap();

        assert_eq!(statements, vec![r#"INSERT INTO "dbo"."places" ("geom") VALUES ('POINT (1 2)');"#.to_string()]);
    }

    #[test]
    fn postgres_spatial_export_replays_cell_srid_as_ewkt_constructor() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("test1".to_string()),
            qualified_table_name: None,
            columns: vec!["geom".to_string()],
            column_types: vec![Some("geometry(MultiLineString,4326)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: vec![SpatialColumn { column_index: 0, srid: Some(4326) }],
            spatial_values: vec![vec![Some(4326)]],
            rows: vec![vec![json!(
                "MULTILINESTRING((111.47973516000008 29.608448041000088,111.48161796000005 29.61126099100011))"
            )]],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "public"."test1" ("geom") VALUES (ST_GeomFromEWKT('SRID=4326;MULTILINESTRING((111.47973516000008 29.608448041000088,111.48161796000005 29.61126099100011))'));"#.to_string()
            ]
        );
    }

    #[test]
    fn postgres_spatial_export_keeps_plain_wkt_when_srid_unknown_or_zero() {
        let unknown = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("test1".to_string()),
            qualified_table_name: None,
            columns: vec!["geom".to_string()],
            column_types: vec![Some("geometry(Point,4326)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: vec![SpatialColumn { column_index: 0, srid: None }],
            spatial_values: vec![vec![None]],
            rows: vec![vec![json!("POINT(1 2)")]],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();
        assert_eq!(unknown, vec![r#"INSERT INTO "public"."test1" ("geom") VALUES ('POINT(1 2)');"#.to_string()]);

        let zero = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("test1".to_string()),
            qualified_table_name: None,
            columns: vec!["geom".to_string()],
            column_types: vec![Some("geometry(Point,0)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: vec![SpatialColumn { column_index: 0, srid: Some(0) }],
            spatial_values: vec![vec![Some(0)]],
            rows: vec![vec![json!("POINT(1 2)")]],
            batch_size: None,
            preserve_original_language: false,
        })
        .unwrap();
        assert_eq!(zero, vec![r#"INSERT INTO "public"."test1" ("geom") VALUES ('POINT(1 2)');"#.to_string()]);
    }

    #[test]
    fn postgres_spatial_export_literal_unit() {
        // Non-geometry columns and other databases must fall through untouched.
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("POINT(1 2)"),
                Some(DatabaseType::Postgres),
                Some("varchar"),
                Some(4326)
            ),
            None
        );
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("POINT(1 2)"),
                Some(DatabaseType::Mysql),
                Some("geometry"),
                Some(4326)
            ),
            None
        );
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("POINT(1 2)"),
                Some(DatabaseType::Xugu),
                Some("GEOMETRY"),
                Some(4326)
            ),
            None
        );
        // NULL and non-string cells keep the generic typed path.
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &Value::Null,
                Some(DatabaseType::Postgres),
                Some("geometry"),
                Some(4326)
            ),
            None
        );
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!(123),
                Some(DatabaseType::Postgres),
                Some("geometry"),
                Some(4326)
            ),
            None
        );
        // An already-EWKT cell replays verbatim inside the constructor.
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("SRID=3857;POINT(1 2)"),
                Some(DatabaseType::Postgres),
                Some("GEOMETRY"),
                Some(4326)
            ),
            Some("ST_GeomFromEWKT('SRID=3857;POINT(1 2)')".to_string())
        );
        // Geography columns also accept the geometry constructor (PostGIS
        // implicit cast geometry→geography on assignment).
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("POINT(1 2)"),
                Some(DatabaseType::Postgres),
                Some("geography(Point,4326)"),
                Some(4326)
            ),
            Some("ST_GeomFromEWKT('SRID=4326;POINT(1 2)')".to_string())
        );
        // Case-insensitive type matching with a typmod suffix.
        assert_eq!(
            format_postgres_spatial_export_literal_with_srid(
                &json!("MULTILINESTRING((1 2,3 4))"),
                Some(DatabaseType::Postgres),
                Some("GEOMETRY(MultiLineString,4326)"),
                Some(4326)
            ),
            Some("ST_GeomFromEWKT('SRID=4326;MULTILINESTRING((1 2,3 4))')".to_string())
        );
    }

    #[test]
    fn database_specific_boolean_export_literals() {
        let sqlserver_statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("flags".to_string()),
            qualified_table_name: None,
            columns: vec!["typed_true".to_string(), "untyped_false".to_string(), "typed_null".to_string()],
            column_types: vec![Some("bit".to_string()), None, Some("bit".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(true), json!(false), Value::Null]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();
        let postgres_statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("flags".to_string()),
            qualified_table_name: None,
            columns: vec!["enabled".to_string(), "disabled".to_string(), "unknown".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(true), json!(false), Value::Null]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            sqlserver_statements,
            vec!["INSERT INTO [dbo].[flags] ([typed_true], [untyped_false], [typed_null]) VALUES (1, 0, NULL);"]
        );
        assert_eq!(
            postgres_statements,
            vec![
                "INSERT INTO \"public\".\"flags\" (\"enabled\", \"disabled\", \"unknown\") VALUES (TRUE, FALSE, NULL);"
            ]
        );
    }

    #[test]
    fn ansi_export_keeps_backslashes_literal_and_doubles_quotes() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: None,
            table_name: Some("t".to_string()),
            qualified_table_name: None,
            columns: vec!["note".to_string()],
            column_types: vec![Some("nvarchar(255)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(r"C:\new\it's")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO [t] ([note]) VALUES (N'C:\\new\\it''s');"]);
    }

    #[test]
    fn clickhouse_and_snowflake_export_escape_backslashes() {
        for database_type in [DatabaseType::ClickHouse, DatabaseType::Snowflake] {
            let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
                database_type: Some(database_type),
                identifier_quote: None,
                schema: None,
                table_name: Some("t".to_string()),
                qualified_table_name: None,
                columns: vec!["note".to_string()],
                column_types: vec![Some("String".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(r"C:\new\it's")]],
                batch_size: Some(10),
                preserve_original_language: false,
            })
            .unwrap();

            let expected = match database_type {
                DatabaseType::ClickHouse => r"INSERT INTO `t` (`note`) VALUES ('C:\\new\\it''s');",
                DatabaseType::Snowflake => r#"INSERT INTO "t" ("note") VALUES ('C:\\new\\it''s');"#,
                _ => unreachable!(),
            };
            assert_eq!(
                statements,
                vec![expected],
                "backslash-escaping dialect {database_type:?} must double backslashes"
            );
        }
    }

    #[test]
    fn tdengine_export_escapes_backslashes_and_quotes() {
        // #15456: TDengine parses `\` escape sequences inside single-quoted
        // literals, so a stored `\\` exported verbatim round-trips as a single
        // `\` — silent data corruption. The export must double `\` for
        // TDengine (identifier quoting is backtick per dialect).
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Tdengine),
            identifier_quote: None,
            schema: None,
            table_name: Some("gw1".to_string()),
            qualified_table_name: None,
            columns: vec!["json_desc".to_string()],
            column_types: vec![Some("VARCHAR(1000)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(r#"{"a":"x\\y"}"#)], vec![json!(r"C:\new\it's")], vec![json!("中文\\日文")]],
            // batch_size 是「每条 INSERT 最多行数」而不是语句条数；置 1 让每行
            // 独立成句，便于逐字面量断言（多行合并由既有批量路径覆盖）。
            batch_size: Some(1),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO `gw1` (`json_desc`) VALUES ('{"a":"x\\\\y"}');"#,
                r"INSERT INTO `gw1` (`json_desc`) VALUES ('C:\\new\\it''s');",
                r"INSERT INTO `gw1` (`json_desc`) VALUES ('中文\\日文');",
            ],
            "TDengine must double backslashes so the re-import keeps the stored bytes"
        );
    }

    #[test]
    fn clickhouse_and_snowflake_export_spell_the_sub_byte_as_a_hex_escape() {
        // `\Z` is a MySQL-family escape. ClickHouse reads it as a literal
        // backslash followed by `Z` (verified on the ClickHouse playground,
        // 26.10.1.448: `hex('a\Zb')` is `615C5A62`), and Snowflake drops the
        // backslash and yields `Z`. Both accept `\xhh`, which is the byte the
        // value holds (`hex('a\x1ab')` is `611A62`). Exporting `\Z` to them
        // would rewrite a stored SUB byte, so the escape has to be
        // dialect-specific.
        for database_type in [DatabaseType::ClickHouse, DatabaseType::Snowflake] {
            let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
                database_type: Some(database_type),
                identifier_quote: None,
                schema: None,
                table_name: Some("t".to_string()),
                qualified_table_name: None,
                columns: vec!["note".to_string()],
                column_types: vec![Some("String".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!("a\x1ab")]],
                batch_size: Some(10),
                preserve_original_language: false,
            })
            .unwrap();

            let expected = match database_type {
                DatabaseType::ClickHouse => r"INSERT INTO `t` (`note`) VALUES ('a\x1ab');",
                DatabaseType::Snowflake => r#"INSERT INTO "t" ("note") VALUES ('a\x1ab');"#,
                _ => unreachable!(),
            };
            assert_eq!(statements, vec![expected], "dialect {database_type:?} must not emit the MySQL-only \\Z escape");
        }
    }

    #[test]
    fn mysql_export_still_uses_the_backslash_z_escape() {
        // MySQL has no `\xhh` escape, so the SUB byte must keep `\Z` there.
        // Guards against "fixing" the ClickHouse/Snowflake spelling everywhere.
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("t".to_string()),
            qualified_table_name: None,
            columns: vec!["note".to_string()],
            column_types: vec![Some("text".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("a\x1ab")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec![r"INSERT INTO `t` (`note`) VALUES ('a\Zb');"]);
    }

    #[test]
    fn sqlserver_export_prefixes_unicode_string_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("people".to_string()),
            qualified_table_name: None,
            columns: vec![
                "name".to_string(),
                "code".to_string(),
                "legacy_note".to_string(),
                "alias_name".to_string(),
                "plain_text".to_string(),
                "missing".to_string(),
            ],
            column_types: vec![
                Some("NVARCHAR(255)".to_string()),
                Some(" nchar (10) ".to_string()),
                Some("ntext".to_string()),
                Some("sysname".to_string()),
                Some("varchar(255)".to_string()),
                Some("nvarchar(20)".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!("张'三"),
                json!("中文"),
                json!("旧文本"),
                json!("别名"),
                json!("plain"),
                Value::Null,
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO [dbo].[people] ([name], [code], [legacy_note], [alias_name], [plain_text], [missing]) VALUES (N'张''三', N'中文', N'旧文本', N'别名', 'plain', NULL);"
            ]
        );
    }

    #[test]
    fn sqlserver_export_keeps_binary_values_as_hex_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("bin_probe".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "payload".to_string(), "label".to_string(), "empty_payload".to_string()],
            column_types: vec![
                Some("int".to_string()),
                Some("varbinary(max)".to_string()),
                Some("nvarchar(50)".to_string()),
                Some("binary(8)".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!(1), json!("0x0011FFEE"), json!("中文"), json!("0x")],
                vec![json!(2), Value::Null, json!("plain"), json!("0XABcd")],
                vec![json!(3), json!("0xzz"), json!("text"), json!("not-hex")],
            ],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO [dbo].[bin_probe] ([id], [payload], [label], [empty_payload]) VALUES\n(1, 0x0011FFEE, N'中文', 0x),\n(2, NULL, N'plain', 0xABcd),\n(3, '0xzz', N'text', 'not-hex');"
            ]
        );
    }

    #[test]
    fn sqlserver_database_export_keeps_binary_values_as_hex_literals() {
        let sql = build_database_sql_export(BuildDatabaseSqlExportOptions {
            database_name: "dbx10411".to_string(),
            exported_at: Some("2026-09-28T00:00:00.000Z".to_string()),
            tables: vec![ExportedTableSql {
                display_name: "test.dbo.bin_probe".to_string(),
                database_type: Some(DatabaseType::SqlServer),
                identifier_quote: None,
                schema: Some("dbo".to_string()),
                table_name: Some("bin_probe".to_string()),
                qualified_table_name: None,
                ddl: None,
                columns: vec!["id".to_string(), "payload".to_string()],
                column_types: vec![Some("int".to_string()), Some("varbinary(max)".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1), json!("0x0011ffee")], vec![json!(2), Value::Null]],
                truncated: false,
            }],
            row_limit_per_table: None,
            insert_batch_size: None,
            insert_dialect: SqlInsertDialect::Source,
            connection_id: None,
            database: None,
            schema: None,
            omit_auto_increment: false,
            omit_database_qualifier: false,
            preserve_original_language: false,
        })
        .expect("build SQL Server database export");

        assert!(sql.contains("(1, 0x0011ffee)"), "binary literal missing from export: {sql}");
        assert!(!sql.contains("'0x0011ffee'"), "binary values must not be exported as strings: {sql}");
    }

    #[test]
    fn mysql_export_inserts_escape_control_characters() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("notes".to_string()),
            qualified_table_name: None,
            columns: vec!["body".to_string()],
            column_types: vec![Some("text".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("line1\nline2\tcol\rend\\slash\0\x1aO'Hara")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO `notes` (`body`) VALUES ('line1\\nline2\\tcol\\rend\\\\slash\\0\\ZO''Hara');"]
        );
    }

    #[test]
    fn export_insert_batches_split_on_statement_bytes() {
        let long_value = "x".repeat(300_000);
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("payloads".to_string()),
            qualified_table_name: None,
            columns: vec!["payload".to_string()],
            column_types: vec![Some("longtext".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(long_value.clone())], vec![json!(long_value)]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements.len(), 2);
        assert!(statements.iter().all(|statement| statement.matches("INSERT INTO").count() == 1));
    }

    #[test]
    fn sqlserver_export_caps_multi_row_insert_at_1000_rows() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("items".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string()],
            column_types: vec![Some("int".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: (0..1001).map(|id| vec![json!(id)]).collect(),
            batch_size: Some(2000),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0].matches("),\n(").count(), 999);
        assert_eq!(statements[1].matches("),\n(").count(), 0);
    }

    #[test]
    fn doris_export_inserts_escape_control_characters() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Doris),
            identifier_quote: None,
            schema: Some("warehouse".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["message".to_string()],
            column_types: vec![Some("varchar(255)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("first\nsecond\tthird")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO `warehouse`.`events` (`message`) VALUES ('first\\nsecond\\tthird');"]);
    }

    #[test]
    fn postgres_export_inserts_escape_control_characters() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("notes".to_string()),
            qualified_table_name: None,
            columns: vec!["body".to_string()],
            column_types: vec![Some("text".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("line1\nline2\tend")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO \"public\".\"notes\" (\"body\") VALUES (E'line1\\nline2\\tend');"]);
    }

    #[test]
    fn postgres_bytea_export_decodes_valid_dbx_hex_values() {
        const ZIP_HEX: &str = "504b03041400080008007496195d00000000000000000000000009000900746573742e6a736f6e5554050001bd738d6a013100ceff7b0a2020227469746c65223a202254657374222c0a20202274657874223a202248656c6c6f2c20776f726c6421220a7d0a504b07083f90bb503600000031000000504b010214031400080008007496195d3f90bb503600000031000000090009000000000000000000b48100000000746573742e6a736f6e5554050001bd738d6a504b0506000000000100010040000000760000000000";
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("attachments".to_string()),
            qualified_table_name: None,
            columns: vec![
                "zip_content".to_string(),
                "empty_content".to_string(),
                "uppercase_content".to_string(),
                "nullable_content".to_string(),
                "plain_text".to_string(),
            ],
            column_types: vec![
                Some("bytea".to_string()),
                Some("bytea".to_string()),
                Some("bytea".to_string()),
                Some("bytea".to_string()),
                Some("text".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(format!("0x{ZIP_HEX}")), json!("0x"), json!("0XABcd"), Value::Null, json!("0xABcd")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![format!(
                "INSERT INTO \"public\".\"attachments\" (\"zip_content\", \"empty_content\", \"uppercase_content\", \"nullable_content\", \"plain_text\") VALUES (decode('{ZIP_HEX}','hex'), decode('','hex'), decode('ABcd','hex'), NULL, '0xABcd');"
            )]
        );
    }

    #[test]
    fn postgres_bytea_export_decodes_text_protocol_hex_values() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("attachments".to_string()),
            qualified_table_name: None,
            columns: vec!["payload".to_string(), "odd_hex".to_string(), "plain_text".to_string()],
            column_types: vec![Some("bytea".to_string()), Some("bytea".to_string()), Some("text".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(r"\x48656c6c6f"), json!(r"\xabc"), json!(r"\x48656c6c6f")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "public"."attachments" ("payload", "odd_hex", "plain_text") VALUES (decode('48656c6c6f','hex'), E'\\xabc', E'\\x48656c6c6f');"#
            ]
        );
    }

    #[test]
    fn postgres_bytea_export_quotes_invalid_or_non_string_values() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("attachments".to_string()),
            qualified_table_name: None,
            columns: vec!["odd_hex".to_string(), "invalid_hex".to_string(), "unexpected_number".to_string()],
            column_types: vec![Some("bytea".to_string()), Some("bytea".to_string()), Some("bytea".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("0xabc"), json!("0xgg"), json!(7)]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"public\".\"attachments\" (\"odd_hex\", \"invalid_hex\", \"unexpected_number\") VALUES ('0xabc', '0xgg', '7');"
            ]
        );
    }

    #[test]
    fn postgres_export_inserts_escape_quotes_and_backslashes_without_changing_plain_strings() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("notes".to_string()),
            qualified_table_name: None,
            columns: vec!["carriage_return".to_string(), "quote".to_string(), "path".to_string(), "plain".to_string()],
            column_types: vec![
                Some("text".to_string()),
                Some("text".to_string()),
                Some("text".to_string()),
                Some("text".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("line1\rline2"), json!("O'Hara"), json!(r"C:\tmp"), json!("plain")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "public"."notes" ("carriage_return", "quote", "path", "plain") VALUES (E'line1\rline2', 'O''Hara', E'C:\\tmp', 'plain');"#
            ]
        );
    }

    #[test]
    fn postgres_jsonb_export_preserves_json_escape_sequences() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["payload".to_string()],
            column_types: vec![Some("jsonb".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(r#"{"text":"say \"hi\"","path":"C:\\tmp","quote":"O'Hara"}"#)]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "public"."events" ("payload") VALUES (E'{"text":"say \\"hi\\"","path":"C:\\\\tmp","quote":"O''Hara"}');"#
            ]
        );
    }

    #[tokio::test]
    async fn kingbase_database_export_uses_the_selected_pools_identifier_quote() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_app_state(dir.path()).await;
        let db_type = DatabaseType::Kingbase;
        let columns = ["a`b".to_string()];
        let table = "config_info_aggr";
        let schema = "nacos_config";
        for (pool_key, quote, qualified, column) in [
            ("mysql", Some("`"), "`nacos_config`.`config_info_aggr`", "`a``b`"),
            ("postgres", Some("\""), r#""nacos_config"."config_info_aggr""#, r#""a`b""#),
            ("unknown", None, r#""nacos_config"."config_info_aggr""#, r#""a`b""#),
        ] {
            let mut client = crate::db::agent_driver::AgentDriverClient::test_stub();
            client.set_identifier_quote(quote.map(str::to_owned));
            state
                .update_connection_pools(|pools| {
                    pools.insert(pool_key.to_string(), PoolKind::agent(client));
                })
                .await;
            let resolved = super::database_export_identifier_quote(&state, "kb", pool_key, &db_type).await.unwrap();
            let sql = crate::transfer::keyset_pagination_sql_with_identifier_quote(
                &columns,
                table,
                schema,
                &db_type,
                &columns,
                &[],
                10,
                resolved.as_deref(),
            );
            assert!(sql.starts_with(&format!("SELECT {column} FROM {qualified} ORDER BY {column} ASC ")), "{sql}");

            let mut file = Vec::new();
            write_database_export_rows_with_mode(
                &mut file,
                &[vec![json!(1)]],
                &columns,
                &[Some("int".into())],
                &[None],
                table,
                schema,
                &db_type,
                resolved.as_deref(),
                SqlInsertDialect::Source,
                SqlInsertMode::default(),
                false,
                None,
                false,
            )
            .unwrap();
            assert_eq!(String::from_utf8(file).unwrap(), format!("INSERT INTO {qualified} ({column}) VALUES (1);\n"));
        }
    }

    #[test]
    fn opengauss_b_database_export_quotes_stream_and_insert_identifiers() {
        let db_type = DatabaseType::OpenGauss;
        let columns = ["value`name".to_string()];
        let types = [Some("text".to_string())];
        let table = "order.items";
        let schema = "My Schema";
        assert_eq!(postgres_create_schema_sql(schema, &db_type, Some("`")), "CREATE SCHEMA IF NOT EXISTS `My Schema`;");
        assert_eq!(
            drop_table_if_exists_sql(table, schema, &db_type, Some("`")),
            "DROP TABLE IF EXISTS `My Schema`.`order.items`;"
        );
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                db_type,
                &ObjectSourceKind::View,
                "active`users",
                "SELECT 1",
                schema,
                false,
                Some("`"),
            ),
            "CREATE OR REPLACE VIEW `My Schema`.`active``users` AS\nSELECT 1;"
        );
        let full_view = r#"CREATE OR REPLACE VIEW "My Schema"."MixedView" AS SELECT "Id", '"keep"' FROM "My Schema"."Order.Items";"#;
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                db_type,
                &ObjectSourceKind::View,
                "MixedView",
                full_view,
                schema,
                false,
                Some("`"),
            ),
            r#"CREATE OR REPLACE VIEW `My Schema`.`MixedView` AS SELECT `Id`, '"keep"' FROM `My Schema`.`Order.Items`;"#
        );
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                db_type,
                &ObjectSourceKind::View,
                "MixedView",
                full_view,
                schema,
                false,
                Some("\""),
            ),
            full_view
        );
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                DatabaseType::Postgres,
                &ObjectSourceKind::View,
                "MixedView",
                full_view,
                schema,
                false,
                Some("`"),
            ),
            r#"CREATE OR REPLACE VIEW `My Schema`.`MixedView` AS SELECT `Id`, '"keep"' FROM `My Schema`.`Order.Items`;"#
        );
        // Native B-mode procedures can use double quotes for string literals in unquoted bodies.
        let b_mode_procedure = "CREATE OR REPLACE PROCEDURE `My Schema`.`mark_active`()\nBEGIN\n    UPDATE `My Schema`.`Orders` SET `status` = \"active\";\nEND;";
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                db_type,
                &ObjectSourceKind::Procedure,
                "mark_active",
                b_mode_procedure,
                schema,
                false,
                Some("`"),
            ),
            b_mode_procedure
        );
        assert_eq!(
            build_database_export_object_source_sql_with_quote(
                DatabaseType::Postgres,
                &ObjectSourceKind::Procedure,
                "mark_active",
                b_mode_procedure,
                schema,
                false,
                Some("`"),
            ),
            b_mode_procedure
        );
        assert_eq!(
            database_export_select_sql(&columns, &types, table, schema, &db_type, Some("\"")),
            r#"SELECT "value`name" FROM "My Schema"."order.items""#
        );
        assert_eq!(
            database_export_select_sql(&columns, &types, table, schema, &db_type, Some("`")),
            "SELECT `value``name` FROM `My Schema`.`order.items`"
        );
        assert_eq!(
            native_stream_order_expression(Some("value`name"), true, &["Key".into()], true, &db_type, Some("`"))
                .as_deref(),
            Some("`value``name` DESC, `Key` ASC")
        );
        for dialect in [SqlInsertDialect::Source, SqlInsertDialect::Standard] {
            let mut file = Vec::new();
            write_database_export_rows_with_mode(
                &mut file,
                &[vec![json!(r#""public""#)]],
                &columns,
                &types,
                &[None],
                table,
                schema,
                &db_type,
                Some("`"),
                dialect,
                SqlInsertMode::default(),
                false,
                None,
                false,
            )
            .unwrap();
            assert_eq!(
                String::from_utf8(file).unwrap(),
                "INSERT INTO `My Schema`.`order.items` (`value``name`) VALUES ('\"public\"');\n"
            );
        }
    }

    #[test]
    fn opengauss_export_inserts_escape_quotes_without_doubling_backslashes() {
        let style = r#""{\"paddingTop\":\"20vh\",\"fontSize\":16}""#;
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::OpenGauss),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("dbx_issue_json".to_string()),
            qualified_table_name: None,
            columns: vec!["comment_text".to_string(), "style".to_string()],
            column_types: vec![Some("text".to_string()), Some("json".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("逻辑删除标志：'0'-未删除，'1'-已删除"), json!(style)]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        let expected_style = format!("'{style}'");
        assert_eq!(
            statements,
            vec![format!(
                "INSERT INTO \"public\".\"dbx_issue_json\" (\"comment_text\", \"style\") VALUES ('逻辑删除标志：''0''-未删除，''1''-已删除', {expected_style});"
            )]
        );
    }

    #[test]
    fn postgres_export_keeps_json_escape_sequences_for_the_same_value() {
        let style = r#""{\"paddingTop\":\"20vh\",\"fontSize\":16}""#;
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("dbx_issue_json".to_string()),
            qualified_table_name: None,
            columns: vec!["style".to_string()],
            column_types: vec![Some("json".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(style)]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        let expected_style = format!("E'{}'", style.replace('\\', "\\\\"));
        assert_eq!(
            statements,
            vec![format!("INSERT INTO \"public\".\"dbx_issue_json\" (\"style\") VALUES ({expected_style});")]
        );
    }

    #[test]
    fn postgres_vector_export_preserves_pgvector_bracket_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("items".to_string()),
            qualified_table_name: None,
            columns: vec![
                "id".to_string(),
                "embedding".to_string(),
                "qualified_embedding".to_string(),
                "compact_embedding".to_string(),
                "labels".to_string(),
                "embedding_history".to_string(),
            ],
            column_types: vec![
                Some("integer".to_string()),
                Some("vector(2)".to_string()),
                Some("public.vector".to_string()),
                Some("halfvec(2)".to_string()),
                Some("text[]".to_string()),
                Some("public.vector(2)[]".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!(1),
                json!([1.2, 3.4]),
                json!(["5", "6"]),
                json!([-0.25, 4]),
                json!(["x", "y"]),
                json!([[1.2, 3.4], [5, 6]]),
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                r#"INSERT INTO "public"."items" ("id", "embedding", "qualified_embedding", "compact_embedding", "labels", "embedding_history") VALUES (1, '[1.2,3.4]', '[5,6]', '[-0.25,4]', '{"x","y"}', '{{1.2,3.4},{5,6}}');"#
            ]
        );
    }

    #[test]
    fn builds_batched_insert_statements_for_export() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("users".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("O'Hara")], vec![json!(3), json!("Linus")]],
            batch_size: Some(2),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `users` (`id`, `name`) VALUES\n(1, 'Ada'),\n(2, 'O''Hara');",
                "INSERT INTO `users` (`id`, `name`) VALUES (3, 'Linus');",
            ]
        );
    }

    #[test]
    fn batched_insert_statements_write_each_row_on_its_own_line() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("users".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("O'Hara")], vec![json!(3), json!("Linus")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO `users` (`id`, `name`) VALUES\n(1, 'Ada'),\n(2, 'O''Hara'),\n(3, 'Linus');"]
        );
    }

    #[test]
    fn single_row_batches_keep_the_compact_insert_layout() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("users".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Linus")]],
            batch_size: Some(1),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `users` (`id`, `name`) VALUES (1, 'Ada');",
                "INSERT INTO `users` (`id`, `name`) VALUES (2, 'Linus');",
            ]
        );
    }

    #[test]
    fn oracle_export_writes_raw_values_as_hextoraw() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Oracle),
            identifier_quote: None,
            schema: None,
            table_name: Some("BINS".to_string()),
            qualified_table_name: None,
            columns: vec!["R".to_string(), "LR".to_string(), "NOTE".to_string()],
            column_types: ["RAW(16)", "LONG RAW", "VARCHAR2(20)"].map(|kind| Some(kind.to_string())).to_vec(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("0x00ffdeadbeef"), json!("0x01"), json!("0x01")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO \"BINS\" (\"R\", \"LR\", \"NOTE\") VALUES (HEXTORAW('00ffdeadbeef'), HEXTORAW('01'), '0x01');"]
        );
    }

    #[test]
    fn decode_unicode_escapes_for_export_round_trips_vietnamese_text() {
        assert_eq!(decode_unicode_escapes_for_export("\\u1ed0ng gi\\u00f3 th\\u1eb3ng"), "Ống gió thẳng");
        // Leaves non-escape backslashes untouched (e.g. a literal path or doubled quote escape).
        assert_eq!(decode_unicode_escapes_for_export("600x200\\\" width"), "600x200\\\" width");
        // A text run with no `\u` escapes at all is returned unchanged (fast path).
        assert_eq!(decode_unicode_escapes_for_export("plain text"), "plain text");
        // Surrogate pairs decode to a single non-BMP character.
        assert_eq!(decode_unicode_escapes_for_export("\\ud83d\\ude00"), "😀");
        // A malformed/lone high surrogate is left as literal text instead of panicking or corrupting data.
        assert_eq!(decode_unicode_escapes_for_export("\\ud83dxyz"), "\\ud83dxyz");
    }

    #[test]
    fn preserve_original_language_option_decodes_unicode_escapes_in_exported_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: None,
            table_name: Some("VersionValue".to_string()),
            qualified_table_name: None,
            columns: vec!["jsonValues".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("{\"clientBoqItemName\":\"\\u1ed0ng gi\\u00f3 th\\u1eb3ng\"}")]],
            batch_size: Some(10),
            preserve_original_language: true,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO [VersionValue] ([jsonValues]) VALUES ('{\"clientBoqItemName\":\"Ống gió thẳng\"}');"]
        );
    }

    #[test]
    fn preserve_original_language_defaults_to_false_and_keeps_ascii_escapes() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: None,
            table_name: Some("VersionValue".to_string()),
            qualified_table_name: None,
            columns: vec!["jsonValues".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("{\"clientBoqItemName\":\"\\u1ed0ng gi\\u00f3 th\\u1eb3ng\"}")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO [VersionValue] ([jsonValues]) VALUES ('{\"clientBoqItemName\":\"\\u1ed0ng gi\\u00f3 th\\u1eb3ng\"}');"
            ]
        );
    }

    #[test]
    fn oracle_export_inserts_use_one_statement_per_row() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Oracle),
            identifier_quote: None,
            schema: Some("APP".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec!["ID".to_string(), "NAME".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")], vec![json!(2), json!("Linus")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');",
                "INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES (2, 'Linus');",
            ]
        );
    }

    #[test]
    fn oracle_export_omits_synthetic_rowid_from_insert_columns() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Oracle),
            identifier_quote: None,
            schema: Some("APP".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec!["__DBX_ROWID".to_string(), "ID".to_string(), "NAME".to_string()],
            column_types: vec![Some("VARCHAR2".to_string()), Some("NUMBER".to_string()), Some("VARCHAR2".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("AAAPr9AAEAAAAGfAAA"), json!(1), json!("Ada")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');"]);
    }

    #[test]
    fn oceanbase_oracle_export_omits_synthetic_rowid_from_insert_columns() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::OceanbaseOracle),
            identifier_quote: None,
            schema: Some("APP".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec!["__DBX_ROWID".to_string(), "ID".to_string(), "NAME".to_string()],
            column_types: vec![Some("VARCHAR2".to_string()), Some("NUMBER".to_string()), Some("VARCHAR2".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("*AAABk1AAEAAAAAgAAA"), json!(1), json!("Ada")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO \"APP\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');"]);
    }

    #[test]
    fn non_oracle_export_preserves_dbx_rowid_named_column() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("users".to_string()),
            qualified_table_name: None,
            columns: vec!["__DBX_ROWID".to_string(), "name".to_string()],
            column_types: Vec::new(),
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(7), json!("Ada")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO `users` (`__DBX_ROWID`, `name`) VALUES (7, 'Ada');"]);
    }

    #[test]
    fn oracle_date_columns_export_as_date_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Oracle),
            identifier_quote: None,
            schema: Some("APP".to_string()),
            table_name: Some("EVENTS".to_string()),
            qualified_table_name: None,
            columns: vec!["ID".to_string(), "CREATED_ON".to_string(), "RAW_TEXT".to_string()],
            column_types: vec![Some("NUMBER".to_string()), Some("DATE".to_string()), Some("VARCHAR2(64)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!(1), json!("2022-08-25T09:58:43Z"), json!("2022-08-25T09:58:43Z")],
                vec![json!(2), json!("2022-08-25T00:00:00Z"), json!("2022-08-25T00:00:00Z")],
            ],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"APP\".\"EVENTS\" (\"ID\", \"CREATED_ON\", \"RAW_TEXT\") VALUES (1, TO_DATE('2022-08-25 09:58:43', 'YYYY-MM-DD HH24:MI:SS'), '2022-08-25T09:58:43Z');",
                "INSERT INTO \"APP\".\"EVENTS\" (\"ID\", \"CREATED_ON\", \"RAW_TEXT\") VALUES (2, DATE '2022-08-25', '2022-08-25T00:00:00Z');",
            ]
        );
    }

    #[test]
    fn oracle_timestamp_columns_export_as_explicit_literals() {
        for database_type in [DatabaseType::Oracle, DatabaseType::OceanbaseOracle] {
            let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
                database_type: Some(database_type),
                identifier_quote: None,
                schema: Some("APP".to_string()),
                table_name: Some("EVENTS".to_string()),
                qualified_table_name: None,
                columns: vec![
                    "CREATED_AT".to_string(),
                    "UPDATED_AT".to_string(),
                    "RECORDED_AT".to_string(),
                    "LOCAL_RECORDED_AT".to_string(),
                    "DRIVER_CREATED_AT".to_string(),
                    "DRIVER_RECORDED_AT".to_string(),
                    "RAW_TEXT".to_string(),
                    "UNTYPED".to_string(),
                    "INVALID_AT".to_string(),
                    "SHAPED_INVALID_AT".to_string(),
                    "NULL_AT".to_string(),
                ],
                column_types: vec![
                    Some("TIMESTAMP(6)".to_string()),
                    Some("TIMESTAMP(6)".to_string()),
                    Some("TIMESTAMP(9) WITH TIME ZONE".to_string()),
                    Some("TIMESTAMP(6) WITH LOCAL TIME ZONE".to_string()),
                    Some("TimeStampDTY".to_string()),
                    Some("TimeStampTZ_DTY".to_string()),
                    Some("VARCHAR2(64)".to_string()),
                    None,
                    Some("TIMESTAMP(6)".to_string()),
                    Some("TIMESTAMP(6)".to_string()),
                    Some("TIMESTAMP".to_string()),
                ],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![
                    json!("2022-08-25 09:58:43.123456"),
                    json!("2022-08-26T10:59:44Z"),
                    json!("2022-08-27T11:00:45.123456789+08:00"),
                    json!("2022-08-28T12:01:46Z"),
                    json!("2022-08-29T13:02:47.123456"),
                    json!("2022-08-30T14:03:48-05:30"),
                    json!("2022-08-31T15:04:49Z"),
                    json!("2022-09-01T16:05:50Z"),
                    json!("not-a-timestamp"),
                    json!("2022-0'-25T09:58:43Z"),
                    Value::Null,
                ]],
                batch_size: Some(100),
                preserve_original_language: false,
            })
            .unwrap();

            assert_eq!(
                statements,
                vec![concat!(
                    "INSERT INTO \"APP\".\"EVENTS\" (\"CREATED_AT\", \"UPDATED_AT\", \"RECORDED_AT\", ",
                    "\"LOCAL_RECORDED_AT\", \"DRIVER_CREATED_AT\", \"DRIVER_RECORDED_AT\", \"RAW_TEXT\", ",
                    "\"UNTYPED\", \"INVALID_AT\", \"SHAPED_INVALID_AT\", \"NULL_AT\") VALUES ",
                    "(TO_TIMESTAMP('2022-08-25 09:58:43.123456', 'YYYY-MM-DD HH24:MI:SS.FF'), ",
                    "TO_TIMESTAMP('2022-08-26 10:59:44', 'YYYY-MM-DD HH24:MI:SS'), ",
                    "TO_TIMESTAMP_TZ('2022-08-27 11:00:45.123456789 +08:00', ",
                    "'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'), ",
                    "TO_TIMESTAMP_TZ('2022-08-28 12:01:46 +00:00', 'YYYY-MM-DD HH24:MI:SS TZH:TZM'), ",
                    "TO_TIMESTAMP('2022-08-29 13:02:47.123456', 'YYYY-MM-DD HH24:MI:SS.FF'), ",
                    "TO_TIMESTAMP_TZ('2022-08-30 14:03:48 -05:30', 'YYYY-MM-DD HH24:MI:SS TZH:TZM'), ",
                    "'2022-08-31T15:04:49Z', '2022-09-01T16:05:50Z', 'not-a-timestamp', ",
                    "'2022-0''-25T09:58:43Z', NULL);"
                )]
            );
        }
    }

    #[test]
    fn oracle_character_lob_exports_distinguish_empty_from_null() {
        for database_type in ["oracle", "oceanbase-oracle"] {
            let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
                "databaseType": database_type, "tableName": "LOB_VALUES",
                "columns": ["C", "N", "TXT"], "columnTypes": ["CLOB", "NCLOB", "VARCHAR2"],
                "rows": [["", "", ""], [null, null, null], [" ", " ", " "]]
            }))
            .unwrap();
            let sql = build_export_sql_insert(options.clone()).unwrap();
            assert!(sql.contains("VALUES (EMPTY_CLOB(), EMPTY_CLOB(), '')"), "{database_type}: {sql}");
            assert!(sql.contains("VALUES (NULL, NULL, NULL)"), "{database_type}: {sql}");
            assert!(sql.contains("VALUES (' ', ' ', ' ')"), "{database_type}: {sql}");
            let mut standard = options;
            standard.insert_dialect = SqlInsertDialect::Standard;
            let sql = build_export_sql_insert(standard).unwrap();
            assert!(sql.contains("('', '', '')"), "{database_type}: {sql}");
            assert!(!sql.contains("EMPTY_CLOB"), "{database_type}: {sql}");
        }
    }

    #[test]
    fn oceanbase_result_export_preserves_lobs_and_driver_timezone() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::OceanbaseOracle),
            identifier_quote: None,
            schema: None,
            table_name: Some("LOB_VALUES".to_string()),
            qualified_table_name: None,
            columns: vec!["C".into(), "B".into(), "TZ".into()],
            column_types: vec![Some("CLOB".into()), Some("BLOB".into()), Some("TIMESTAMP(9) WITH TIME ZONE".into())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!("text'完整"), json!("0x00ff0102"), json!("2026-10-13 12:34:56.123456789 +8:00")],
                vec![json!(""), json!("0x"), json!("2026-10-13 00:00:00.000000001 -5:30")],
                vec![Value::Null, Value::Null, Value::Null],
            ],
            batch_size: Some(1),
            preserve_original_language: false,
        })
        .unwrap();
        assert!(statements[0].contains("TO_BLOB(HEXTORAW('00ff0102'))"), "{}", statements[0]);
        assert!(statements[0].contains("TO_TIMESTAMP_TZ('2026-10-13 12:34:56.123456789 +08:00'"), "{}", statements[0]);
        assert!(statements[1].contains("EMPTY_CLOB()"), "{}", statements[1]);
        assert!(statements[1].contains("EMPTY_BLOB()"), "{}", statements[1]);
        assert!(statements[1].contains("TO_TIMESTAMP_TZ('2026-10-13 00:00:00.000000001 -05:30'"), "{}", statements[1]);
        assert!(statements[2].contains("VALUES (NULL, NULL, NULL)"));
    }

    #[test]
    fn oceanbase_large_lob_export_uses_existing_chunked_statements() {
        let text = format!("{}尾部", "中文'".repeat(2000));
        let hex = "00ff0102".repeat(1024);
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "oceanbase-oracle", "tableName": "LOB_VALUES",
            "columns": ["C", "B", "TXT"], "columnTypes": ["CLOB", "BLOB", "VARCHAR2"],
            "rows": [[text, format!("0x{hex}"), "TO_BLOB(HEXTORAW('fake'))"],
                     ["", format!("0x{hex}"), "0x00ff"], [null, null, null]]
        }))
        .unwrap();
        let sql = build_export_sql_insert(options).unwrap();
        let statements = crate::sql::split_sql_statements_for_database(&sql, DatabaseType::OceanbaseOracle);
        assert_eq!(statements.len(), 3);
        for statement in &statements[..2] {
            assert!(statement.starts_with("DECLARE"));
            assert!(statement.contains("EXECUTE IMMEDIATE dbx_sql USING dbx_lob_0"));
            assert_eq!(statement.matches("FREETEMPORARY(dbx_lob_0)").count(), 2);
            let chunks = statement
                .lines()
                .filter_map(|line| {
                    line.strip_prefix("DBMS_LOB.WRITEAPPEND(dbx_lob_0, ")?
                        .split_once("HEXTORAW('")
                        .map(|(_, hex)| hex.trim_end_matches("'));").to_string())
                })
                .collect::<String>();
            assert_eq!(chunks, hex);
        }
        assert!(statements[0].contains("尾部"));
        assert!(statements[0].contains("TO_BLOB(HEXTORAW(''''fake''''))"));
        assert!(statements[1].contains("EMPTY_CLOB()"));
        assert!(statements[2].contains("VALUES (NULL, NULL, NULL)"));
    }

    #[test]
    fn oceanbase_lob_export_validates_only_source_exported_columns() {
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "oceanbase-oracle", "tableName": "LOB_VALUES",
            "columns": ["B", "TXT"], "columnTypes": ["BLOB", "VARCHAR2"],
            "rows": [["0xnot-hex", "0xnot-hex"]]
        }))
        .unwrap();
        assert!(build_export_sql_insert(options.clone()).unwrap_err().contains("hexadecimal byte pairs"));
        let mut excluded = options.clone();
        excluded.exclude_columns = vec!["B".into()];
        assert!(build_export_sql_insert(excluded).unwrap().contains("(\"TXT\") VALUES ('0xnot-hex')"));
        let mut standard = options;
        standard.insert_dialect = SqlInsertDialect::Standard;
        assert!(build_export_sql_insert(standard).unwrap().contains("'0xnot-hex', '0xnot-hex'"));
    }

    #[test]
    fn non_oracle_timestamp_exports_keep_existing_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["created_at".to_string(), "recorded_at".to_string()],
            column_types: vec![Some("timestamp".to_string()), Some("timestamp with time zone".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("2022-08-25T09:58:43.123456Z"), json!("2022-08-26T10:59:44+08:00")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![concat!(
                "INSERT INTO \"public\".\"events\" (\"created_at\", \"recorded_at\") VALUES ",
                "('2022-08-25 09:58:43.123456', '2022-08-26 10:59:44+08:00');"
            )]
        );
    }

    #[test]
    fn mysql_bit_columns_export_without_quoted_string_values() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("flags".to_string()),
            qualified_table_name: None,
            columns: vec!["enabled".to_string(), "mask".to_string(), "label".to_string()],
            column_types: vec![Some("bit(1)".to_string()), Some("BIT(4)".to_string()), Some("varchar(20)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("1"), json!("1010"), json!("1010")], vec![json!(false), json!(3), json!("off")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `flags` (`enabled`, `mask`, `label`) VALUES\n(b'1', b'1010', '1010'),\n(b'0', 3, 'off');"
            ]
        );
    }

    #[test]
    fn dameng_geometry_export_only_replays_typed_wkb_constructors() {
        let shape = "sysgeo.ST_GEOMETRY(4326,0x0101000000000000000000f03f0000000000000040,1)";
        let render = |db, ty, text: &str| super::format_export_sql_literal_typed(&json!(text), Some(db), ty, false);
        for ty in ["sysgeo.ST_GEOMETRY", "ST_GEOMETRY", r#""sysgeo"."ST_GEOMETRY""#] {
            assert_eq!(render(DatabaseType::Dameng, Some(ty), shape), shape);
        }
        assert_eq!(render(DatabaseType::Dameng, Some("VARCHAR"), shape), format!("'{shape}'"));
        assert_eq!(render(DatabaseType::Dameng, None, shape), format!("'{shape}'"));
        assert_eq!(render(DatabaseType::Oracle, Some("ST_GEOMETRY"), shape), format!("'{shape}'"));
        for invalid in [
            "sysgeo.ST_GEOMETRY(4326,0x,1)",
            "sysgeo.ST_GEOMETRY(4326,0x001,1)",
            "sysgeo.ST_GEOMETRY(4326,0x00 + 1,1)",
            "sysgeo.ST_GEOMETRY(4326,0x00,1); SELECT (1)",
            "sysgeo.ST_GEOMETRY(1+1,0x00,1)",
        ] {
            assert_eq!(render(DatabaseType::Dameng, Some("ST_GEOMETRY"), invalid), format!("'{invalid}'"));
        }
    }

    #[test]
    fn dameng_bit_columns_export_as_numeric_literals() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Dameng),
            identifier_quote: None,
            schema: Some("DBX_TEST".to_string()),
            table_name: Some("FLAGS".to_string()),
            qualified_table_name: None,
            columns: vec!["ENABLED".to_string(), "DELETED".to_string(), "OPTIONAL".to_string()],
            column_types: vec![Some("BIT".to_string()), Some("bit".to_string()), Some("BIT".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(true), json!(false), Value::Null]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO \"DBX_TEST\".\"FLAGS\" (\"ENABLED\", \"DELETED\", \"OPTIONAL\") VALUES (1, 0, NULL);"]
        );
    }

    #[test]
    fn dameng_strings_export_nul_as_chr_expression() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Dameng),
            identifier_quote: None,
            schema: Some("DBX_TEST".to_string()),
            table_name: Some("NUL_VALUES".to_string()),
            qualified_table_name: None,
            columns: vec![
                "PLAIN".to_string(),
                "TRAILING".to_string(),
                "LEADING".to_string(),
                "MIDDLE".to_string(),
                "CONSECUTIVE".to_string(),
                "ONLY_NUL".to_string(),
            ],
            column_types: vec![Some("VARCHAR".to_string()); 6],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!("plain"),
                json!("eHall\0"),
                json!("\0leading"),
                json!("left\0right"),
                json!("left\0\0right"),
                json!("\0"),
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![concat!(
                "INSERT INTO \"DBX_TEST\".\"NUL_VALUES\" ",
                "(\"PLAIN\", \"TRAILING\", \"LEADING\", \"MIDDLE\", \"CONSECUTIVE\", \"ONLY_NUL\") ",
                "VALUES ('plain', 'eHall' || CHR(0), CHR(0) || 'leading', 'left' || CHR(0) || 'right', ",
                "'left' || CHR(0) || CHR(0) || 'right', CHR(0));"
            )]
        );
        assert!(!statements[0].contains('\0'));
    }

    #[test]
    fn mysql_backup_numeric_types_match_whole_tokens_and_keep_text_values_quoted() {
        for name in ["int", "SMALLINT(6)", "unsigned BIGINT", "DeCiMaL(20, 4)", "DOUBLE PRECISION", "自定义.NUMERIC"]
        {
            assert!(super::is_export_numeric_type(name), "{name}");
        }
        for name in ["", "point", "interval", "varchar(80)", "INT4", "fixedstring", "longtext"] {
            assert!(!super::is_export_numeric_type(name), "{name}");
        }
        let render = |ty, text: &str| {
            super::format_export_sql_literal_typed(&json!(text), Some(DatabaseType::Mysql), Some(ty), false)
        };
        assert_eq!(render("decimal(14,4)", "12345.6700"), "12345.6700");
        assert_eq!(render("varchar(80)", "00001234"), "'00001234'");
        assert_eq!(render("TEXT", "中😀文\\n\n\r\t\0\x1a'"), "'中😀文\\\\n\\n\\r\\t\\0\\Z'''");
    }

    #[test]
    fn mysql_export_uses_typed_literals_for_numeric_and_blob_columns() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("t_test_01".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "f_blob".to_string(), "note".to_string()],
            column_types: vec![Some("int".to_string()), Some("blob".to_string()), Some("varchar(64)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!("1"), json!("0x68656c6c6f"), json!("0x68656c6c6f")],
                vec![json!("2"), json!("0X"), json!("1")],
            ],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `t_test_01` (`id`, `f_blob`, `note`) VALUES\n(1, X'68656c6c6f', '0x68656c6c6f'),\n(2, X'', '1');"
            ]
        );
    }

    #[test]
    fn temporal_columns_export_without_rfc3339_separator_or_utc_suffix() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "created_at".to_string(), "created_on".to_string(), "raw_text".to_string()],
            column_types: vec![
                Some("int".to_string()),
                Some("timestamp".to_string()),
                Some("date".to_string()),
                Some("varchar(64)".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!(1),
                json!("2026-06-12T10:11:12.123456789Z"),
                json!("2026-06-12T10:11:12Z"),
                json!("2026-06-12T10:11:12Z"),
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO `events` (`id`, `created_at`, `created_on`, `raw_text`) VALUES (1, '2026-06-12 10:11:12.123456', '2026-06-12', '2026-06-12T10:11:12Z');"
            ]
        );
    }

    #[test]
    fn postgres_timestamptz_export_keeps_timezone_without_rfc3339_t_separator() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["recorded_at".to_string(), "local_at".to_string()],
            column_types: vec![
                Some("timestamp with time zone".to_string()),
                Some("timestamp without time zone".to_string()),
            ],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("2026-06-12T10:11:12Z"), json!("2026-06-12T18:11:12+08:00")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"public\".\"events\" (\"recorded_at\", \"local_at\") VALUES ('2026-06-12 10:11:12+00:00', '2026-06-12 18:11:12');"
            ]
        );
    }

    #[test]
    fn sqlserver_insert_scripts_omit_non_insertable_timestamp_and_computed_columns() {
        // `timestamp`/`rowversion` counters and computed columns can never take
        // an explicit INSERT value ("Cannot insert an explicit value into a
        // timestamp column" / "Cannot insert a value into the computed column"),
        // so generated INSERT scripts (grid copy, SQL export) must omit them
        // (issue #10764).
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("sync_state".to_string()),
            qualified_table_name: None,
            columns: vec![
                "id".to_string(),
                "note".to_string(),
                "row_version".to_string(),
                "stamp_alias".to_string(),
                "total".to_string(),
                "total_amount".to_string(),
            ],
            column_types: vec![
                Some("int".to_string()),
                Some("nvarchar(50)".to_string()),
                Some("timestamp".to_string()),
                Some("rowversion".to_string()),
                Some("int".to_string()),
                Some("decimal(18,2)".to_string()),
            ],
            column_extras: vec![
                None,
                None,
                None,
                None,
                Some("computed".to_string()),
                Some("computed AS ([QTY]*[PRICE]) PERSISTED".to_string()),
            ],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![
                json!(7),
                json!("ok"),
                json!("0x00000000000007D1"),
                json!("0x00000000000007D2"),
                json!(42),
                json!(84.5),
            ]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO [dbo].[sync_state] ([id], [note]) VALUES (7, N'ok');"]);
    }

    #[test]
    fn mysql_insert_scripts_keep_timestamp_columns() {
        // MySQL `timestamp` is an ordinary datetime column and must stay insertable.
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Mysql),
            identifier_quote: None,
            schema: None,
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "created_at".to_string()],
            column_types: vec![Some("int".to_string()), Some("timestamp".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("2026-09-30 10:00:00")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements.len(), 1);
        assert!(statements[0].contains("`created_at`"), "statements: {statements:?}");
    }

    #[test]
    fn sqlserver_rowversion_timestamp_columns_are_omitted_from_insert_export() {
        // `timestamp`/`rowversion` is a server-generated counter on SQL Server,
        // not a datetime: a replayed INSERT with an explicit value is rejected
        // ("Cannot insert an explicit value into a timestamp column"), so the
        // column is omitted while `datetime2` keeps its literal (issue #10764).
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["row_version".to_string(), "created_at".to_string()],
            column_types: vec![Some("timestamp".to_string()), Some("datetime2(3)".to_string())],
            column_extras: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!("2026-06-12T10:11:12Z"), json!("2026-06-12T10:11:12.1234567Z")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO [dbo].[events] ([created_at]) VALUES ('2026-06-12 10:11:12.123');"]);
    }

    #[test]
    fn postgres_tsvector_columns_are_preserved_when_not_generated() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("articles".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "title".to_string(), "search_vector".to_string()],
            column_types: vec![Some("integer".to_string()), Some("text".to_string()), Some("tsvector".to_string())],
            column_extras: vec![None, None, None],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!(1), json!("Hello"), json!("'hello':1A")],
                vec![json!(2), json!("Escaped"), json!("'back\\\\slash':3B 'o''clock':1,2A")],
                vec![json!(3), json!("Empty"), json!("")],
                vec![json!(4), json!("Missing"), Value::Null],
            ],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"public\".\"articles\" (\"id\", \"title\", \"search_vector\") VALUES\n\
                 (1, 'Hello', '''hello'':1A'),\n\
                 (2, 'Escaped', E'''back\\\\\\\\slash'':3B ''o''''clock'':1,2A'),\n\
                 (3, 'Empty', ''),\n\
                 (4, 'Missing', NULL);"
            ]
        );

        let mut exported = Vec::new();
        write_database_export_rows(
            &mut exported,
            &[vec![json!(1), json!("Hello"), json!("'hello':1A")]],
            &["id".to_string(), "title".to_string(), "search_vector".to_string()],
            &[Some("integer".to_string()), Some("text".to_string()), Some("tsvector".to_string())],
            &[],
            "articles",
            "public",
            &DatabaseType::Postgres,
            SqlInsertDialect::Source,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(exported).unwrap(),
            "INSERT INTO \"public\".\"articles\" (\"id\", \"title\", \"search_vector\") VALUES (1, 'Hello', '''hello'':1A');\n"
        );
    }

    #[test]
    fn postgres_generated_columns_are_omitted_from_sql_insert_export_while_identity_stays() {
        let columns =
            vec!["id".to_string(), "title".to_string(), "search_vector".to_string(), "title_upper".to_string()];
        let column_types = vec![
            Some("integer".to_string()),
            Some("text".to_string()),
            Some("tsvector".to_string()),
            Some("text".to_string()),
        ];
        let column_extras = vec![
            Some("generated always as identity".to_string()),
            None,
            Some("generated always as (to_tsvector('simple', title)) stored".to_string()),
            Some("generated always as (upper(title)) virtual".to_string()),
        ];
        let rows = vec![vec![json!(1), json!("Hello"), json!("'hello':1"), json!("HELLO")]];

        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Postgres),
            identifier_quote: None,
            schema: Some("public".to_string()),
            table_name: Some("articles".to_string()),
            qualified_table_name: None,
            columns: columns.clone(),
            column_types: column_types.clone(),
            column_extras: column_extras.clone(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: rows.clone(),
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "INSERT INTO \"public\".\"articles\" (\"id\", \"title\") OVERRIDING SYSTEM VALUE VALUES (1, 'Hello');"
            ]
        );

        let mut exported = Vec::new();
        write_database_export_rows(
            &mut exported,
            &rows,
            &columns,
            &column_types,
            &column_extras,
            "articles",
            "public",
            &DatabaseType::Postgres,
            SqlInsertDialect::Source,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(exported).unwrap(),
            "INSERT INTO \"public\".\"articles\" (\"id\", \"title\") OVERRIDING SYSTEM VALUE VALUES (1, 'Hello');\n"
        );
    }

    #[test]
    fn postgres_generated_only_table_preserves_every_row_in_sql_dump() {
        let mut exported = Vec::new();
        write_database_export_rows(
            &mut exported,
            &[vec![json!(1)], vec![json!(1)]],
            &["computed".to_string()],
            &[Some("integer".to_string())],
            &[Some("generated always as (1) stored".to_string())],
            "generated_only",
            "public",
            &DatabaseType::Postgres,
            SqlInsertDialect::Source,
        )
        .unwrap();

        assert_eq!(
            String::from_utf8(exported).unwrap(),
            "INSERT INTO \"public\".\"generated_only\" DEFAULT VALUES;\n".repeat(2)
        );
    }

    #[test]
    fn sql_insert_export_omits_excluded_columns_and_keeps_values_aligned() {
        let statements = build_export_insert_statements_excluding(
            BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Postgres),
                identifier_quote: None,
                schema: Some("public".to_string()),
                table_name: Some("users".to_string()),
                qualified_table_name: None,
                columns: vec!["id".to_string(), "name".to_string(), "email".to_string()],
                column_types: vec![Some("integer".to_string()), Some("text".to_string()), Some("text".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1), json!("Ada"), json!("ada@example.com")]],
                batch_size: Some(10),
                preserve_original_language: false,
            },
            &["id".to_string()],
        )
        .unwrap();

        assert_eq!(
            statements,
            vec!["INSERT INTO \"public\".\"users\" (\"name\", \"email\") VALUES ('Ada', 'ada@example.com');"]
        );
    }

    #[test]
    fn sql_insert_export_excludes_only_the_exact_case_sensitive_column() {
        let statements = build_export_insert_statements_excluding(
            BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Postgres),
                identifier_quote: None,
                schema: Some("public".to_string()),
                table_name: Some("users".to_string()),
                qualified_table_name: None,
                columns: vec!["ID".to_string(), "id".to_string(), "name".to_string()],
                column_types: vec![Some("integer".to_string()), Some("integer".to_string()), Some("text".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1), json!(2), json!("Ada")]],
                batch_size: Some(10),
                preserve_original_language: false,
            },
            &["id".to_string()],
        )
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO \"public\".\"users\" (\"ID\", \"name\") VALUES (1, 'Ada');"]);
    }

    #[test]
    fn sql_insert_export_allows_explicitly_excluded_opaque_column() {
        let statements = build_export_insert_statements_excluding(
            BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Doris),
                identifier_quote: None,
                schema: None,
                table_name: Some("states".to_string()),
                qualified_table_name: None,
                columns: vec!["id".to_string(), "v2".to_string()],
                column_types: vec![Some("integer".to_string()), Some("agg_state<sum(int)>".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1), json!("0x00ff")]],
                batch_size: Some(10),
                preserve_original_language: false,
            },
            &["v2".to_string()],
        )
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO `states` (`id`) VALUES (1);"]);
    }

    #[test]
    fn sql_insert_export_reports_error_when_excluding_leaves_no_columns() {
        let result = build_export_insert_statements_excluding(
            BuildExportInsertStatementsOptions {
                database_type: Some(DatabaseType::Postgres),
                identifier_quote: None,
                schema: Some("public".to_string()),
                table_name: Some("user_roles".to_string()),
                qualified_table_name: None,
                columns: vec!["user_id".to_string()],
                column_types: vec![Some("integer".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1)]],
                batch_size: Some(10),
                preserve_original_language: false,
            },
            &["user_id".to_string()],
        );

        assert_eq!(
            result.expect_err("excluding every column must fail instead of writing an empty export"),
            "No insertable columns remain after excluding columns from the export."
        );
    }

    #[test]
    fn sqlite_grid_rows_write_blob_columns_as_blobs() {
        for insert_dialect in ["source", "standard"] {
            let options = serde_json::from_value(json!({
                "databaseType": "sqlite",
                "tableName": "t",
                "columns": ["b", "raw", "note"],
                "columnTypes": ["BLOB", null, "TEXT"],
                "rows": [["0x00ff", [0, 255], "0x00ff"], ["0x", null, "it's"]],
                "insertDialect": insert_dialect,
            }))
            .unwrap();
            let sql = build_export_sql_insert(options).unwrap();
            assert!(sql.contains("(X'00ff', X'00ff', '0x00ff')"), "{sql}");
            assert!(sql.contains("(X'', NULL, 'it''s')"), "{sql}");
        }
    }

    #[test]
    fn sqlite_tagged_text_keeps_unicode_decoding_without_becoming_a_blob() {
        let options = serde_json::from_value(json!({
            "databaseType": "sqlite",
            "tableName": "t",
            "columns": ["note"],
            "columnTypes": ["BLOB"],
            "rows": [[{ "$dbxSqliteText": r"0x\u0041b" }]],
            "preserveOriginalLanguage": true,
        }))
        .unwrap();
        let sql = build_export_sql_insert(options).unwrap();
        assert!(sql.contains("('0xAb')"), "{sql}");
    }

    #[test]
    fn build_export_sql_insert_honors_exclude_columns_from_payload() {
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "postgres",
            "schema": "public",
            "tableName": "users",
            "columns": ["id", "name"],
            "columnTypes": ["integer", "text"],
            "rows": [[1, "Ada"]],
            "excludeColumns": ["id"],
            "batchSize": 10
        }))
        .expect("deserialize export insert payload");

        assert_eq!(options.insert_dialect, SqlInsertDialect::Source);

        let sql = build_export_sql_insert(options).expect("build export sql insert");

        assert_eq!(sql, "INSERT INTO \"public\".\"users\" (\"name\") VALUES ('Ada');");
    }

    #[test]
    fn standard_sql_insert_uses_ansi_identifiers_and_portable_scalar_literals() {
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "sqlserver",
            "identifierQuote": "[",
            "insertDialect": "standard",
            "schema": "sales\"ops",
            "tableName": "order]items",
            "columns": ["id", "select", "full\"name", "payload"],
            "columnTypes": ["int", "bit", "nvarchar(100)", "json"],
            "columnExtras": ["identity(1,1)", null, null, null],
            "rows": [
                [1, true, "C:\\tmp\\O'Hara", ["x", 2]],
                [2, false, "plain", null]
            ],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(
            sql,
            r#"INSERT INTO "sales""ops"."order]items" ("id", "select", "full""name", "payload") VALUES
(1, TRUE, 'C:\tmp\O''Hara', '["x",2]'),
(2, FALSE, 'plain', NULL);"#
        );
        assert!(!sql.contains("IDENTITY_INSERT"));
        assert!(!sql.contains("N'"));
    }

    #[test]
    fn postgres_database_export_preserves_bytea_in_standard_insert_batches() {
        let mut output = Vec::new();
        write_database_export_rows(
            &mut output,
            &[
                vec![json!("0x00ff"), json!("0x00ff")],
                vec![json!(r"\x00ff"), json!(r"\x00ff")],
                vec![json!("0x"), Value::Null],
                vec![Value::Null, json!("0x")],
            ],
            &["payload".into(), "note".into()],
            &[Some("bytea".into()), Some("text".into())],
            &[],
            "binary_probe",
            "public",
            &DatabaseType::Postgres,
            SqlInsertDialect::Standard,
        )
        .unwrap();
        let sql = String::from_utf8(output).unwrap();
        assert!(sql.contains(r"(decode('00ff','hex'), '0x00ff')"), "{sql}");
        assert!(sql.contains(r"(decode('00ff','hex'), '\x00ff')"), "{sql}");
        assert!(sql.contains(r"(decode('','hex'), NULL)"), "{sql}");
        assert!(sql.contains("(NULL, '0x')"), "{sql}");
    }

    #[test]
    fn standard_sql_insert_writes_postgres_arrays_as_array_literals() {
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "postgres",
            "insertDialect": "standard",
            "schema": "public",
            "tableName": "users_role",
            "columns": ["id", "permissions", "tricky", "empty", "meta"],
            "columnTypes": ["integer", "text[]", "text[]", "integer[]", "jsonb"],
            "rows": [
                [1, ["add_issue", "view_issues"], ["say \"hi\"", "a,b", null, "C:\\tmp", "it's"], [], "{\"k\": [1]}"]
            ],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(
            sql,
            r#"INSERT INTO "public"."users_role" ("id", "permissions", "tricky", "empty", "meta") VALUES (1, '{"add_issue","view_issues"}', '{"say \"hi\"","a,b",NULL,"C:\\tmp","it''s"}', '{}', '{"k": [1]}');"#
        );
    }

    #[test]
    fn standard_sql_insert_gaussdb_mysql_mode_uses_connection_backtick_quotes() {
        // GaussDB in M/B/MYSQL compatibility mode reports a backtick identifier
        // quote through the connection; the Standard SQL exports must use it
        // instead of double quotes (which are string literals there).
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "gaussdb",
            "identifierQuote": "`",
            "insertDialect": "standard",
            "schema": "app",
            "tableName": "order items",
            "columns": ["id", "select", "full`name"],
            "rows": [
                [1, "x", "y"],
                [2, "z", "w"]
            ],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(
            sql,
            "INSERT INTO app.`order items` (id, `select`, `full``name`) VALUES\n(1, 'x', 'y'),\n(2, 'z', 'w');"
        );

        // Without a connection quote the ANSI double quote is kept.
        let plain: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "gaussdb",
            "insertDialect": "standard",
            "schema": "app",
            "tableName": "order items",
            "columns": ["id", "select"],
            "rows": [[1, "x"]],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let plain_sql = build_export_sql_insert(plain).expect("build Standard SQL INSERT");
        assert_eq!(plain_sql, "INSERT INTO \"app\".\"order items\" (\"id\", \"select\") VALUES (1, 'x');");
    }

    #[test]
    fn standard_sql_insert_mysql_writes_bit_literals_and_escapes_backslashes() {
        // #16578: MySQL replays Standard SQL INSERT output (it already gets
        // backtick identifiers), so BIT values need `b'...'` and backslashes
        // must be escaped. The driver reads BIT(1) as "0"/"1" and wider BIT
        // columns as a bit string.
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "mysql",
            "insertDialect": "standard",
            "tableName": "flags",
            "columns": ["id", "b1", "b8", "s"],
            "columnTypes": ["int", "bit(1)", "bit(8)", "varchar(200)"],
            "rows": [
                [1, "1", "00000101", "C:\\path\\to\\file"],
                [2, "0", "11111111", "it's a \\n literal"],
                [3, null, "10000000", "line1\nline2 \\ end"]
            ],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(
            sql,
            r"INSERT INTO `flags` (`id`, `b1`, `b8`, `s`) VALUES
(1, b'1', b'00000101', 'C:\\path\\to\\file'),
(2, b'0', b'11111111', 'it''s a \\n literal'),
(3, NULL, b'10000000', 'line1\nline2 \\ end');"
        );
    }

    #[test]
    fn standard_sql_insert_mysql_writes_binary_hex_literals() {
        // #17329: MySQL binary columns arrive as 0x hex strings. Quoting them
        // stores the text bytes (or overflows BINARY(n)), while text columns
        // that merely start with 0x must stay quoted.
        let hash_digits = "ab".repeat(32);
        let hash_literal = format!("X'{hash_digits}'");
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "mysql",
            "insertDialect": "standard",
            "tableName": "binary_values",
            "columns": ["id", "raw_bytes", "hash_bytes", "empty_blob", "nullable_blob", "plain_text"],
            "columnTypes": ["int", "longblob", "binary(32)", "varbinary(16)", "blob", "varchar(16)"],
            "rows": [
                [1, "0x00ff", format!("0x{hash_digits}"), "0x", null, "0x00ff"],
                [2, null, "0x", "0xdeadbeef", "0x01", "plain"]
            ],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(
            sql,
            format!(
                "INSERT INTO `binary_values` (`id`, `raw_bytes`, `hash_bytes`, `empty_blob`, `nullable_blob`, `plain_text`) VALUES\n(1, X'00ff', {hash_literal}, X'', NULL, '0x00ff'),\n(2, NULL, X'', X'deadbeef', X'01', 'plain');"
            )
        );
    }

    #[test]
    fn mysql_family_binary_columns_export_with_x_binary_literals_in_both_dialects() {
        // StarRocks and Doris only parse X'...' binary literals (0x... lexes as
        // an identifier), and legacy db_type=mysql profile connections resolve
        // to Mysql in export options, so every MySQL-family target uses the
        // same X'...' spelling in both INSERT dialects.
        for database_type in ["mysql", "doris", "starrocks", "goldendb"] {
            for dialect in ["source", "standard"] {
                let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
                    "databaseType": database_type,
                    "insertDialect": dialect,
                    "tableName": "t",
                    "columns": ["payload", "label"],
                    "columnTypes": ["varbinary(16)", "varchar(16)"],
                    "rows": [["0x00ff", "0x00ff"]],
                    "batchSize": 10
                }))
                .expect("deserialize SQL INSERT payload");

                let sql = build_export_sql_insert(options).expect("build SQL INSERT");

                assert!(sql.ends_with("VALUES (X'00ff', '0x00ff');"), "{database_type}/{dialect}: {sql}");
            }
        }
    }

    #[test]
    fn mysql_family_database_export_keeps_binary_literals_in_both_dialects() {
        let hash_digits = "ab".repeat(32);
        let hash_literal = format!("X'{hash_digits}'");
        for database_type in [DatabaseType::Mysql, DatabaseType::Doris, DatabaseType::StarRocks, DatabaseType::Goldendb]
        {
            for insert_dialect in [SqlInsertDialect::Source, SqlInsertDialect::Standard] {
                let sql = build_database_sql_export(BuildDatabaseSqlExportOptions {
                    database_name: "dbx17329".to_string(),
                    exported_at: Some("2026-12-17T00:00:00.000Z".to_string()),
                    tables: vec![ExportedTableSql {
                        display_name: "demo_binary".to_string(),
                        database_type: Some(database_type),
                        identifier_quote: None,
                        schema: None,
                        table_name: Some("demo_binary".to_string()),
                        qualified_table_name: None,
                        ddl: None,
                        columns: vec![
                            "id".to_string(),
                            "raw_bytes".to_string(),
                            "hash_bytes".to_string(),
                            "plain_text".to_string(),
                        ],
                        column_types: vec![
                            Some("int".to_string()),
                            Some("varbinary(16)".to_string()),
                            Some("binary(32)".to_string()),
                            Some("varchar(16)".to_string()),
                        ],
                        column_extras: Vec::new(),
                        spatial_columns: Vec::new(),
                        spatial_values: Vec::new(),
                        rows: vec![
                            vec![json!(1), json!("0x00fe"), json!(format!("0x{hash_digits}")), json!("0x00ff")],
                            vec![json!(2), json!("0x"), Value::Null, json!("plain")],
                        ],
                        truncated: false,
                    }],
                    row_limit_per_table: None,
                    insert_batch_size: None,
                    insert_dialect,
                    connection_id: None,
                    database: None,
                    schema: None,
                    omit_auto_increment: false,
                    omit_database_qualifier: false,
                    preserve_original_language: false,
                })
                .expect("build database export");

                assert!(
                    sql.contains(&format!("(1, X'00fe', {hash_literal}, '0x00ff')")),
                    "{database_type:?}/{insert_dialect:?}: {sql}"
                );
                assert!(sql.contains("(2, X'', NULL, 'plain')"), "{database_type:?}/{insert_dialect:?}: {sql}");
            }
        }
    }

    #[test]
    fn standard_sql_insert_mysql_binary_column_without_hex_keeps_quoted_fallback() {
        // Matches the Source dialect: malformed binary-column values keep the
        // existing quoted fallback instead of emitting invalid binary syntax.
        assert_eq!(format_standard_sql_literal(&json!("0xzz"), Some(DatabaseType::Mysql), Some("blob")), "'0xzz'");
    }

    #[test]
    fn postgres_standard_bytea_only_converts_complete_hex_with_known_type() {
        let pg = Some(DatabaseType::Postgres);
        let bytea = Some("pg_catalog.bytea");
        assert_eq!(format_standard_sql_literal(&json!("0X00Ff"), pg, bytea), "decode('00Ff','hex')");
        assert_eq!(format_standard_sql_literal(&json!("0xabc"), pg, bytea), "'0xabc'");
        assert_eq!(format_standard_sql_literal(&json!("0xg1"), pg, bytea), "'0xg1'");
        assert_eq!(format_standard_sql_literal(&json!("0x00ff"), pg, None), "'0x00ff'");
        assert_eq!(format_standard_sql_literal(&json!("0x00ff"), pg, Some("text")), "'0x00ff'");
    }

    #[test]
    fn standard_sql_insert_binary_guards_text_unknown_types_and_other_targets() {
        assert_eq!(
            format_standard_sql_literal(&json!("0x00ff"), Some(DatabaseType::Postgres), Some("bytea")),
            "decode('00ff','hex')"
        );
        assert_eq!(format_standard_sql_literal(&json!("0x00ff"), Some(DatabaseType::Mysql), None), "'0x00ff'");
        assert_eq!(
            format_standard_sql_literal(&json!("0X00FF"), Some(DatabaseType::Mysql), Some("varbinary(16)")),
            "X'00FF'"
        );
        assert_eq!(
            format_standard_sql_literal(&json!("0xabc"), Some(DatabaseType::StarRocks), Some("varbinary(16)")),
            "X'0abc'"
        );
        assert_eq!(
            format_standard_sql_literal(&json!("0x12'34"), Some(DatabaseType::Mysql), Some("blob")),
            "'0x12''34'"
        );
    }

    #[test]
    fn standard_sql_insert_mysql_compatible_targets_escape_backslashes() {
        for database_type in ["doris", "starrocks", "goldendb"] {
            let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
                "databaseType": database_type,
                "insertDialect": "standard",
                "tableName": "t",
                "columns": ["s"],
                "columnTypes": ["varchar(32)"],
                "rows": [["C:\\tmp"]],
                "batchSize": 10
            }))
            .expect("deserialize Standard SQL INSERT payload");

            let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

            assert!(sql.ends_with(r"VALUES ('C:\\tmp');"), "{database_type}: {sql}");
        }
    }

    #[test]
    fn standard_sql_insert_keeps_requested_batch_mode_for_oracle_sources() {
        let options: BuildExportSqlInsertOptions = serde_json::from_value(json!({
            "databaseType": "oracle",
            "insertDialect": "standard",
            "schema": "APP",
            "tableName": "USERS",
            "columns": ["ID"],
            "rows": [[1], [2]],
            "batchSize": 10
        }))
        .expect("deserialize Standard SQL INSERT payload");

        let sql = build_export_sql_insert(options).expect("build Standard SQL INSERT");

        assert_eq!(sql, "INSERT INTO \"APP\".\"USERS\" (\"ID\") VALUES\n(1),\n(2);");
    }

    #[test]
    fn mysql_generated_columns_are_omitted_from_sql_inserts_but_kept_in_ddl() {
        let ddl = "CREATE TABLE `orders` (`id` bigint AUTO_INCREMENT, `quantity` int, `unit_price` decimal(10,2), `virtual_total` decimal(10,2) GENERATED ALWAYS AS ((`quantity` * `unit_price`)) VIRTUAL, `stored_total` decimal(10,2) GENERATED ALWAYS AS ((`quantity` * `unit_price`)) STORED);";
        let sql = build_database_sql_export(BuildDatabaseSqlExportOptions {
            database_name: "shop".to_string(),
            exported_at: Some("2026-07-30T00:00:00.000Z".to_string()),
            tables: vec![ExportedTableSql {
                display_name: "orders".to_string(),
                database_type: Some(DatabaseType::Mysql),
                identifier_quote: None,
                schema: None,
                table_name: Some("orders".to_string()),
                qualified_table_name: None,
                ddl: Some(ddl.to_string()),
                columns: vec![
                    "id".to_string(),
                    "quantity".to_string(),
                    "unit_price".to_string(),
                    "virtual_total".to_string(),
                    "stored_total".to_string(),
                    "created_at".to_string(),
                ],
                column_types: vec![
                    Some("bigint".to_string()),
                    Some("int".to_string()),
                    Some("decimal(10,2)".to_string()),
                    Some("decimal(10,2)".to_string()),
                    Some("decimal(10,2)".to_string()),
                    Some("timestamp".to_string()),
                ],
                column_extras: vec![
                    Some("auto_increment".to_string()),
                    None,
                    None,
                    Some("VIRTUAL GENERATED".to_string()),
                    Some("stored generated".to_string()),
                    Some("DEFAULT_GENERATED".to_string()),
                ],
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(7), json!(2), json!(3.5), json!(7.0), json!(7.0), json!("2026-07-30 08:00:00")]],
                truncated: false,
            }],
            row_limit_per_table: Some(DATABASE_EXPORT_ROW_LIMIT),
            insert_batch_size: Some(DATABASE_EXPORT_INSERT_BATCH_SIZE),
            insert_dialect: SqlInsertDialect::Source,
            connection_id: None,
            database: None,
            schema: None,
            omit_auto_increment: false,
            omit_database_qualifier: false,
            preserve_original_language: false,
        })
        .unwrap();

        assert!(sql.contains(ddl));
        assert!(sql.contains(
            "INSERT INTO `orders` (`id`, `quantity`, `unit_price`, `created_at`) VALUES (7, 2, 3.5, '2026-07-30 08:00:00');"
        ));
        assert!(!sql.contains("INSERT INTO `orders` (`id`, `quantity`, `unit_price`, `virtual_total`"));
    }

    #[test]
    fn mysql_database_export_file_rows_omit_generated_columns() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("orders.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        write_database_export_rows(
            &mut file,
            &[vec![json!(7), json!(2), json!(7.0), json!("2026-07-30 08:00:00")]],
            &["id".to_string(), "quantity".to_string(), "virtual_total".to_string(), "created_at".to_string()],
            &[
                Some("bigint".to_string()),
                Some("int".to_string()),
                Some("decimal(10,2)".to_string()),
                Some("timestamp".to_string()),
            ],
            &[
                Some("auto_increment".to_string()),
                None,
                Some("VIRTUAL GENERATED".to_string()),
                Some("DEFAULT_GENERATED".to_string()),
            ],
            "orders",
            "shop",
            &DatabaseType::Mysql,
            SqlInsertDialect::Source,
        )
        .unwrap();
        drop(file);

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            "INSERT INTO `orders` (`id`, `quantity`, `created_at`) VALUES (7, 2, '2026-07-30 08:00:00');\n"
        );
    }

    #[test]
    fn database_row_writer_forwards_the_standard_insert_dialect() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("events.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        write_database_export_rows(
            &mut file,
            &[vec![json!(true), json!(r"C:\exports\O'Hara")]],
            &["enabled".to_string(), "path".to_string()],
            &[Some("bit".to_string()), Some("nvarchar(255)".to_string())],
            &[None, None],
            "event]log",
            "dbo",
            &DatabaseType::SqlServer,
            SqlInsertDialect::Standard,
        )
        .unwrap();
        drop(file);

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            "INSERT INTO \"dbo\".\"event]log\" (\"enabled\", \"path\") VALUES (TRUE, 'C:\\exports\\O''Hara');\n"
        );
    }

    #[test]
    fn tree_dump_advances_offset_even_when_time_is_a_key() {
        let columns = vec!["Time".to_owned(), "temp".to_owned()];
        let use_keyset = super::database_export_uses_keyset(true, None, true);
        assert!(!use_keyset);
        let pages: Vec<_> = [0, 2]
            .into_iter()
            .map(|offset| super::iotdb_export::page_sql("root.db.d", &columns, None, false, 2, offset).unwrap())
            .collect();
        assert_eq!(
            pages,
            ["SELECT temp FROM root.db.d LIMIT 2 OFFSET 0", "SELECT temp FROM root.db.d LIMIT 2 OFFSET 2",]
        );
        assert!(super::database_export_uses_keyset(false, None, true));
        assert!(!super::database_export_uses_keyset(false, Some("Time"), true));
    }

    #[test]
    fn tree_dump_writes_absolute_device_and_precise_time() {
        let mut file = Vec::new();
        let mut rows = vec![vec![json!("1747308643123456789"), json!(false), json!(23)]];
        let mut names = vec!["temp".to_owned(), "`ok.1`".to_owned()];
        let mut types = vec![Some("INT32".to_owned()), Some("BOOLEAN".to_owned())];
        let mut extras = vec![None, None];
        super::iotdb_export::add_implicit_time(&mut names, &mut types, &mut extras);
        super::iotdb_export::align_sql_rows(
            "root.db.d",
            &names,
            &["Time".into(), "root.db.d.`ok.1`".into(), "root.db.d.temp".into()],
            &mut rows,
        )
        .unwrap();
        write_database_export_rows_with_mode(
            &mut file,
            &rows,
            &names,
            &types,
            &extras,
            "d",
            "root.db",
            &DatabaseType::Iotdb,
            None,
            SqlInsertDialect::Source,
            SqlInsertMode::default(),
            false,
            None,
            false,
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(file).unwrap(),
            "INSERT INTO root.db.d (Time, temp, `ok.1`) VALUES (1747308643123456789, 23, FALSE);\n"
        );
    }

    #[test]
    fn qualifier_omission_strips_only_the_database_even_for_dotted_tables() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("orders.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        // A table whose own name contains a dot renders as `app`.`order.items`;
        // the strip removes the leading database, never the table (#13601).
        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1)]],
            &["id".to_string()],
            &[Some("int".to_string())],
            &[None],
            "order.items",
            "app",
            &DatabaseType::Mysql,
            None,
            SqlInsertDialect::Standard,
            SqlInsertMode::default(),
            false,
            None,
            true,
        )
        .unwrap();
        drop(file);

        assert_eq!(std::fs::read_to_string(path).unwrap(), "INSERT INTO `order.items` (`id`) VALUES (1);\n");
    }

    #[test]
    fn source_dialect_keeps_dotted_mysql_table_when_omitting_qualifier() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("orders.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        // Source dialect reuses the qualified target verbatim; with the
        // qualifier omitted the dotted table name must survive intact
        // instead of being split at its own dot (#13601).
        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1)]],
            &["id".to_string()],
            &[Some("int".to_string())],
            &[None],
            "order.items",
            "app",
            &DatabaseType::Mysql,
            None,
            SqlInsertDialect::Source,
            SqlInsertMode::default(),
            false,
            None,
            true,
        )
        .unwrap();
        drop(file);

        let sql = std::fs::read_to_string(path).unwrap();
        assert!(sql.contains("INSERT INTO `order.items`"), "unexpected export: {sql}");
    }

    #[test]
    fn qualifier_omission_is_ignored_for_non_mysql_engines() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("users.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        // A persisted `true` must not strip a PostgreSQL schema when the
        // exported engine is not the MySQL family (#13601 review point 1).
        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1)]],
            &["id".to_string()],
            &[Some("int".to_string())],
            &[None],
            "users",
            "app",
            &DatabaseType::Postgres,
            None,
            SqlInsertDialect::Standard,
            SqlInsertMode::default(),
            false,
            None,
            true,
        )
        .unwrap();
        drop(file);

        assert_eq!(std::fs::read_to_string(path).unwrap(), "INSERT INTO \"app\".\"users\" (\"id\") VALUES (1);\n");
    }

    #[test]
    fn mysql_export_can_omit_the_database_qualifier_from_insert_targets() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("users.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        // The USE preamble owns the database context, so the flag drops the
        // `db`. prefix in both Standard and Source dialects (#13509).
        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1), json!("Ada")]],
            &["id".to_string(), "name".to_string()],
            &[Some("int".to_string()), Some("varchar(32)".to_string())],
            &[None, None],
            "users",
            "app",
            &DatabaseType::Mysql,
            None,
            SqlInsertDialect::Standard,
            SqlInsertMode::default(),
            false,
            None,
            true,
        )
        .unwrap();
        drop(file);

        assert_eq!(std::fs::read_to_string(path).unwrap(), "INSERT INTO `users` (`id`, `name`) VALUES (1, 'Ada');\n");
    }

    #[test]
    fn database_row_writer_standard_dialect_uses_mysql_backticks() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("users.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        write_database_export_rows(
            &mut file,
            &[vec![json!(1), json!("Ada")]],
            &["id".to_string(), "name".to_string()],
            &[Some("int".to_string()), Some("varchar(32)".to_string())],
            &[None, None],
            "users",
            "app",
            &DatabaseType::Mysql,
            SqlInsertDialect::Standard,
        )
        .unwrap();
        drop(file);

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            "INSERT INTO `app`.`users` (`id`, `name`) VALUES (1, 'Ada');\n"
        );
    }

    #[test]
    fn database_row_writer_supports_one_insert_statement_per_row() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("users.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1), json!("Ada")], vec![json!(2), json!("Linus")]],
            &["id".to_string(), "name".to_string()],
            &[Some("int".to_string()), Some("varchar(32)".to_string())],
            &[None, None],
            "users",
            "app",
            &DatabaseType::Mysql,
            None,
            SqlInsertDialect::Source,
            SqlInsertMode::Single,
            false,
            None,
            false,
        )
        .unwrap();
        drop(file);

        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            "INSERT INTO `users` (`id`, `name`) VALUES (1, 'Ada');\nINSERT INTO `users` (`id`, `name`) VALUES (2, 'Linus');\n"
        );
    }

    #[test]
    fn database_row_writer_omits_sqlserver_timestamp_columns_from_export_files() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sync_state.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        write_database_export_rows(
            &mut file,
            &[vec![json!(7), json!("0x00000000000007D1")]],
            &["id".to_string(), "row_version".to_string()],
            &[Some("int".to_string()), Some("timestamp".to_string())],
            &[None, None],
            "sync_state",
            "dbo",
            &DatabaseType::SqlServer,
            SqlInsertDialect::Standard,
        )
        .unwrap();
        drop(file);

        assert_eq!(std::fs::read_to_string(path).unwrap(), "INSERT INTO \"dbo\".\"sync_state\" (\"id\") VALUES (7);\n");
    }

    #[test]
    fn split_zip_export_writer_splits_across_insert_batches_into_valid_sql() {
        let directory = tempfile::tempdir().unwrap();
        let zip_path = directory.path().join("orders.zip");
        let mut writer = crate::export_split_zip::SplitZipExportWriter::create(
            &zip_path,
            crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
            "orders",
            "sql",
        )
        .unwrap();

        // Each call is one full INSERT batch statement, exactly like the real
        // write_database_export_rows call sites -- the writer must only cut
        // between these calls, never inside one.
        let long_value = "x".repeat(200_000);
        for row_index in 0..20 {
            write_database_export_rows(
                &mut writer,
                &[vec![json!(row_index), json!(long_value.clone())]],
                &["id".to_string(), "payload".to_string()],
                &[Some("bigint".to_string()), Some("text".to_string())],
                &[None, None],
                "orders",
                "shop",
                &DatabaseType::Postgres,
                SqlInsertDialect::Source,
            )
            .unwrap();
        }
        writer.finish("orders.sql").unwrap();

        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut sql_parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if !entry.name().ends_with(".sql") {
                continue;
            }
            let mut contents = String::new();
            entry.read_to_string(&mut contents).unwrap();
            sql_parts.push((entry.name().to_string(), contents));
        }
        sql_parts.sort_by(|a, b| a.0.cmp(&b.0));

        assert!(
            sql_parts.len() > 1,
            "expected the large export to be split into multiple parts, got {}",
            sql_parts.len()
        );
        for (name, contents) in &sql_parts {
            assert!(!contents.is_empty(), "{name} must not be empty");
            // Every non-blank line must be a syntactically complete INSERT
            // statement -- proof that no cut landed inside one.
            for line in contents.lines().filter(|line| !line.trim().is_empty()) {
                assert!(
                    line.trim_start().starts_with("INSERT INTO") && line.trim_end().ends_with(';'),
                    "{name} has a malformed line from a mid-statement cut: {line}"
                );
            }
        }
        // Reassembling every part in order must reproduce all 20 rows.
        let combined: String = sql_parts.iter().map(|(_, contents)| contents.as_str()).collect();
        assert_eq!(combined.matches("INSERT INTO").count(), 20);
    }

    #[test]
    fn split_zip_export_writer_keeps_an_oversized_create_table_ddl_whole_before_the_next_unit() {
        // Exercises the "SQL unit, not just INSERT" contract: a CREATE TABLE
        // DDL statement, an INSERT, and a SQL Server-style multi-statement
        // routine body must each land in exactly one part, never split at an
        // arbitrary byte offset inside one, even when writeln! formats the
        // unit from several interpolated arguments (real call sites do this,
        // e.g. `writeln!(file, "{source}\n")` for exported routine bodies).
        let directory = tempfile::tempdir().unwrap();
        let zip_path = directory.path().join("schema.zip");
        let mut writer = crate::export_split_zip::SplitZipExportWriter::create(
            &zip_path,
            crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
            "schema",
            "sql",
        )
        .unwrap();

        let table_name = "dbo.orders";
        // part_max_bytes for MIN_SPLIT_PART_MAX_MB is 1 MiB. Make the CREATE
        // TABLE unit alone exceed that -- it stays whole as the oversized-unit
        // exception, but the *next* unit must then rotate into a new part.
        let columns = (0..100_000).map(|index| format!("col_{index} INT")).collect::<Vec<_>>().join(", ");
        let create_table_ddl = format!("CREATE TABLE {table_name} ({columns});");
        // A SQL Server routine body: multiple statements inside one BEGIN/END
        // block plus a batch-separator comment, matching what
        // build_export_object_source_sql emits for a procedure/trigger --
        // the writer must never cut between the inner statements.
        let procedure_source = "CREATE PROCEDURE dbo.recalc_totals AS\nBEGIN\n  UPDATE dbo.orders SET total = total + 1;\n  INSERT INTO dbo.audit_log (message) VALUES ('recalculated');\nEND".to_string();
        let go_batch_separator = "GO";
        let insert = "INSERT INTO dbo.orders (id) VALUES (1);".to_string();

        writeln!(writer, "{create_table_ddl}").unwrap();
        writeln!(writer, "{procedure_source}").unwrap();
        writeln!(writer, "{go_batch_separator}").unwrap();
        writeln!(writer, "{insert}").unwrap();
        writer.finish("schema.sql").unwrap();

        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut sql_parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if !entry.name().ends_with(".sql") {
                continue;
            }
            let mut contents = String::new();
            entry.read_to_string(&mut contents).unwrap();
            sql_parts.push((entry.name().to_string(), contents));
        }
        sql_parts.sort_by(|a, b| a.0.cmp(&b.0));

        assert!(sql_parts.len() >= 2, "the oversized CREATE TABLE alone must rotate before later units");

        let combined: String = sql_parts.iter().map(|(_, contents)| contents.as_str()).collect();
        assert_eq!(
            combined,
            format!("{create_table_ddl}\n{procedure_source}\n{go_batch_separator}\n{insert}\n"),
            "reassembling every part must reproduce the original stream byte for byte"
        );

        // Every unit must be found intact inside exactly one part -- proof
        // that none of them was fragmented across a rotation boundary.
        for unit in [create_table_ddl.as_str(), procedure_source.as_str(), go_batch_separator, insert.as_str()] {
            let containing_parts = sql_parts.iter().filter(|(_, contents)| contents.contains(unit)).count();
            assert_eq!(containing_parts, 1, "unit must appear whole in exactly one part: {unit:?}");
        }
    }

    #[test]
    fn postgres_spool_readers_keep_table_groups_without_leaking_the_boundary_marker() {
        let first = "CREATE TABLE sales.orders (id int);\nINSERT INTO sales.orders VALUES (1);\n";
        let second = "CREATE TABLE archive.orders (id int);\nINSERT INTO archive.orders VALUES (2);\n";
        let spool = format!("{first}{}\n\n{second}", super::DATABASE_EXPORT_TABLE_BOUNDARY_MARKER);
        let expected = format!("{first}\n{second}");

        let mut output = Vec::new();
        combine_schema_sql_export(&mut std::io::Cursor::new(&spool), &mut output).unwrap();
        assert_eq!(String::from_utf8(output).unwrap(), expected);

        let mut output = Vec::new();
        super::copy_postgres_export_phase(&mut std::io::Cursor::new(&spool), &mut output, "table-boundary-unit")
            .unwrap();
        assert_eq!(String::from_utf8(output).unwrap(), expected);
    }

    #[test]
    fn all_schemas_combine_keeps_split_part_boundaries_statement_safe() {
        // Mirror of the per-schema temporary files that
        // `export_postgres_schemas_sql_core` combines: whole SQL
        // statements, one per line, each newline-terminated.
        let directory = tempfile::tempdir().unwrap();
        let schema_path = directory.path().join("schema-0.sql");
        let long_value = "x".repeat(200_000);
        let mut schema_sql = String::new();
        for row_index in 0..20 {
            schema_sql.push_str(&format!("INSERT INTO orders VALUES ({row_index}, '{long_value}');\n"));
        }
        std::fs::write(&schema_path, &schema_sql).unwrap();

        let zip_path = directory.path().join("combined.zip");
        let mut writer = crate::export_split_zip::SplitZipExportWriter::create(
            &zip_path,
            crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
            "combined",
            "sql",
        )
        .unwrap();
        let mut source = std::io::BufReader::new(std::fs::File::open(&schema_path).unwrap());
        combine_schema_sql_export(&mut source, &mut writer).unwrap();
        writer.finish("combined.sql").unwrap();

        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut sql_parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if !entry.name().ends_with(".sql") {
                continue;
            }
            let mut contents = String::new();
            entry.read_to_string(&mut contents).unwrap();
            sql_parts.push((entry.name().to_string(), contents));
        }
        sql_parts.sort_by(|a, b| a.0.cmp(&b.0));

        assert!(
            sql_parts.len() > 1,
            "expected the combined export to be split into multiple parts, got {}",
            sql_parts.len()
        );
        for (name, contents) in &sql_parts {
            assert!(!contents.is_empty(), "{name} must not be empty");
            // Every non-blank line must be a complete statement -- proof that
            // the copy never cut inside one.
            for line in contents.lines().filter(|line| !line.trim().is_empty()) {
                assert!(
                    line.trim_start().starts_with("INSERT INTO") && line.trim_end().ends_with(';'),
                    "{name} has a malformed line from a mid-statement cut: {line:?}"
                );
            }
        }
        // Reassembling the parts in order must reproduce the temporary file
        // byte for byte: the line-by-line copy adds, drops, and alters
        // nothing, including the trailing newline.
        let combined: String = sql_parts.iter().map(|(_, contents)| contents.as_str()).collect();
        assert_eq!(combined, schema_sql);
        assert_eq!(combined.matches("INSERT INTO").count(), 20);
    }

    fn postgres_phase_writer_fixture() -> (Vec<String>, Vec<String>) {
        let mut prefix = vec!["CREATE TABLE z.items (id integer, body text);".to_string()];
        let payload = "x".repeat(120_000);
        for id in 0..12 {
            prefix.push(format!("INSERT INTO z.items VALUES ({id}, '{payload};still one literal');"));
        }
        let views = vec![
            "CREATE VIEW z.base AS SELECT id, body FROM z.items;".to_string(),
            "CREATE VIEW a.report AS SELECT id, body FROM z.base WHERE body <> ';';".to_string(),
            "COMMENT ON VIEW a.report IS E' 中文; O''Reilly \\n \\\\path ';".to_string(),
            "COMMENT ON COLUMN a.report.body IS E' \\t\\n ';".to_string(),
        ];
        let tail = vec![
            "CREATE FUNCTION a.answer() RETURNS integer AS $body$\nBEGIN\n  PERFORM 1;\n  RETURN 42;\nEND\n$body$ LANGUAGE plpgsql;".to_string(),
            "CREATE INDEX item_id ON z.items (id);".to_string(),
        ];
        let phases = [&prefix, &views, &tail].iter().map(|units| format!("{}\n", units.join("\n"))).collect();
        let units = prefix.into_iter().chain(views).chain(tail).collect();
        (phases, units)
    }

    #[test]
    fn postgres_phase_copy_split_zip_preserves_prefix_view_tail_units() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("phases.zip");
        let split = crate::export_split_zip::SplitZipExportWriter::create(
            &path,
            crate::export_split_zip::MIN_SPLIT_PART_MAX_MB,
            "phases",
            "sql",
        )
        .unwrap();
        let mut writer = DatabaseExportWriter::SplitZip(Box::new(split));
        let (phases, units) = postgres_phase_writer_fixture();
        for phase in &phases {
            let mut source = std::io::Cursor::new(phase.as_bytes());
            super::copy_postgres_export_phase(&mut source, &mut writer, "phase-split-writer-unit").unwrap();
        }
        writer.finish("phases.sql").unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        let mut parts = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            if entry.name().ends_with(".sql") {
                let mut contents = String::new();
                entry.read_to_string(&mut contents).unwrap();
                parts.push((entry.name().to_string(), contents));
            }
        }
        parts.sort_by(|left, right| left.0.cmp(&right.0));
        assert!(parts.len() > 1, "must exercise actual split-part rotation");
        let combined = parts.iter().map(|(_, contents)| contents.as_str()).collect::<String>();
        assert_eq!(combined, phases.concat(), "all phases retain their complete SQL and order");
        for unit in units {
            assert_eq!(
                parts.iter().filter(|(_, contents)| contents.contains(&unit)).count(),
                1,
                "each statement, including the dollar-quoted routine, stays whole in one part"
            );
        }
    }

    #[test]
    fn postgres_phase_copy_gzip_preserves_prefix_view_tail_units() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("phases.sql.gz");
        let mut writer = DatabaseExportWriter::Gzip(Box::new(flate2::write::GzEncoder::new(
            std::io::BufWriter::new(std::fs::File::create(&path).unwrap()),
            flate2::Compression::default(),
        )));
        let (phases, _) = postgres_phase_writer_fixture();
        for phase in &phases {
            let mut source = std::io::Cursor::new(phase.as_bytes());
            super::copy_postgres_export_phase(&mut source, &mut writer, "phase-gzip-writer-unit").unwrap();
        }
        writer.finish("phases.sql").unwrap();
        let mut decoded = String::new();
        flate2::read::GzDecoder::new(std::fs::File::open(path).unwrap()).read_to_string(&mut decoded).unwrap();
        assert_eq!(decoded, phases.concat(), "gzip round-trip preserves all SQL units and phase order");
    }

    #[tokio::test]
    async fn postgres_phase_copy_stops_after_first_unit_when_writer_cancels() {
        struct CancellingWriter {
            export_id: String,
            units: Vec<String>,
        }
        impl Write for CancellingWriter {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                panic!("SQL units must use write_fmt");
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn write_fmt(&mut self, arguments: std::fmt::Arguments<'_>) -> std::io::Result<()> {
                let unit = std::fmt::format(arguments);
                self.units.push(unit);
                super::EXPORT_CANCELLED.write().unwrap().insert(self.export_id.clone());
                Ok(())
            }
        }
        for sql in ["SELECT 1;\nSELECT 2;\n", "SELECT 1; SELECT 2;\n", "SELECT 1; SELECT 2"] {
            let export_id = uuid::Uuid::new_v4().to_string();
            let mut writer = CancellingWriter { export_id: export_id.clone(), units: Vec::new() };
            let mut source = std::io::Cursor::new(sql);
            let result = super::copy_postgres_export_phase(&mut source, &mut writer, &export_id);
            super::clear_export_cancelled(&export_id).await;
            assert_eq!(result.unwrap_err(), super::EXPORT_CANCELLED_ERROR);
            assert_eq!(writer.units, vec!["SELECT 1;\n"], "must not write the second SQL unit for input {sql:?}");
        }
    }

    #[test]
    fn postgres_phase_copy_propagates_destination_failure() {
        struct FailingWriter;
        impl Write for FailingWriter {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("injected phase destination failure"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut source = std::io::Cursor::new("CREATE VIEW a.v AS SELECT 1;\n");
        let error =
            super::copy_postgres_export_phase(&mut source, &mut FailingWriter, "phase-write-failure-unit").unwrap_err();
        assert!(error.contains("Failed to write export phase") && error.contains("injected phase destination failure"));
    }

    fn mysql_auto_increment_export(database: &str, extra: &str, rows: Value, batch_size: usize) -> String {
        let options = serde_json::from_value(json!({
            "databaseType": database, "tableName": "users", "columns": ["id", "name"],
            "columnTypes": ["int", "text"], "columnExtras": [extra, null], "rows": rows, "batchSize": batch_size
        }))
        .unwrap();
        build_export_sql_insert(options).unwrap()
    }

    #[test]
    fn mysql_export_keeps_zero_auto_increment_ids() {
        let enable = "SET @dbx_export_sql_mode = @@SESSION.sql_mode;\n\
                      SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO');";
        let restore = "SET SESSION sql_mode = @dbx_export_sql_mode;";
        for zero in [json!(0), json!("0"), json!("0000")] {
            let sql = mysql_auto_increment_export("mysql", "auto_increment", json!([[7, "a"], [zero, "b"]]), 1);
            let inserts = sql.split('\n').filter(|line| line.starts_with("INSERT")).collect::<Vec<_>>();
            assert_eq!(inserts.len(), 2, "{sql}");
            // Only the statement that holds the zero runs under the changed mode.
            assert_eq!(sql, format!("{}\n{enable}\n{}\n{restore}", inserts[0], inserts[1]));
        }
    }

    #[test]
    fn standard_sql_insert_for_mysql_zero_auto_increment_id_replays_in_sqlite() {
        let options = serde_json::from_value(json!({
            "databaseType": "mysql", "insertDialect": "standard", "tableName": "users",
            "columns": ["id", "name"], "columnTypes": ["int", "text"],
            "columnExtras": ["auto_increment", null], "rows": [[0, "anonymous"]]
        }))
        .unwrap();
        let sql = build_export_sql_insert(options).unwrap();
        let sqlite = rusqlite::Connection::open_in_memory().unwrap();
        sqlite.execute_batch("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);").unwrap();
        sqlite.execute_batch(&sql).unwrap_or_else(|error| panic!("could not replay {sql}: {error}"));
        let restored = sqlite
            .query_row("SELECT id, name FROM users", [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
            .unwrap();
        assert_eq!(restored, (0, "anonymous".to_string()));
    }

    #[test]
    fn mysql_export_leaves_sql_mode_alone_without_zero_auto_increment_ids() {
        for (database, extra, rows) in [
            ("mysql", "auto_increment", json!([[1, "0"], [-1, "b"], [10, "c"]])),
            ("mysql", "", json!([[0, "a"]])),
            ("doris", "auto_increment", json!([[0, "a"]])),
            ("postgres", "auto_increment", json!([[0, "a"]])),
        ] {
            let sql = mysql_auto_increment_export(database, extra, rows, 10);
            assert!(sql.starts_with("INSERT INTO") && !sql.contains("sql_mode"), "{database}: {sql}");
        }
    }

    #[test]
    fn postgres_identity_export_preserves_explicit_values_in_each_batch() {
        for (extra, overrides) in [
            (Some("generated always as identity (start with 1 increment by 1)"), true),
            (Some(" GENERATED\tALWAYS  AS IDENTITY "), true),
            (Some("generated by default as identity"), false),
            (Some("serial"), false),
            (None, false),
        ] {
            for dialect in ["source", "standard"] {
                for (batch_size, tuples) in [
                    (1, vec!["(1, 'Ada');", "(2, 'Grace');", "(3, 'Hopper');"]),
                    (2, vec!["(1, 'Ada'),\n(2, 'Grace');", "(3, 'Hopper');"]),
                    (10, vec!["(1, 'Ada'),\n(2, 'Grace'),\n(3, 'Hopper');"]),
                ] {
                    let options = serde_json::from_value(json!({
                        "databaseType": "postgres", "schema": "public", "tableName": "users",
                        "columns": ["id", "name"], "columnTypes": ["integer", "text"],
                        "columnExtras": [extra, null], "rows": [[1, "Ada"], [2, "Grace"], [3, "Hopper"]],
                        "batchSize": batch_size, "insertDialect": dialect
                    }))
                    .unwrap();
                    let sql = build_export_sql_insert(options).unwrap();
                    let overriding = if overrides { " OVERRIDING SYSTEM VALUE" } else { "" };
                    let head = format!("INSERT INTO \"public\".\"users\" (\"id\", \"name\"){overriding} VALUES");
                    let expected = tuples
                        .iter()
                        .map(|tuple| format!("{head}{}{tuple}", if tuple.contains('\n') { "\n" } else { " " }))
                        .collect::<Vec<_>>()
                        .join("\n");
                    assert_eq!(sql, expected, "extra={extra:?}, dialect={dialect}, batch={batch_size}");
                }
            }
        }
    }

    #[test]
    fn kingbase_identity_export_preserves_explicit_values_like_postgres() {
        // #17542: KingbaseES accepts OVERRIDING SYSTEM VALUE for GENERATED
        // ALWAYS identity columns, so an exported Kingbase INSERT carries it.
        let options = serde_json::from_value(json!({
            "databaseType": "kingbase", "schema": "public", "tableName": "users",
            "columns": ["id", "double_id", "name"], "columnTypes": ["bigint", "bigint", "text"],
            "columnExtras": ["generated always as identity", "GENERATED ALWAYS AS (id * 2) STORED", null],
            "rows": [[42, 84, "Ada"]]
        }))
        .unwrap();
        assert_eq!(
            build_export_sql_insert(options).unwrap(),
            "INSERT INTO \"public\".\"users\" (\"id\", \"name\") OVERRIDING SYSTEM VALUE VALUES (42, 'Ada');"
        );
    }

    #[test]
    fn postgres_identity_export_does_not_override_excluded_identity_columns() {
        let options = serde_json::from_value(json!({
            "databaseType": "postgres", "schema": "public", "tableName": "users",
            "columns": ["id", "name"], "columnExtras": ["generated always as identity", null],
            "rows": [[42, "Ada"]], "excludeColumns": ["ID"]
        }))
        .unwrap();
        assert_eq!(
            build_export_sql_insert(options).unwrap(),
            "INSERT INTO \"public\".\"users\" (\"name\") VALUES ('Ada');"
        );
    }

    #[test]
    fn dameng_identity_export_inserts_enable_identity_insert() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Dameng),
            identifier_quote: None,
            schema: Some("SYSDBA".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec!["ID".to_string(), "NAME".to_string()],
            column_types: vec![Some("INT".to_string()), Some("VARCHAR(20)".to_string())],
            column_extras: vec![Some("identity".to_string()), None],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "SET IDENTITY_INSERT \"SYSDBA\".\"USERS\" ON;\nINSERT INTO \"SYSDBA\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');\nSET IDENTITY_INSERT \"SYSDBA\".\"USERS\" OFF;"
            ]
        );
    }

    #[test]
    fn dameng_auto_increment_export_inserts_omit_identity_insert() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Dameng),
            identifier_quote: None,
            schema: Some("SYSDBA".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec!["ID".to_string(), "NAME".to_string()],
            column_types: vec![Some("INT".to_string()), Some("VARCHAR(20)".to_string())],
            column_extras: vec![Some("auto_increment".to_string()), None],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(statements, vec!["INSERT INTO \"SYSDBA\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');"]);
    }

    #[test]
    fn dameng_database_row_writer_omits_identity_insert_when_table_ddl_has_auto_increment() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("users.sql");
        let mut file = std::fs::File::create(&path).unwrap();

        let ddl = "CREATE TABLE \"SYSDBA\".\"USERS\" (\"ID\" INT AUTO_INCREMENT PRIMARY KEY, \"NAME\" VARCHAR(20));";
        write_database_export_rows_with_mode(
            &mut file,
            &[vec![json!(1), json!("Ada")]],
            &["ID".to_string(), "NAME".to_string()],
            &[Some("INT".to_string()), Some("VARCHAR(20)".to_string())],
            // Catalog reports "identity" because DM c.INFO2 & 0x01 = 1 for auto_increment
            &[Some("identity".to_string()), None],
            "USERS",
            "SYSDBA",
            &DatabaseType::Dameng,
            None,
            SqlInsertDialect::Source,
            SqlInsertMode::Single,
            false,
            Some(ddl),
            false,
        )
        .unwrap();
        drop(file);

        let content = std::fs::read_to_string(path).unwrap();
        assert!(!content.contains("IDENTITY_INSERT"));
        assert_eq!(content, "INSERT INTO \"SYSDBA\".\"USERS\" (\"ID\", \"NAME\") VALUES (1, 'Ada');\n");
    }

    #[test]
    fn dameng_is_auto_increment_ddl_detection() {
        assert!(is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"ID\" INT AUTO_INCREMENT, \"NAME\" VARCHAR(20))"));
        assert!(is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"ID\" INT autoincrement PRIMARY KEY)"));
        assert!(is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"ID\" INT AUTO_INCREMENT=100)"));
        assert!(!is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"ID\" INT IDENTITY(1, 1), \"NAME\" VARCHAR(20))"));
        assert!(!is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"AUTO_INCREMENT\" INT)"));
        assert!(!is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"VAL\" VARCHAR(50) DEFAULT 'AUTO_INCREMENT')"));
        assert!(!is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\"ID\" INT /* AUTO_INCREMENT */)"));
        assert!(!is_dameng_auto_increment_ddl("CREATE TABLE \"T\" (\n-- AUTO_INCREMENT\n\"ID\" INT)"));
    }

    #[test]
    fn sqlserver_identity_export_inserts_enable_identity_insert() {
        // The SQL Server column metadata reports `identity(seed,increment)`;
        // explicit values for such columns are rejected with error 544 unless
        // the INSERT is wrapped in SET IDENTITY_INSERT.
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SqlServer),
            identifier_quote: None,
            schema: Some("dbo".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "name".to_string()],
            column_types: vec![Some("int".to_string()), Some("nvarchar(50)".to_string())],
            column_extras: vec![Some("identity(1,1)".to_string()), None],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("Ada")]],
            batch_size: Some(10),
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            statements,
            vec![
                "SET IDENTITY_INSERT [dbo].[events] ON;\nINSERT INTO [dbo].[events] ([id], [name]) VALUES (1, N'Ada');\nSET IDENTITY_INSERT [dbo].[events] OFF;"
            ]
        );
    }

    #[test]
    fn builds_database_sql_export_with_ddl_before_data() {
        let sql = build_database_sql_export(BuildDatabaseSqlExportOptions {
            database_name: "app".to_string(),
            exported_at: Some("2026-05-02T00:00:00.000Z".to_string()),
            tables: vec![ExportedTableSql {
                display_name: "users".to_string(),
                database_type: Some(DatabaseType::Mysql),
                identifier_quote: None,
                schema: None,
                table_name: Some("users".to_string()),
                qualified_table_name: None,
                ddl: Some("CREATE TABLE `users` (`id` int);".to_string()),
                columns: vec!["id".to_string()],
                column_types: Vec::new(),
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1)]],
                truncated: true,
            }],
            row_limit_per_table: Some(DATABASE_EXPORT_ROW_LIMIT),
            insert_batch_size: Some(DATABASE_EXPORT_INSERT_BATCH_SIZE),
            insert_dialect: SqlInsertDialect::Source,
            connection_id: None,
            database: None,
            schema: None,
            omit_auto_increment: false,
            omit_database_qualifier: false,
            preserve_original_language: false,
        })
        .unwrap();

        assert_eq!(
            sql,
            [
                "-- DBX database export".to_string(),
                "-- Database: app".to_string(),
                "-- Exported at: 2026-05-02T00:00:00.000Z".to_string(),
                format!("-- Row limit per table: {DATABASE_EXPORT_ROW_LIMIT}"),
                String::new(),
                "-- Structure for users".to_string(),
                "CREATE TABLE `users` (`id` int);".to_string(),
                "-- Data for users".to_string(),
                format!("-- Exported rows: 1 (truncated at {DATABASE_EXPORT_ROW_LIMIT})"),
                "INSERT INTO `users` (`id`) VALUES (1);".to_string(),
                String::new(),
            ]
            .join("\n")
        );
    }

    #[test]
    fn opengauss_export_escapes_single_quotes_in_comment_ddl() {
        let ddl = concat!(
            "CREATE TABLE \"public\".\"dbx_issue_comment\" (\"flag\" varchar(8));\n",
            "COMMENT ON COLUMN \"public\".\"dbx_issue_comment\".\"flag\" IS '逻辑删除标志：'0'-未删除，'1'-已删除';"
        );

        assert_eq!(
            format_export_table_ddl(ddl, Some(DatabaseType::OpenGauss), DdlNormalizeOptions::default()),
            concat!(
                "CREATE TABLE \"public\".\"dbx_issue_comment\" (\"flag\" varchar(8));\n",
                "COMMENT ON COLUMN \"public\".\"dbx_issue_comment\".\"flag\" IS '逻辑删除标志：''0''-未删除，''1''-已删除';"
            )
        );
    }

    #[test]
    fn opengauss_export_leaves_other_literals_and_valid_comments_unchanged() {
        let ddl = concat!(
            "CREATE TABLE \"public\".\"notes\" (\"body\" text DEFAULT 'O''Hara');\n",
            "COMMENT ON COLUMN \"public\".\"notes\".\"body\" IS 'owner''s note';"
        );

        assert_eq!(format_export_table_ddl(ddl, Some(DatabaseType::OpenGauss), DdlNormalizeOptions::default()), ddl);
    }

    #[test]
    fn table_ddl_export_has_one_statement_terminator() {
        let ddl = "CREATE TABLE `users` (`id` int);;\n";

        assert_eq!(
            format_export_table_ddl(ddl, Some(DatabaseType::Mysql), DdlNormalizeOptions::default()),
            "CREATE TABLE `users` (`id` int);"
        );
        assert_eq!(
            format_export_table_ddl(
                "CREATE TABLE users (id int)",
                Some(DatabaseType::Postgres),
                DdlNormalizeOptions::default(),
            ),
            "CREATE TABLE users (id int);"
        );
    }

    #[test]
    fn omitted_auto_increment_preserves_mysql_line_comment_boundaries() {
        let options = DdlNormalizeOptions { omit_auto_increment: true };

        assert_eq!(
            format_export_table_ddl(
                "CREATE TABLE `users` (`id` int) ENGINE=InnoDB -- keep this comment\nAUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4",
                Some(DatabaseType::Mysql),
                options,
            ),
            "CREATE TABLE `users` (`id` int) ENGINE=InnoDB -- keep this comment\n DEFAULT CHARSET=utf8mb4;"
        );
        assert_eq!(
            format_export_table_ddl(
                "CREATE TABLE `users` (`id` int) ENGINE=InnoDB # keep this comment\r\nAUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4",
                Some(DatabaseType::Mysql),
                options,
            ),
            "CREATE TABLE `users` (`id` int) ENGINE=InnoDB # keep this comment\r\n DEFAULT CHARSET=utf8mb4;"
        );
    }

    #[test]
    fn omitted_auto_increment_consumes_only_horizontal_separator_whitespace() {
        let options = DdlNormalizeOptions { omit_auto_increment: true };

        for separator in [" ", "\t"] {
            let ddl = format!(
                "CREATE TABLE `users` (`id` int) ENGINE=InnoDB{separator}AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4"
            );
            assert_eq!(
                format_export_table_ddl(&ddl, Some(DatabaseType::Mysql), options),
                "CREATE TABLE `users` (`id` int) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;"
            );
        }
    }

    #[test]
    fn normalizes_legacy_mysql_row_format_for_export_compatibility() {
        let ddl = "CREATE TABLE `wide_table` (\n  `payload` varchar(4096) DEFAULT NULL\n) ENGINE=InnoDB DEFAULT CHARSET=utf8 ROW_FORMAT=COMPACT";

        let normalized = normalize_export_table_ddl(ddl, Some(DatabaseType::Mysql), DdlNormalizeOptions::default());

        assert_eq!(
            normalized,
            "CREATE TABLE `wide_table` (\n  `payload` varchar(4096) DEFAULT NULL\n) ENGINE=InnoDB DEFAULT CHARSET=utf8 ROW_FORMAT=DYNAMIC"
        );
    }

    #[test]
    fn normalizes_lowercase_redundant_mysql_row_format_for_export_compatibility() {
        let ddl = "CREATE TABLE `wide_table` (`payload` varchar(4096)) engine=InnoDB row_format = redundant";

        let normalized = normalize_export_table_ddl(ddl, Some(DatabaseType::Mysql), DdlNormalizeOptions::default());

        assert_eq!(normalized, "CREATE TABLE `wide_table` (`payload` varchar(4096)) engine=InnoDB ROW_FORMAT=DYNAMIC");
    }

    #[test]
    fn preserves_non_legacy_or_non_mysql_row_formats() {
        let mysql_ddl = "CREATE TABLE `ok` (`payload` text) ENGINE=InnoDB ROW_FORMAT=COMPRESSED";
        let postgres_ddl = "CREATE TABLE users (payload text) ROW_FORMAT=COMPACT";

        assert_eq!(
            normalize_export_table_ddl(mysql_ddl, Some(DatabaseType::Mysql), DdlNormalizeOptions::default()),
            mysql_ddl
        );
        assert_eq!(
            normalize_export_table_ddl(postgres_ddl, Some(DatabaseType::Postgres), DdlNormalizeOptions::default()),
            postgres_ddl
        );
    }

    #[test]
    fn postgres_export_sequence_sql_tiers_skip_pg10_only_catalogs() {
        // PostgreSQL 10 added `pg_sequence`; PostgreSQL 9.x rejects the whole
        // query, which used to abort the structure export (#10079).
        assert!(POSTGRES_EXPORT_SEQUENCES_SQL.contains("pg_sequence"));
        assert!(!POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL.contains("pg_sequence"));
        assert!(!POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL.contains("pg_sequence_last_value"));

        // Both tiers must describe the same eleven columns in the same order so
        // the row decoding below stays identical.
        for sql in [POSTGRES_EXPORT_SEQUENCES_SQL, POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL] {
            for fragment in [
                "SELECT c.relname",
                "'bigint'",
                "t.relname",
                "a.attname",
                "WHERE c.relkind = 'S' AND n.nspname = $1",
                "ORDER BY c.relname",
            ] {
                assert!(sql.contains(fragment), "missing {fragment} in {sql}");
            }
        }
        // The compat tier substitutes literals for the pg_sequence columns.
        for fallback in ["'1'", "'9223372036854775807'", "false"] {
            assert!(POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL.contains(fallback));
        }
        // Cross-schema owners must not hide sequences in the exported schema.
        for sql in [POSTGRES_EXPORT_SEQUENCES_SQL, POSTGRES_EXPORT_SEQUENCES_COMPAT_SQL] {
            assert!(sql.contains("CASE WHEN tn.oid IS NOT NULL THEN t.relname END"), "missing owner guard in {sql}");
            assert!(sql.contains("CASE WHEN tn.oid IS NOT NULL THEN a.attname END"), "missing column guard in {sql}");
            assert!(sql.contains("FROM pg_catalog.pg_class c"), "missing pg_catalog qualifier in {sql}");
        }
        // Unreadable sequences must not abort last_value retrieval for the whole schema.
        assert!(POSTGRES_EXPORT_SEQUENCE_LAST_VALUES_SQL.contains("pg_catalog.has_sequence_privilege"));
        assert!(POSTGRES_EXPORT_SEQUENCE_LAST_VALUES_SQL.contains("pg_catalog.pg_sequence_last_value(c.oid)"));
    }

    fn postgres_sequence(name: &str) -> PostgresExportSequence {
        PostgresExportSequence {
            name: name.to_string(),
            data_type: "integer".to_string(),
            start_value: "1".to_string(),
            min_value: "1".to_string(),
            max_value: "2147483647".to_string(),
            increment: "1".to_string(),
            cycle: false,
            cache_value: "1".to_string(),
            last_value: Some("42".to_string()),
            owner_table: Some("permissions".to_string()),
            owner_column: Some("id".to_string()),
            created_by_table: false,
        }
    }

    #[test]
    fn postgres_data_only_sequences_follow_included_tables() {
        use std::collections::HashSet;
        let included = HashSet::from(["permissions", "excluded"]);
        let excluded = HashSet::from(["excluded"]);
        for (owner, expected) in
            [(Some("permissions"), true), (Some("excluded"), false), (Some("other"), false), (None, false)]
        {
            assert_eq!(
                super::exports_postgres_sequence("seq", owner, &included, &excluded, true, false, None),
                expected,
                "{owner:?}"
            );
        }
    }

    #[test]
    fn postgres_data_only_sequence_restore_checks_permissions_direction_and_bounds() {
        use super::generate_postgres_data_only_sequence_setval_sql as restore;
        let mut sequence = postgres_sequence("source_id_seq");
        let sql = restore(&sequence, "public", None).unwrap();
        // PostgreSQL before 9.4 requires a nonempty SELECT list.
        assert!(sql.contains("SELECT 1 FROM pg_catalog.pg_attribute"));
        assert!(sql.contains("pg_catalog.pg_get_serial_sequence("));
        assert!(!sql.contains("source_id_seq"));
        assert!(sql.contains("pg_catalog.has_column_privilege("));
        assert!(sql.contains("pg_catalog.has_sequence_privilege(target, ''UPDATE'')"));
        assert!(sql.contains("parameters.cycle_option OR NOT (parameters.increment > 0)"));
        assert!(sql.contains("GREATEST(MAX(restored_row.\"id\"), 42)"));
        assert!(sql.contains("restored_value BETWEEN parameters.minimum_value AND parameters.maximum_value"));
        assert!(
            sql.contains("restored_value > current_value OR (restored_value = current_value AND NOT current_called)")
        );

        sequence.increment = "-1".into();
        sequence.last_value = Some("-42".into());
        let descending = restore(&sequence, "public", None).unwrap();
        assert!(descending.contains("LEAST(MIN(restored_row.\"id\"), -42)"));
        assert!(descending.contains("parameters.increment < 0"));
        assert!(descending.contains("restored_value < current_value"));
        sequence.cycle = true;
        assert!(restore(&sequence, "public", None).is_none());
        sequence.cycle = false;
        sequence.owner_column = None;
        assert!(restore(&sequence, "public", None).is_none());
    }

    #[test]
    fn opengauss_b_data_only_sequence_restore_quotes_inner_do_table_and_column_with_backticks() {
        let mut sequence = postgres_sequence("Orders_OrderId_seq");
        sequence.owner_table = Some("Orders".into());
        sequence.owner_column = Some("OrderId".into());
        let sql = super::generate_postgres_data_only_sequence_setval_sql(&sequence, "public", Some("`")).unwrap();
        assert!(sql.contains("GREATEST(MAX(restored_row.`OrderId`), 42)"), "{sql}");
        assert!(sql.contains("FROM `public`.`Orders` AS restored_row;"), "{sql}");
        assert!(!sql.contains("restored_row.\"OrderId\""), "{sql}");
        assert!(!sql.contains("FROM \"public\".\"Orders\""), "{sql}");
    }

    #[test]
    fn postgres_sequence_create_ddl_is_importable_before_table_ddl() {
        let ddl = generate_postgres_sequence_create_ddl(&postgres_sequence("permissions_id_seq"), "public");

        assert_eq!(
            ddl,
            [
                "CREATE SEQUENCE IF NOT EXISTS \"public\".\"permissions_id_seq\"",
                "  AS integer",
                "  START WITH 1",
                "  INCREMENT BY 1",
                "  MINVALUE 1",
                "  MAXVALUE 2147483647",
                "  CACHE 1",
                "  NO CYCLE",
            ]
            .join("\n")
        );
    }

    #[test]
    fn postgres_sequence_owner_and_setval_sql_are_qualified() {
        let sequence = postgres_sequence("permissions_id_seq");

        assert_eq!(
            generate_postgres_sequence_post_table_ddl(&sequence, "public").as_deref(),
            Some("ALTER SEQUENCE \"public\".\"permissions_id_seq\" OWNED BY \"public\".\"permissions\".\"id\"")
        );
        assert_eq!(
            generate_postgres_sequence_setval_sql(&sequence, "public").as_deref(),
            Some(
                "SELECT setval('\"public\".\"permissions_id_seq\"', GREATEST(COALESCE(MAX(\"id\"), 42), 42), true) FROM \"public\".\"permissions\""
            )
        );
    }

    #[test]
    fn postgres_table_generated_sequence_restores_the_table_bound_sequence() {
        let mut sequence = postgres_sequence("renamed_identity_sequence");
        sequence.created_by_table = true;
        let ddl = generate_postgres_sequence_post_table_ddl(&sequence, "public").unwrap();
        assert!(ddl.starts_with("DO "));
        assert!(ddl.contains("ALTER SEQUENCE "));
        assert!(!ddl.contains("OWNED BY"));
        assert_eq!(
            generate_postgres_sequence_setval_sql(&sequence, "public").as_deref(),
            Some(
                "SELECT setval(pg_get_serial_sequence('\"public\".\"permissions\"', 'id'), GREATEST(COALESCE(MAX(\"id\"), 42), 42), true) FROM \"public\".\"permissions\""
            )
        );
    }

    #[test]
    fn export_errors_of_several_lines_stay_comments() {
        use super::record_export_error;

        let mut file = Vec::new();
        let mut errors = LenientExportErrors::default();
        record_export_error(
            &mut file,
            false,
            "exporting t: {\n\"a\": 1;\r\n\r\nDROP TABLE x;".to_string(),
            &mut errors,
        )
        .unwrap();

        assert_eq!(String::from_utf8(file).unwrap(), "-- ERROR exporting t: {\n-- \"a\": 1;\n-- DROP TABLE x;\n");
    }

    #[test]
    fn strict_exports_return_object_errors_instead_of_writing_error_comments() {
        let path = std::env::temp_dir().join(format!("dbx-strict-export-{}.sql", uuid::Uuid::new_v4()));
        let mut file = std::fs::File::create(&path).unwrap();

        let mut lenient_errors = LenientExportErrors::default();
        let result = record_export_error(
            &mut file,
            true,
            "exporting table users: permission denied".to_string(),
            &mut lenient_errors,
        );
        drop(file);

        assert_eq!(result.unwrap_err(), "exporting table users: permission denied");
        assert_eq!(lenient_errors.count, 0);
        assert!(std::fs::read_to_string(&path).unwrap().is_empty());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn lenient_export_errors_track_count_and_first_failure_for_terminal_progress() {
        let path = std::env::temp_dir().join(format!("dbx-lenient-export-{}.sql", uuid::Uuid::new_v4()));
        let mut file = std::fs::File::create(&path).unwrap();

        let mut lenient_errors = LenientExportErrors::default();
        record_export_error(
            &mut file,
            false,
            "exporting table orders: RPC call timed out".to_string(),
            &mut lenient_errors,
        )
        .unwrap();
        record_export_error(
            &mut file,
            false,
            "exporting view active_users: RPC call timed out".to_string(),
            &mut lenient_errors,
        )
        .unwrap();
        drop(file);

        // The terminal Done progress must carry enough information to warn
        // instead of reporting plain success (#8184).
        assert_eq!(lenient_errors.count, 2);
        assert_eq!(lenient_errors.first.as_deref(), Some("exporting table orders: RPC call timed out"));
        let contents = std::fs::read_to_string(&path).unwrap();
        assert!(contents.contains("-- ERROR exporting table orders: RPC call timed out"));
        assert!(contents.contains("-- ERROR exporting view active_users: RPC call timed out"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn export_progress_deserializes_events_without_lenient_error_fields() {
        // Progress events persisted by older versions lack errorCount /
        // errorSummary; they must keep deserializing with zeroed defaults.
        let legacy = serde_json::from_value::<ExportProgress>(serde_json::json!({
            "exportId": "export-1",
            "currentObject": "users",
            "objectIndex": 3,
            "totalObjects": 10,
            "rowsExported": 120,
            "totalRows": null,
            "status": "Done",
            "error": null
        }))
        .unwrap();

        assert_eq!(legacy.error_count, 0);
        assert_eq!(legacy.error_summary, None);
    }

    async fn test_app_state(scratch_dir: &std::path::Path) -> AppState {
        let storage = crate::persistence::test_storage::open(&scratch_dir.join("storage.db")).await.unwrap();
        AppState::new_with_plugin_and_agent_dir_and_app_version(
            storage,
            scratch_dir.join("plugins"),
            scratch_dir.join("agents"),
            env!("CARGO_PKG_VERSION"),
        )
    }

    // Regression tests for #6327: create_dir_all on every export run is unsafe
    // when the destination is on a removable/network drive, because a mount
    // that is temporarily gone at write time would be silently recreated on
    // the local root filesystem, and the backup would "succeed" while writing
    // to the wrong disk.

    // #14018: the remount relaxation only applies to the network filesystem
    // family whose device identity changes on every mount. Parameterized over
    // the full magic set plus out-of-family members so the polarity is locked
    // by assertions, not comments.
    #[test]
    fn linux_f_type_is_network_filesystem_covers_exactly_the_remount_family() {
        for f_type in [0x65735546i64, 0x6969, 0xFF534D42, 0xFE534D42, 0x517B] {
            assert!(linux_f_type_is_network_filesystem(f_type), "f_type {f_type:#x} must relax");
        }
        for f_type in [0xEF53i64, 0x9123683E, 0x58465342, 0x01021994, 0x794C7630, 0x0, -1] {
            assert!(!linux_f_type_is_network_filesystem(f_type), "f_type {f_type:#x} must keep the strict check");
        }
    }

    // #14018 review round 2: the network-filesystem identity is the mount
    // source string, so same-source remounts are accepted while different
    // storages mounted at the same path are refused. These four cases are the
    // ones the review asked to distinguish; they run on the identity values
    // because a real FUSE mount cannot be reproduced in the test sandbox.
    #[test]
    fn network_mount_source_identity_distinguishes_the_four_review_scenarios() {
        let nas_a = ExportDestinationIdentity::NetworkMountSource("rclone://remote:backup".to_string());
        let nas_b = ExportDestinationIdentity::NetworkMountSource("nas-b:/export".to_string());

        // 同源重挂载（same-source remount）
        assert!(nas_a.matches(&ExportDestinationIdentity::NetworkMountSource("rclone://remote:backup".to_string())));
        // 异源同类型替换（different storage mounted at the same path）
        assert!(!nas_a.matches(&nas_b));
        // 挂载消失：current is None, the strict mismatch keeps failing closed
        assert!(export_destination_identity_mismatch(Some(&nas_a), None));
        // 不同身份类型（device vs network mount）也视为不匹配
        assert!(export_destination_identity_mismatch(Some(&nas_a), Some(&ExportDestinationIdentity::Device(4242))));
    }

    #[test]
    fn network_mount_source_identity_encodes_and_decodes_round_trip() {
        let source = "rclone://remote:backup";
        let encoded = ExportDestinationIdentity::NetworkMountSource(source.to_string()).encode();
        assert_eq!(encoded[6], EXPORT_DESTINATION_IDENTITY_NETWORK_MOUNT_SOURCE_KIND);
        assert_eq!(
            ExportDestinationIdentity::decode(&encoded).unwrap(),
            Some(ExportDestinationIdentity::NetworkMountSource(source.to_string()))
        );

        // The length prefix is part of the wire format: a truncated payload
        // must be rejected instead of silently producing a shorter source.
        let mut truncated = encoded.clone();
        truncated.pop();
        assert!(ExportDestinationIdentity::decode(&truncated).is_err());
        let mut inflated = encoded.clone();
        inflated.push(b'x');
        assert!(ExportDestinationIdentity::decode(&inflated).is_err());
    }

    #[test]
    fn linux_f_type_classifies_network_filesystems() {
        for f_type in [0x65735546u64, 0x6969, 0xFF534D42, 0xFE534D42, 0x517B] {
            assert!(linux_f_type_is_network_filesystem(f_type as i64), "0x{f_type:x} should be network");
        }
        // Local filesystems keep the strict device check.
        for f_type in [0xEF53u64, 0x58465342, 0x9123683E, 0x01021994, 0x794C7630] {
            assert!(!linux_f_type_is_network_filesystem(f_type as i64), "0x{f_type:x} should be local");
        }
    }

    // Linux 执行级用例：/proc/mounts 解析（最长前缀、八进制转义、无匹配）
    #[test]
    fn linux_mount_source_for_path_prefers_the_deepest_mount_point() {
        let mounts =
            "proc /proc proc rw 0 0\n/dev/sda1 / ext4 rw 0 0\nrclone://remote:backup /mnt/backup fuse.rclone rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/mnt/backup/data"), mounts).as_deref(),
            Some("rclone://remote:backup")
        );
        assert_eq!(linux_mount_source_from_proc(std::path::Path::new("/mnt"), mounts).as_deref(), Some("/dev/sda1"));
        // The root mount covers every absolute path without a dedicated entry,
        // and `/mnt/backup2` must not match the `/mnt/backup` entry because
        // matching is component-wise.
        assert_eq!(linux_mount_source_from_proc(std::path::Path::new("/opt"), mounts).as_deref(), Some("/dev/sda1"));
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/mnt/backup2"), mounts).as_deref(),
            Some("/dev/sda1")
        );
        // Without a root entry nothing matches.
        assert_eq!(linux_mount_source_from_proc(std::path::Path::new("/opt"), "proc /proc proc rw 0 0\n"), None);
        // A first-level mount has the same slash count as `/`; component depth
        // must still prefer it (#14018 review round 4).
        let mounts = "/dev/root / ext4 rw 0 0\nnas-a:/export /backup nfs rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/backup/db"), mounts).as_deref(),
            Some("nas-a:/export")
        );
    }

    #[test]
    fn linux_mount_source_for_path_prefers_the_visible_overmount() {
        let mounts = "/dev/root / ext4 rw 0 0\nnas-a:/export /backup nfs rw 0 0\nnas-b:/export /backup nfs rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/backup/db"), mounts).as_deref(),
            Some("nas-b:/export")
        );
    }

    #[test]
    fn linux_mount_source_for_path_decodes_octal_escapes() {
        // Rust has no octal escapes: the source literal needs `\\040` so the
        // parser sees the same `\040` text the kernel writes to /proc/mounts.
        let mounts = "usbhd /mnt/backup\\040drive vfat rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/mnt/backup drive"), mounts).as_deref(),
            Some("usbhd")
        );
        let mounts = "nas:/export /mnt/back\\134slash nfs rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/mnt/back\\slash"), mounts).as_deref(),
            Some("nas:/export")
        );
        // Non-ASCII bytes are not escaped by the kernel and must survive
        // decoding unchanged.
        let mounts = "nas:/数据 /mnt/备份 nfs rw 0 0\n";
        assert_eq!(
            linux_mount_source_from_proc(std::path::Path::new("/mnt/备份/db"), mounts).as_deref(),
            Some("nas:/数据")
        );
    }

    #[test]
    fn linux_mount_source_from_mountinfo_maps_device_to_source() {
        let mountinfo = "21 1 0:20 / / rw,relatime - ext4 /dev/root rw\n\
                         36 21 0:45 / /backup rw,relatime - nfs4 nas-a:/export rw\n";
        assert_eq!(linux_mount_source_from_mountinfo(0, 20, mountinfo).as_deref(), Some("/dev/root"));
        assert_eq!(linux_mount_source_from_mountinfo(0, 45, mountinfo).as_deref(), Some("nas-a:/export"));
        // The unmounted device is no longer listed: the identity is unknown.
        assert_eq!(linux_mount_source_from_mountinfo(0, 99, mountinfo), None);
    }

    #[test]
    fn linux_mount_source_from_mountinfo_decodes_escapes_and_rejects_ambiguous_devices() {
        let mountinfo = "36 21 0:45 / /mnt/back\\040drive rw - nfs4 nas\\040share:/export rw\n";
        assert_eq!(linux_mount_source_from_mountinfo(0, 45, mountinfo).as_deref(), Some("nas share:/export"));
        // Two mounts sharing one device but reporting different sources cannot
        // prove which storage the handle belongs to: fail closed.
        let ambiguous = "36 21 0:45 / /a rw - nfs4 nas-a:/export rw\n\
                         37 21 0:45 / /b rw - nfs4 nas-b:/export rw\n";
        assert_eq!(linux_mount_source_from_mountinfo(0, 45, ambiguous), None);
        // Malformed devices are skipped rather than treated as a match.
        let malformed = "36 21 nope / /backup rw - nfs4 nas-a:/export rw\n";
        assert_eq!(linux_mount_source_from_mountinfo(0, 45, malformed), None);
    }

    #[test]
    fn linux_network_file_identity_agrees_with_the_directory_identity() {
        let mounts = "/dev/root / ext4 rw 0 0\nnas-a:/export /backup nfs rw 0 0\n";
        let mountinfo = "21 1 0:20 / / rw,relatime - ext4 /dev/root rw\n\
                         36 21 0:45 / /backup rw,relatime - nfs4 nas-a:/export rw\n";
        let directory = linux_mount_source_from_proc(std::path::Path::new("/backup/db"), mounts)
            .map(ExportDestinationIdentity::NetworkMountSource)
            .expect("directory identity");
        let file = linux_network_file_identity_from_mountinfo(0, 45, mountinfo).expect("file identity");
        assert!(directory.matches(&file));
        assert!(!ExportDestinationIdentity::NetworkMountSource("nas-b:/export".to_string()).matches(&file));

        // Same source remounted under a new device keeps matching.
        let remounted = "36 21 0:47 / /backup rw,relatime - nfs4 nas-a:/export rw\n";
        let remounted_file = linux_network_file_identity_from_mountinfo(0, 47, remounted).expect("remounted identity");
        assert!(directory.matches(&remounted_file));

        // The mount disappeared: the opened file's device has no entry, so the
        // current identity is unknown and the shared predicate fails closed.
        let unmounted = linux_network_file_identity_from_mountinfo(0, 46, mountinfo);
        assert!(unmounted.is_none());
        assert!(export_destination_identity_mismatch(Some(&directory), unmounted.as_ref()));
    }

    #[test]
    fn export_destination_identity_agrees_for_path_and_open_file() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-identity-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let file_path = scratch.join("backup.sql");
        std::fs::write(&file_path, b"x").unwrap();
        let file = std::fs::File::open(&file_path).unwrap();

        let directory_identity = super::export_destination_identity_for_path(&scratch);
        let file_identity = super::export_destination_identity_for_file(&file);

        assert!(directory_identity.is_some());
        assert_eq!(directory_identity, file_identity);

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[test]
    fn a_view_can_be_restored_into_a_database_of_another_name() {
        for (definition, expected) in [
            (
                "CREATE VIEW `src`.`v` AS select `src`.`t`.`n` AS `n`,'`src`.`x`' AS `s` from (`src`.`t` join `other`.`u`)",
                "CREATE VIEW `v` AS select `t`.`n` AS `n`,'`src`.`x`' AS `s` from (`t` join `other`.`u`)",
            ),
            ("CREATE VIEW `src`.`v` AS select `src`.`src`.`n` AS `n` from `src`.`src`", "CREATE VIEW `v` AS select `src`.`n` AS `n` from `src`"),
            ("select `src`.`f`(`a`.`n`) AS `n` from `src`.`t` `a`", "select `f`(`a`.`n`) AS `n` from `t` `a`"),
            ("select `s`.`n` from (select `src`.`t`.`n` from `src`.`t`) `s`", "select `s`.`n` from (select `t`.`n` from `t`) `s`"),
            // `src` is a name of something else here, and its column must stay that.
            ("select `src`.`n` from (select `src`.`t`.`n` from `src`.`t`) `src`", "select `src`.`n` from (select `t`.`n` from `src`.`t`) `src`"),
            ("with `src` as (select 1 AS `n`) select `src`.`n` from `src`", "with `src` as (select 1 AS `n`) select `src`.`n` from `src`"),
            ("select `src`.`n` AS `n`,`src`.`u`.`n` from `src`.`t` `src`", "select `src`.`n` AS `n`,`u`.`n` from `src`.`t` `src`"),
        ] {
            assert_eq!(crate::database_export::mysql_view_without_database(definition, "src"), expected);
            // The same with `ANSI_QUOTES` in the SQL mode.
            assert_eq!(
                crate::database_export::mysql_view_without_database(&definition.replace('`', "\""), "src"),
                expected.replace('`', "\"")
            );
        }
    }

    // #14007 review: `omit_database_qualifier` only strips the `db.` qualifier
    // from the generated INSERT statements — it must not touch anything else
    // (in particular a `USE` preamble written by the export preamble stays
    // authoritative), and it applies to MySQL-family tables only.
    #[tokio::test]
    async fn omit_database_qualifier_strips_only_insert_qualifiers() {
        let sql = build_database_sql_export(BuildDatabaseSqlExportOptions {
            database_name: "shop".to_string(),
            exported_at: None,
            tables: vec![ExportedTableSql {
                display_name: "orders".to_string(),
                database_type: Some(DatabaseType::Mysql),
                identifier_quote: Some("`".to_string()),
                schema: None,
                table_name: Some("orders".to_string()),
                qualified_table_name: Some("`shop`.`orders`".to_string()),
                ddl: Some("CREATE TABLE `orders` (`id` INT);".to_string()),
                columns: vec!["id".to_string()],
                column_types: vec![Some("int".to_string())],
                column_extras: Vec::new(),
                spatial_columns: Vec::new(),
                spatial_values: Vec::new(),
                rows: vec![vec![json!(1)]],
                truncated: false,
            }],
            row_limit_per_table: None,
            insert_batch_size: None,
            insert_dialect: SqlInsertDialect::Source,
            connection_id: None,
            database: Some("shop".to_string()),
            schema: None,
            omit_auto_increment: false,
            omit_database_qualifier: true,
            preserve_original_language: false,
        })
        .unwrap();

        assert!(sql.contains("INSERT INTO `orders`"), "INSERT loses the db. qualifier: {sql}");
        assert!(!sql.contains("`shop`.`orders`"), "no qualified INSERT target may remain: {sql}");
        assert!(sql.contains("CREATE TABLE `orders`"), "DDL keeps its original form: {sql}");
    }

    #[tokio::test]
    async fn ensure_export_destination_dir_creates_a_never_before_seen_local_directory() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-new-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        let destination = scratch.join("backups").join("mydb");
        assert!(!destination.exists());

        ensure_export_destination_dir(&state, &destination)
            .await
            .expect("first-time local directory should be created");
        assert!(destination.is_dir());

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[tokio::test]
    async fn ensure_export_destination_dir_refuses_to_recreate_a_destination_that_disappeared() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-vanished-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        // Simulates a previously configured, already-used backup destination
        // (e.g. on an external or network drive) by successfully exporting to
        // it once first.
        let destination = scratch.join("mounted-drive").join("mydb");
        ensure_export_destination_dir(&state, &destination).await.expect("initial export should create the directory");
        assert!(destination.is_dir());

        // Simulates the mount disappearing (unplugged drive, unmounted share,
        // etc.) before the next run.
        std::fs::remove_dir_all(scratch.join("mounted-drive")).unwrap();
        assert!(!destination.exists());

        let result = ensure_export_destination_dir(&state, &destination).await;

        assert!(result.is_err(), "a destination that existed before should not be silently recreated");
        assert!(!destination.exists(), "the backup directory must not be resurrected on the wrong filesystem");

        let _ = std::fs::remove_dir_all(&scratch);
    }

    // Regression test for #13610: deleting the last backup of a run removes the
    // emptied per-run directory (`remove_empty_directories`), while its recorded
    // destination identity survives in state. The next run into the same dated
    // directory refused to recreate it even though dbx itself had removed the
    // directory and the parent still resolved to the same filesystem. The
    // vanished-mount refusals above stay intact: there the parent is missing,
    // so the identity comparison fails closed.
    #[tokio::test]
    async fn ensure_export_destination_dir_recreates_a_recorded_destination_whose_parent_kept_the_same_filesystem() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-cleaned-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        let destination = scratch.join("backups").join("mydb");
        ensure_export_destination_dir(&state, &destination).await.expect("initial export should create the directory");
        assert!(destination.is_dir());

        // Simulates dbx's own cleanup after the last backup file in the
        // directory is deleted: the empty run directory is removed, its parent
        // stays.
        std::fs::remove_dir(&destination).unwrap();
        assert!(!destination.exists());

        ensure_export_destination_dir(&state, &destination)
            .await
            .expect("a leaf directory dbx itself removed must be recreated when the parent still matches");
        assert!(destination.is_dir());

        let _ = std::fs::remove_dir_all(&scratch);
    }

    // Regression test for review feedback on #6327: `ensure_export_destination_dir`
    // only remembered a destination *after* a successful export, so a mount
    // that was present when a schedule was configured but vanished before its
    // very first run looked identical to a brand-new local folder (no
    // recorded state either way) and got silently recreated on the local
    // disk. `record_export_destination_identity` closes that gap by letting
    // the schedule-configuration flow record the destination eagerly.
    #[tokio::test]
    async fn record_export_destination_identity_protects_a_mount_that_vanishes_before_its_first_run() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-eager-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        // Simulates the user picking an already-mounted external/network
        // drive in the schedule editor and saving the schedule -- the
        // directory exists at configuration time, but no export has run yet.
        let destination = scratch.join("mounted-drive").join("mydb");
        std::fs::create_dir_all(&destination).unwrap();
        record_export_destination_identity(&state, &destination)
            .await
            .expect("configuring the schedule should succeed");

        // The mount disappears before the scheduler ever runs this schedule
        // for the first time.
        std::fs::remove_dir_all(scratch.join("mounted-drive")).unwrap();
        assert!(!destination.exists());

        let result = ensure_export_destination_dir(&state, &destination).await;

        assert!(result.is_err(), "a mount that was recorded at configuration time must not be silently recreated");
        assert!(!destination.exists(), "the backup directory must not be resurrected on the wrong filesystem");

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[tokio::test]
    async fn ensure_export_destination_dir_refuses_a_new_child_when_its_recorded_parent_is_missing() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-child-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        let destination = scratch.join("mounted-drive").join("backups");
        std::fs::create_dir_all(&destination).unwrap();
        record_export_destination_identity(&state, &destination)
            .await
            .expect("the configured root should be recorded before scheduled runs begin");

        std::fs::remove_dir_all(scratch.join("mounted-drive")).unwrap();
        let run_directory = destination.join("dbx-backup__nightly__20260908-220000__12345678");

        let result = ensure_export_destination_dir(&state, &run_directory).await;

        assert!(result.is_err(), "a unique run directory must not recreate a missing configured parent");
        assert!(!run_directory.exists(), "the run directory must not be created on the local filesystem");

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[tokio::test]
    async fn record_export_destination_identity_rejects_a_directory_that_disappeared_before_save() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-eager-new-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;

        // The schedule editor only accepts an existing directory. If that
        // directory disappears before the save request reaches the backend,
        // the schedule must not be persisted without a recorded identity.
        let destination = scratch.join("backups").join("mydb");
        assert!(!destination.exists());
        let error = record_export_destination_identity(&state, &destination)
            .await
            .expect_err("a missing scheduled destination must be rejected");

        assert!(error.contains("does not exist or is not a directory"));
        assert!(!destination.exists());

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn ensure_export_destination_dir_refuses_a_changed_recorded_identity() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-changed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;
        let destination = scratch.join("backups");
        std::fs::create_dir_all(&destination).unwrap();

        let current = super::export_destination_identity_for_path(&destination)
            .expect("the platform should identify a local export destination");
        let different = match current {
            super::ExportDestinationIdentity::Device(device) => {
                super::ExportDestinationIdentity::Device(device.wrapping_add(1))
            }
            super::ExportDestinationIdentity::PersistentVolumeUuid(mut uuid) => {
                uuid[0] ^= 0xff;
                super::ExportDestinationIdentity::PersistentVolumeUuid(uuid)
            }
            super::ExportDestinationIdentity::LegacyDevice(_) => {
                unreachable!("freshly resolved identities are never legacy values")
            }
            other => other,
        };
        state
            .storage
            .save_state(
                &super::export_destination_state_key(&destination),
                &different.encode(),
                "application/octet-stream",
            )
            .await
            .unwrap();

        let error = ensure_export_destination_dir(&state, &destination)
            .await
            .expect_err("an unattended export must reject a changed persistent destination identity");

        assert!(error.contains("different filesystem"));
        let _ = std::fs::remove_dir_all(&scratch);
    }

    // Regression test for review feedback on #6327: the directory identity
    // check and the later `File::create` are separate operations, so the
    // mount can disappear and be replaced by something else at the same path
    // in between. `export_destination_identity_mismatch` is the comparison
    // `export_database_sql_core` runs against the handle it actually opened;
    // exercised directly here since reproducing a real cross-filesystem swap
    // mid-write is not something a portable unit test can simulate.
    #[test]
    fn export_destination_identity_mismatch_detects_a_changed_device() {
        let device_one = super::ExportDestinationIdentity::Device(1);
        let same_device = super::ExportDestinationIdentity::Device(1);
        let device_two = super::ExportDestinationIdentity::Device(2);
        assert!(export_destination_identity_mismatch(Some(&device_one), Some(&device_two)));
        assert!(!export_destination_identity_mismatch(Some(&device_one), Some(&same_device)));
        assert!(
            !export_destination_identity_mismatch(None, Some(&device_two)),
            "an unknown expected device has nothing to compare against"
        );
        assert!(
            export_destination_identity_mismatch(Some(&device_one), None),
            "an opened file with unknown identity must not bypass a known expected device"
        );
        assert!(!export_destination_identity_mismatch(None, None));
    }

    #[test]
    fn export_destination_identity_encoding_distinguishes_legacy_devices_and_volume_uuids() {
        let device = super::ExportDestinationIdentity::Device(42);
        let uuid = super::ExportDestinationIdentity::PersistentVolumeUuid([7; 16]);

        assert_eq!(
            super::ExportDestinationIdentity::decode(&device.encode()).unwrap(),
            Some(device),
            "new device identities should use the tagged format"
        );
        assert_eq!(
            super::ExportDestinationIdentity::decode(&uuid.encode()).unwrap(),
            Some(uuid),
            "persistent UUID identities should round trip"
        );
        assert_eq!(
            super::ExportDestinationIdentity::decode(&42_u64.to_le_bytes()).unwrap(),
            Some(super::ExportDestinationIdentity::LegacyDevice(42)),
            "existing untagged state must remain recognizable as legacy data"
        );
        assert!(super::ExportDestinationIdentity::decode(b"invalid").is_err());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn explicitly_recording_a_macos_destination_replaces_legacy_device_state() {
        use std::os::unix::fs::MetadataExt;

        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-macos-migration-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();
        let state = test_app_state(&scratch).await;
        let destination = scratch.join("backups");
        std::fs::create_dir_all(&destination).unwrap();

        state
            .storage
            .save_state(
                &super::export_destination_state_key(&destination),
                &std::fs::metadata(&destination).unwrap().dev().to_le_bytes(),
                "application/octet-stream",
            )
            .await
            .unwrap();
        assert!(
            super::export_destination_identity_needs_confirmation(&state, &destination).await.unwrap(),
            "legacy macOS destination state should require explicit confirmation"
        );
        assert!(
            ensure_export_destination_dir(&state, &destination).await.is_err(),
            "an unattended export must not silently replace legacy identity state, even when st_dev still matches"
        );

        record_export_destination_identity(&state, &destination)
            .await
            .expect("explicitly confirming the destination should replace legacy state");
        assert!(
            !super::export_destination_identity_needs_confirmation(&state, &destination).await.unwrap(),
            "persistent volume identity should not require another confirmation"
        );
        ensure_export_destination_dir(&state, &destination)
            .await
            .expect("the confirmed persistent volume identity should match");

        let (encoded, _) =
            state.storage.load_state(&super::export_destination_state_key(&destination)).await.unwrap().unwrap();
        assert!(matches!(
            super::ExportDestinationIdentity::decode(&encoded).unwrap(),
            Some(super::ExportDestinationIdentity::PersistentVolumeUuid(_))
        ));

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn export_destination_identity_for_path_and_open_file_agree_on_macos() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-macos-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();

        let dir_identity = super::export_destination_identity_for_path(&scratch);
        assert!(
            matches!(dir_identity, Some(super::ExportDestinationIdentity::PersistentVolumeUuid(_))),
            "a local macOS directory should report its persistent volume UUID"
        );

        let file_path = scratch.join("probe.txt");
        let file = std::fs::File::create(&file_path).unwrap();
        let file_identity = super::export_destination_identity_for_file(&file);
        drop(file);

        assert_eq!(
            dir_identity, file_identity,
            "an open file and its parent directory must resolve to the same volume"
        );

        let _ = std::fs::remove_dir_all(&scratch);
    }

    // Regression test for review feedback on #6327: the non-Unix path used
    // to report no device identity at all, so replacing a Windows drive or
    // mount at the same path went undetected. This only runs on native
    // Windows (this repo's CI has no Windows job that executes `cargo test`,
    // only `cargo check`, so it is exercised locally by Windows contributors
    // and by the compile-check itself).
    #[cfg(windows)]
    #[test]
    fn export_destination_device_id_for_path_and_open_file_agree_on_windows() {
        let scratch = std::env::temp_dir().join(format!("dbx-export-dest-win-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&scratch).unwrap();

        let dir_dev = super::export_destination_identity_for_path(&scratch);
        assert!(dir_dev.is_some(), "a real local directory should report a volume serial number");

        let file_path = scratch.join("probe.txt");
        let file = std::fs::File::create(&file_path).unwrap();
        let file_dev = super::export_destination_identity_for_file(&file);
        drop(file);

        assert_eq!(dir_dev, file_dev, "a file and its parent directory must resolve to the same volume");

        let _ = std::fs::remove_dir_all(&scratch);
    }

    #[test]
    fn kingbase_mysql_compat_export_insert_uses_backtick_identifiers() {
        let statements = build_export_insert_statements(BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::Kingbase),
            identifier_quote: Some("`".to_string()),
            schema: Some("audit-schema".to_string()),
            table_name: Some("events".to_string()),
            qualified_table_name: None,
            columns: vec!["id".to_string(), "event_type".to_string()],
            column_types: vec![None, None],
            column_extras: vec![None, None],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![json!(1), json!("login")]],
            batch_size: Some(100),
            preserve_original_language: false,
        })
        .unwrap();
        assert_eq!(statements, vec!["INSERT INTO `audit-schema`.`events` (`id`, `event_type`) VALUES (1, 'login');"]);
    }

    #[test]
    fn saphana_source_dialect_export_insert_omits_safe_quotes_while_standard_keeps_ansi_quotes() {
        let base_options = || BuildExportInsertStatementsOptions {
            database_type: Some(DatabaseType::SapHana),
            identifier_quote: None,
            schema: Some("APP".to_string()),
            table_name: Some("USERS".to_string()),
            qualified_table_name: None,
            columns: vec![
                "MANDT".to_string(),
                "ID".to_string(),
                "MixedCase".to_string(),
                "lower_col".to_string(),
                "ORDER".to_string(),
                "/BIC/COL".to_string(),
                "A\"B".to_string(),
            ],
            column_types: vec![None; 7],
            column_extras: vec![None; 7],
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![
                vec![json!("100"), json!(1), json!("Ada"), json!("a"), json!("o"), json!("s"), json!("q")],
                vec![json!("100"), json!(2), json!("Linus"), json!("b"), json!("p"), json!("t"), json!("r")],
            ],
            batch_size: Some(100),
            preserve_original_language: false,
        };

        let source_statements =
            build_export_insert_statements_excluding_with_dialect(base_options(), &[], SqlInsertDialect::Source)
                .unwrap();
        assert_eq!(
            source_statements,
            vec![
                "INSERT INTO APP.USERS (MANDT, ID, \"MixedCase\", \"lower_col\", \"ORDER\", \"/BIC/COL\", \"A\"\"B\") VALUES ('100', 1, 'Ada', 'a', 'o', 's', 'q');",
                "INSERT INTO APP.USERS (MANDT, ID, \"MixedCase\", \"lower_col\", \"ORDER\", \"/BIC/COL\", \"A\"\"B\") VALUES ('100', 2, 'Linus', 'b', 'p', 't', 'r');",
            ]
        );

        let mut pre_qualified = base_options();
        pre_qualified.qualified_table_name = Some("\"APP\".\"MixedTable\"".to_string());
        let pre_qualified_statements =
            build_export_insert_statements_excluding_with_dialect(pre_qualified, &[], SqlInsertDialect::Source)
                .unwrap();
        assert_eq!(
            pre_qualified_statements[0],
            "INSERT INTO APP.\"MixedTable\" (MANDT, ID, \"MixedCase\", \"lower_col\", \"ORDER\", \"/BIC/COL\", \"A\"\"B\") VALUES ('100', 1, 'Ada', 'a', 'o', 's', 'q');"
        );

        let standard_statements =
            build_export_insert_statements_excluding_with_dialect(base_options(), &[], SqlInsertDialect::Standard)
                .unwrap();
        assert_eq!(
            standard_statements,
            vec![concat!(
                "INSERT INTO \"APP\".\"USERS\" (\"MANDT\", \"ID\", \"MixedCase\", \"lower_col\", \"ORDER\", \"/BIC/COL\", \"A\"\"B\") VALUES\n",
                "('100', 1, 'Ada', 'a', 'o', 's', 'q'),\n",
                "('100', 2, 'Linus', 'b', 'p', 't', 'r');"
            )]
        );
    }
}
