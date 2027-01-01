//! Comparing two schemas from end to end: what is read of them, which of the differences
//! are chosen, and the script for those. The comparison itself and the SQL are those of
//! `schema_diff`; the desktop client drives the same functions from its TypeScript
//! (`useSchemaDiffSession.ts`, `schemaDiff.ts`), whose rules these are.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};

use futures::stream::{self, StreamExt, TryStreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::connection::AppState;
use crate::db::{FunctionInfo, ObjectSourceKind, SequenceInfo, TableInfo};
use crate::models::connection::DatabaseType;
use crate::query::{execute_sql_statement_with_options, QueryExecutionOptions};
use crate::schema;
use crate::schema_diff::{
    generate_schema_sync_sql_plan_with_target_options, prepare_schema_diff, ColumnAddPosition, ColumnDiff,
    FunctionDiff, MissingRollbackObject, OwnerDiff, RollbackCompleteness, RuleDiff, SchemaDiffPreparation,
    SchemaDiffPreparationOptions, SchemaDiffTableMapping, SchemaForeignKeyInfo, SchemaSyncGenerationIssue,
    SchemaSyncVersionCompatibilityWarning, SequenceDiff, TableDiff, TableSchemaDetail,
};
use crate::sql_dialect::descriptor::DialectKind;
use dbx_types::database_manifest::{supports_compare_mode, DatabaseCompareMode};

/// One side of a comparison.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareEndpoint {
    pub connection_id: String,
    pub database: String,
    #[serde(default)]
    pub schema: String,
}

/// What is compared, and how.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SchemaCompareOptions {
    pub tables: bool,
    pub primary_keys: bool,
    pub foreign_keys: bool,
    pub unique_keys: bool,
    pub views: bool,
    pub functions: bool,
    pub indexes: bool,
    pub sequences: bool,
    pub triggers: bool,
    pub rules: bool,
    pub owners: bool,
    pub cascade_delete: bool,
    pub sequence_last_values: bool,
    pub compare_column_order: bool,
    pub compare_charset: bool,
    pub ignore_table_name_case: bool,
    pub ignore_column_name_case: bool,
    pub enable_rollback: bool,
    pub ignore_comments: bool,
    /// Rules a table's name has to match, one on each line.
    pub table_include_pattern: String,
    /// Rules that leave a table out. One line can have several, with commas between them.
    pub table_exclude_pattern: String,
    /// A table that both kinds of rules match is compared.
    pub include_wins: bool,
    /// The source tables to compare, or `None` for all.
    pub selected_tables: Option<Vec<String>>,
    /// The target tables of selected tables that have another name there.
    pub table_mappings: Vec<SchemaDiffTableMapping>,
    /// The routines to compare as `name` or `name(arguments)`, or `None` for all.
    pub selected_routines: Option<Vec<String>>,
}

impl Default for SchemaCompareOptions {
    fn default() -> Self {
        Self {
            tables: true,
            primary_keys: true,
            foreign_keys: true,
            unique_keys: true,
            views: true,
            functions: true,
            indexes: true,
            sequences: true,
            triggers: true,
            rules: true,
            owners: true,
            cascade_delete: false,
            sequence_last_values: true,
            compare_column_order: false,
            compare_charset: true,
            ignore_table_name_case: false,
            ignore_column_name_case: false,
            enable_rollback: false,
            ignore_comments: false,
            table_include_pattern: String::new(),
            table_exclude_pattern: String::new(),
            include_wins: false,
            selected_tables: None,
            table_mappings: Vec::new(),
            selected_routines: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SchemaCompareRequest {
    pub source: CompareEndpoint,
    pub target: CompareEndpoint,
    #[serde(default)]
    pub options: SchemaCompareOptions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SchemaComparePhase {
    TableLists,
    SourceDetails,
    TargetDetails,
    ExtraObjects,
    Comparing,
}

#[derive(Debug, Clone, Serialize)]
pub struct SchemaCompareProgress {
    pub phase: SchemaComparePhase,
    pub current: usize,
    /// Zero where it is not known.
    pub total: usize,
    pub object: String,
}

impl SchemaCompareProgress {
    fn at(phase: SchemaComparePhase) -> Self {
        Self { phase, current: 0, total: 0, object: String::new() }
    }
}

/// What the script does to an object of the target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CompareOperation {
    Modify,
    Create,
    Delete,
    None,
}

impl CompareOperation {
    fn of(diff_type: &str) -> Self {
        match diff_type {
            "modified" | "renamed" => Self::Modify,
            "added" => Self::Create,
            "removed" => Self::Delete,
            _ => Self::None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ComparedKind {
    Table,
    View,
    Function,
    Sequence,
    Rule,
    Owner,
    Column,
    Index,
    ForeignKey,
    Trigger,
    TableOption,
}

/// A difference that can be chosen. The parts of a changed table are objects of their own.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparedObject {
    /// Its place in the list of all objects.
    pub id: usize,
    /// The table it is a part of.
    pub parent: Option<usize>,
    pub operation: CompareOperation,
    pub kind: ComparedKind,
    pub name: String,
    pub source_name: Option<String>,
    pub target_name: Option<String>,
    pub selected: bool,
    pub changes: Vec<String>,
    /// Of a routine, to tell it from others of its name.
    pub arguments: String,
    /// The names of a table's columns, and the comments, in lower case: a search finds it by these too.
    pub search: String,
    /// Its place in the differences of its kind.
    #[serde(skip)]
    position: usize,
}

/// The definitions of an object on both sides, where it is there.
#[derive(Debug, Clone, Default, Serialize)]
pub struct ComparedDefinitions {
    pub source: String,
    pub target: String,
}

/// The script for some of the differences.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaComparePlan {
    /// Empty when nothing is chosen.
    pub sql: String,
    /// What takes it back, where that was asked for.
    pub rollback: String,
    /// The script lacks something and must not run.
    pub incomplete: bool,
    pub rollback_incomplete: bool,
    pub missing: Vec<MissingRollbackObject>,
    pub issues: Vec<SchemaSyncGenerationIssue>,
    pub warnings: Vec<SchemaSyncVersionCompatibilityWarning>,
}

/// How the script is written, besides what the comparison was told.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SchemaScriptOptions {
    /// Wrap the script in MySQL's switch for foreign key checks.
    pub ignore_foreign_key_checks: bool,
    pub include_database_name: Option<bool>,
}

/// Part of a script that takes something away.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DestructiveStatement {
    pub action: &'static str,
    pub object_type: String,
    pub statement: String,
}

pub struct SchemaComparison {
    pub request: SchemaCompareRequest,
    pub source_type: DatabaseType,
    pub target_type: DatabaseType,
    pub target_version: Option<String>,
    result: SchemaDiffPreparation,
    objects: Vec<ComparedObject>,
}

async fn database_type(state: &AppState, connection_id: &str) -> Result<DatabaseType, String> {
    let configs = state.configs.read().await;
    configs
        .get(connection_id)
        .map(|config| config.db_type)
        .ok_or_else(|| format!("Connection config not found: {connection_id}"))
}

/// The version of a server as it tells it, where a statement for that is known.
pub async fn compared_server_version(state: &AppState, at: &CompareEndpoint) -> Result<Option<String>, String> {
    let sql = match database_type(state, &at.connection_id).await? {
        DatabaseType::Postgres | DatabaseType::OpenGauss | DatabaseType::Mysql | DatabaseType::Goldendb => {
            "SELECT version()"
        }
        DatabaseType::Sqlite => "SELECT sqlite_version()",
        _ => return Ok(None),
    };
    let schema = Some(at.schema.as_str()).filter(|schema| !schema.is_empty());
    let options = QueryExecutionOptions { max_rows: Some(1), ..Default::default() };
    let result =
        execute_sql_statement_with_options(state, &at.connection_id, &at.database, sql, schema, None, options).await?;
    let version = result.rows.first().and_then(|row| row.first()).and_then(|value| value.as_str());
    Ok(version.map(str::trim).filter(|version| !version.is_empty()).map(str::to_owned))
}

fn is_mysql_like(database_type: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(database_type, Mysql | Doris | StarRocks | Goldendb | Sundb | Databend | Gbase)
}

/// The schema that qualifies names in a script. Where a database has no schemas it is the
/// database itself.
fn qualifying_schema(database_type: DatabaseType, at: &CompareEndpoint) -> Option<String> {
    let (schema, database) = (at.schema.trim(), at.database.trim());
    if !schema.is_empty() {
        return Some(schema.to_owned());
    }
    (is_mysql_like(database_type) && !database.is_empty()).then(|| database.to_owned())
}

/// Whether the procedures and functions of two databases can be compared. Those of Oracle
/// need the reads and the deployment of `oracle_routines`.
pub fn compares_routines(source: DatabaseType, target: DatabaseType) -> bool {
    let family = |database_type| {
        use DatabaseType::*;
        match database_type {
            Postgres | OpenGauss | Gaussdb | Kwdb | Kingbase | Highgo | Uxdb | Vastbase | Redshift => Some("postgres"),
            Mysql => Some("mysql"),
            SqlServer => Some("sqlserver"),
            _ => None,
        }
    };
    family(source).is_some() && family(source) == family(target)
}

/// Whether the script for routines can be written, or only the definitions compared.
pub fn deploys_routines(target: DatabaseType) -> bool {
    has_postgres_objects(target)
}

fn has_postgres_objects(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Postgres | DatabaseType::OpenGauss)
}

fn is_view(table: &TableInfo) -> bool {
    table.table_type.to_uppercase().contains("VIEW")
}

/// The rules for the names of tables.
struct TableRules {
    include: Vec<Regex>,
    exclude: Vec<Regex>,
    include_wins: bool,
}

impl TableRules {
    fn new(options: &SchemaCompareOptions) -> Result<Self, String> {
        let compile = |rules: Vec<&str>, label: &str| {
            let rules = rules.into_iter().map(str::trim).filter(|rule| !rule.is_empty());
            rules
                .map(|rule| Regex::new(rule).map_err(|error| format!("Invalid {label} table name regex: {error}")))
                .collect::<Result<Vec<_>, _>>()
        };
        Ok(Self {
            include: compile(options.table_include_pattern.lines().collect(), "include")?,
            exclude: compile(options.table_exclude_pattern.lines().flat_map(split_rules).collect(), "exclude")?,
            include_wins: options.include_wins,
        })
    }

    fn allow(&self, name: &str) -> bool {
        let included = self.include.is_empty() || self.include.iter().any(|rule| rule.is_match(name));
        let excluded = self.exclude.iter().any(|rule| rule.is_match(name));
        if included && excluded && !self.include.is_empty() {
            return self.include_wins;
        }
        included && !excluded
    }
}

/// The rules of a line with commas between them. A comma that is escaped or in a group, a
/// class or a quantifier is part of its rule.
fn split_rules(line: &str) -> Vec<&str> {
    let (mut rules, mut start) = (Vec::new(), 0);
    let (mut escaped, mut class, mut depth) = (false, false, 0usize);
    for (index, char) in line.char_indices() {
        match char {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            ']' if class => class = false,
            _ if class => {}
            '[' => class = true,
            '(' | '{' => depth += 1,
            ')' | '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                rules.push(&line[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    rules.push(&line[start..]);
    rules
}

/// The target of each selected table: the one it was given, or the one of its name. A
/// target is used once.
fn match_tables(
    selected: &[&str],
    targets: &[&str],
    mappings: &[SchemaDiffTableMapping],
    ignore_case: bool,
) -> Vec<SchemaDiffTableMapping> {
    let mut found: HashMap<&str, &str> = HashMap::new();
    let mut used: HashSet<&str> = HashSet::new();
    for source in selected {
        let given = mappings.iter().find(|mapping| mapping.source_table == *source && !mapping.target_table.is_empty());
        let target = given.and_then(|mapping| targets.iter().find(|target| **target == mapping.target_table));
        if let Some(target) = target.filter(|target| used.insert(target)) {
            found.insert(source, target);
        }
    }
    for source in selected {
        if !found.contains_key(source) && targets.contains(source) && used.insert(source) {
            found.insert(source, source);
        }
    }
    if ignore_case {
        for source in selected {
            if found.contains_key(source) {
                continue;
            }
            let mut alike = targets
                .iter()
                .filter(|target| !used.contains(**target) && target.to_lowercase() == source.to_lowercase());
            if let (Some(target), None) = (alike.next(), alike.next()) {
                used.insert(target);
                found.insert(source, target);
            }
        }
    }
    let pair = |source: &&str| {
        found.get(*source).map(|target| SchemaDiffTableMapping {
            source_table: (*source).to_owned(),
            target_table: (*target).to_owned(),
        })
    };
    selected.iter().filter_map(pair).collect()
}

/// The tables of both sides that are compared.
fn compared_tables(
    source: Vec<TableInfo>,
    target: Vec<TableInfo>,
    options: &SchemaCompareOptions,
) -> Result<(Vec<TableInfo>, Vec<TableInfo>), String> {
    let rules = TableRules::new(options)?;
    let keep = |table: &TableInfo| {
        (if is_view(table) { options.views && options.tables } else { options.tables }) && rules.allow(&table.name)
    };
    let mut source: Vec<_> = source.into_iter().filter(keep).collect();
    let mut target: Vec<_> = target.into_iter().filter(keep).collect();
    if let Some(selected) = &options.selected_tables {
        source.retain(|table| selected.contains(&table.name));
        let names = |tables: &[TableInfo]| tables.iter().map(|table| table.name.clone()).collect::<Vec<_>>();
        let (sources, targets) = (names(&source), names(&target));
        let pairs = match_tables(
            &sources.iter().map(String::as_str).collect::<Vec<_>>(),
            &targets.iter().map(String::as_str).collect::<Vec<_>>(),
            &options.table_mappings,
            options.ignore_table_name_case,
        );
        target.retain(|table| pairs.iter().any(|pair| pair.target_table == table.name));
    }
    Ok((source, target))
}

/// How many tables are read at once. The servers' own limits are behind these; see
/// `schemaDiffMetadataLoad.ts`.
fn tables_at_once(database_type: DatabaseType, tables: usize) -> usize {
    match database_type {
        DatabaseType::Mysql if tables <= 30 => 2,
        DatabaseType::Mysql | DatabaseType::SqlServer => 1,
        _ => 3,
    }
}

async fn table_details(
    state: &AppState,
    at: &CompareEndpoint,
    tables: &[TableInfo],
    options: &SchemaCompareOptions,
    phase: SchemaComparePhase,
    report: &(dyn Fn(SchemaCompareProgress) + Send + Sync),
) -> Result<Vec<TableSchemaDetail>, String> {
    let (id, database, schema) = (at.connection_id.as_str(), at.database.as_str(), at.schema.as_str());
    let (done, total) = (AtomicUsize::new(0), tables.len());
    report(SchemaCompareProgress { phase, current: 0, total, object: String::new() });
    let width = tables_at_once(database_type(state, id).await?, total);
    let read = |table: &TableInfo| {
        let (name, view) = (table.name.clone(), is_view(table));
        let materialized = table.table_type.to_uppercase().contains("MATERIALIZED");
        let done = &done;
        async move {
            let mut detail = TableSchemaDetail {
                name: name.clone(),
                columns: Vec::new(),
                indexes: Vec::new(),
                foreign_keys: Vec::new(),
                triggers: Vec::new(),
                ddl: None,
            };
            let kind = match (view, materialized) {
                (true, true) => Some(ObjectSourceKind::MaterializedView),
                (true, false) => Some(ObjectSourceKind::View),
                _ => None,
            };
            // A view is compared by its definition alone.
            if !view {
                detail.columns = schema::get_columns_core(state, id, database, schema, &name).await?;
                if options.indexes || options.primary_keys || options.unique_keys {
                    detail.indexes = schema::list_indexes_core(state, id, database, schema, &name).await?;
                }
                if options.foreign_keys {
                    detail.foreign_keys = schema::list_foreign_keys_core(state, id, database, schema, &name).await?;
                }
                if options.triggers {
                    detail.triggers = schema::list_triggers_core(state, id, database, schema, &name).await?;
                }
            }
            detail.ddl = Some(schema::get_table_ddl_core(state, id, database, schema, &name, kind).await?);
            let current = done.fetch_add(1, Ordering::Relaxed) + 1;
            report(SchemaCompareProgress { phase, current, total, object: name });
            Ok::<_, String>(detail)
        }
    };
    let reads: Vec<_> = tables.iter().map(read).collect();
    stream::iter(reads).buffered(width).try_collect().await
}

fn routine_key(routine: &FunctionInfo) -> String {
    routine_name(&routine.name, &routine.arguments)
}

/// How a routine is named where others can have its name.
pub fn routine_name(name: &str, arguments: &str) -> String {
    match arguments.trim() {
        "" => name.to_owned(),
        arguments => format!("{name}({arguments})"),
    }
}

/// Read two schemas and compare them. It changes nothing.
pub async fn compare_schemas(
    state: &AppState,
    request: SchemaCompareRequest,
    report: &(dyn Fn(SchemaCompareProgress) + Send + Sync),
) -> Result<SchemaComparison, String> {
    let (from, to, options) = (&request.source, &request.target, &request.options);
    let source_type = database_type(state, &from.connection_id).await?;
    let target_type = database_type(state, &to.connection_id).await?;
    for (side, database_type) in [("source", source_type), ("target", target_type)] {
        if !supports_compare_mode(&database_type, DatabaseCompareMode::Schema) {
            return Err(format!("{side} database {} does not support schema comparison", database_type.as_str()));
        }
    }
    report(SchemaCompareProgress::at(SchemaComparePhase::TableLists));
    let (mut source_tables, mut target_tables) = (Vec::new(), Vec::new());
    let (mut source_details, mut target_details) = (Vec::new(), Vec::new());
    if options.tables {
        let list = |at: &CompareEndpoint| {
            let at = at.clone();
            async move {
                schema::list_tables_core(
                    state,
                    &at.connection_id,
                    &at.database,
                    &at.schema,
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                .await
            }
        };
        let (listed, there) = futures::try_join!(list(from), list(to))?;
        (source_tables, target_tables) = compared_tables(listed, there, options)?;
        let phase = SchemaComparePhase::SourceDetails;
        source_details = table_details(state, from, &source_tables, options, phase, report).await?;
        let phase = SchemaComparePhase::TargetDetails;
        target_details = table_details(state, to, &target_tables, options, phase, report).await?;
    }

    let routines = options.functions && compares_routines(source_type, target_type);
    let postgres = has_postgres_objects(target_type);
    if routines || postgres && (options.sequences || options.rules || options.owners) {
        report(SchemaCompareProgress::at(SchemaComparePhase::ExtraObjects));
    }
    let functions = |at: &CompareEndpoint| {
        let at = at.clone();
        async move {
            if !routines {
                return Ok(Vec::new());
            }
            schema::list_functions_core(state, &at.connection_id, &at.database, &at.schema).await
        }
    };
    let sequences = |at: &CompareEndpoint| {
        let at = at.clone();
        async move {
            if !postgres || !options.sequences {
                return Ok(Vec::new());
            }
            let values = options.sequence_last_values;
            schema::list_sequences_core(state, &at.connection_id, &at.database, &at.schema, values).await
        }
    };
    let rules = |at: &CompareEndpoint| {
        let at = at.clone();
        async move {
            if !postgres || !options.rules {
                return Ok(Vec::new());
            }
            schema::list_rules_core(state, &at.connection_id, &at.database, &at.schema).await
        }
    };
    let owners = |at: &CompareEndpoint| {
        let at = at.clone();
        async move {
            if !postgres || !options.owners {
                return Ok(Vec::new());
            }
            schema::list_owners_core(state, &at.connection_id, &at.database, &at.schema).await
        }
    };
    let (mut source_functions, mut target_functions) = futures::try_join!(functions(from), functions(to))?;
    let (source_sequences, target_sequences) = futures::try_join!(sequences(from), sequences(to))?;
    let (source_rules, target_rules) = futures::try_join!(rules(from), rules(to))?;
    let (source_owners, target_owners) = futures::try_join!(owners(from), owners(to))?;
    if let Some(selected) = &options.selected_routines {
        source_functions.retain(|routine| selected.contains(&routine_key(routine)));
        let kept: HashSet<_> = source_functions.iter().map(routine_key).collect();
        target_functions.retain(|routine| kept.contains(&routine_key(routine)));
    }

    report(SchemaCompareProgress::at(SchemaComparePhase::Comparing));
    let target_version = match target_type {
        // The version decides what MySQL is given; the comparison goes on without it.
        DatabaseType::Mysql | DatabaseType::Goldendb => compared_server_version(state, to).await.unwrap_or(None),
        _ => None,
    };
    let search = |tables: &[TableInfo], details: &[TableSchemaDetail]| {
        let comment =
            |name: &str| tables.iter().find(|table| table.name == name).and_then(|table| table.comment.clone());
        let text = |detail: &TableSchemaDetail| {
            let columns = detail.columns.iter().flat_map(|column| [Some(column.name.clone()), column.comment.clone()]);
            let words: Vec<_> = std::iter::once(comment(&detail.name)).chain(columns).flatten().collect();
            (detail.name.clone(), words.join("\n").to_lowercase())
        };
        details.iter().map(text).collect::<HashMap<_, _>>()
    };
    let (source_words, target_words) =
        (search(&source_tables, &source_details), search(&target_tables, &target_details));
    let selected = options.selected_tables.is_some();
    let result = prepare_schema_diff(SchemaDiffPreparationOptions {
        source_tables,
        target_tables,
        source_details,
        target_details,
        source_functions,
        target_functions,
        oracle_routines: None,
        source_sequences,
        target_sequences,
        source_rules,
        target_rules,
        source_owners,
        target_owners,
        database_type: target_type,
        target_schema: qualifying_schema(target_type, to),
        ignore_comments: options.ignore_comments,
        cascade_delete: options.cascade_delete,
        compare_column_order: options.compare_column_order,
        compare_charset: options.compare_charset,
        ignore_table_name_case: options.ignore_table_name_case,
        ignore_column_name_case: options.ignore_column_name_case,
        detect_renames: false,
        detect_table_renames: false,
        rename_threshold: 0.5,
        enable_rollback: options.enable_rollback,
        batch_patterns: Vec::new(),
        source_dialect: Some(DialectKind::from_database_type(source_type)),
        target_dialect: Some(DialectKind::from_database_type(target_type)),
        compatibility_threshold: 0.5,
        source_permissions: Vec::new(),
        target_permissions: Vec::new(),
        shard_strategy: None,
        resource_constraint: None,
        field_mappings: Vec::new(),
        table_mappings: if selected { options.table_mappings.clone() } else { Vec::new() },
        target_server_version: target_version.clone(),
    });
    let words = |diff: &TableDiff| {
        let source = source_words.get(&diff.name).filter(|_| diff.diff_type != "removed");
        let target = diff.target_name.as_ref().unwrap_or(&diff.name);
        let target = target_words.get(target).filter(|_| diff.diff_type != "added");
        match (source, target) {
            (Some(source), Some(target)) if source != target => format!("{source}\n{target}"),
            (source, target) => source.or(target).cloned().unwrap_or_default(),
        }
    };
    let objects = compared_objects(&result, words);
    Ok(SchemaComparison { request, source_type, target_type, target_version, result, objects })
}

fn compared_objects(result: &SchemaDiffPreparation, words: impl Fn(&TableDiff) -> String) -> Vec<ComparedObject> {
    let mut objects: Vec<ComparedObject> = Vec::new();
    let mut add = |kind, position, name: &str, diff_type: &str, parent: Option<usize>, changes: &[String]| {
        let operation = CompareOperation::of(diff_type);
        let id = objects.len();
        objects.push(ComparedObject {
            id,
            parent,
            operation,
            kind,
            name: name.to_owned(),
            source_name: (diff_type != "removed").then(|| name.to_owned()),
            target_name: (diff_type != "added").then(|| name.to_owned()),
            // What drops something has to be chosen. The parts of a changed table belong together.
            selected: parent.is_some() || matches!(operation, CompareOperation::Modify | CompareOperation::Create),
            changes: changes.to_vec(),
            arguments: String::new(),
            search: String::new(),
            position,
        });
        id
    };
    let mut described: Vec<(usize, String, Option<String>)> = Vec::new(); // the words and the target's name of a table
    let mut routines: Vec<(usize, String)> = Vec::new();
    for (position, diff) in result.diffs.iter().enumerate() {
        let view = diff.object_type.as_deref() == Some("view");
        let kind = if view { ComparedKind::View } else { ComparedKind::Table };
        let table = add(kind, position, &diff.name, &diff.diff_type, None, &[]);
        described.push((table, words(diff), diff.target_name.clone()));
        if CompareOperation::of(&diff.diff_type) != CompareOperation::Modify {
            continue;
        }
        for (position, column) in diff.columns.iter().flatten().enumerate() {
            add(ComparedKind::Column, position, &column.name, &column.diff_type, Some(table), &column.changes);
        }
        // A changed index or foreign key is dropped before it is made again.
        let rebuilt = |diff_type: &str| if diff_type == "modified" { "removed" } else { diff_type }.to_owned();
        for (position, index) in diff.indexes.iter().flatten().enumerate() {
            add(ComparedKind::Index, position, &index.name, &rebuilt(&index.diff_type), Some(table), &index.changes);
        }
        for (position, key) in diff.foreign_keys.iter().flatten().enumerate() {
            add(ComparedKind::ForeignKey, position, &key.name, &rebuilt(&key.diff_type), Some(table), &key.changes);
        }
        for (position, trigger) in diff.triggers.iter().flatten().enumerate() {
            add(ComparedKind::Trigger, position, &trigger.name, &trigger.diff_type, Some(table), &trigger.changes);
        }
        let changes = table_option_changes(diff);
        if !changes.is_empty() {
            add(ComparedKind::TableOption, 0, "Table options", "modified", Some(table), &changes);
        }
    }
    for (position, diff) in result.function_diffs.iter().enumerate() {
        let routine = add(ComparedKind::Function, position, &diff.name, &diff.diff_type, None, &diff.changes);
        let arguments = [&diff.source, &diff.target].into_iter().flatten().map(|routine| routine.arguments.clone());
        routines.push((routine, arguments.into_iter().find(|arguments| !arguments.is_empty()).unwrap_or_default()));
    }
    for (position, diff) in result.sequence_diffs.iter().enumerate() {
        add(ComparedKind::Sequence, position, &diff.name, &diff.diff_type, None, &diff.changes);
    }
    for (position, diff) in result.rule_diffs.iter().enumerate() {
        add(ComparedKind::Rule, position, &diff.name, &diff.diff_type, None, &diff.changes);
    }
    for (position, diff) in result.owner_diffs.iter().enumerate() {
        add(ComparedKind::Owner, position, &diff.object_name, &diff.diff_type, None, &diff.changes);
    }
    for (table, search, target) in described {
        objects[table].search = search;
        if target.is_some() {
            objects[table].target_name = target;
        }
    }
    for (routine, arguments) in routines {
        objects[routine].arguments = arguments;
    }
    objects
}

fn table_option_changes(diff: &TableDiff) -> Vec<String> {
    let mut changes = Vec::new();
    if diff.source_table_comment != diff.target_table_comment {
        let text = |comment: &Option<Option<String>>| comment.clone().flatten().unwrap_or_default();
        changes.push(format!("comment: {} -> {}", text(&diff.target_table_comment), text(&diff.source_table_comment)));
    }
    if let Some(charset) = &diff.table_charset {
        let mut differs = |label: &str, source: &Option<String>, target: &Option<String>| {
            if let (Some(source), Some(target)) = (source, target) {
                if !source.eq_ignore_ascii_case(target) {
                    changes.push(format!("{label}: {target} → {source}"));
                }
            }
        };
        differs("character set", &charset.source.character_set, &charset.target.character_set);
        differs("collation", &charset.source.collation, &charset.target.collation);
    }
    changes
}

fn key_columns(key: &Option<SchemaForeignKeyInfo>) -> Vec<&str> {
    match key {
        Some(key) if key.column_pairs.is_empty() => vec![&key.info.column],
        Some(key) => key.column_pairs.iter().map(|(column, _)| column.as_str()).collect(),
        None => Vec::new(),
    }
}

/// Choices that hold for a comparison: whether each object is taken.
type Chosen = Vec<bool>;

impl SchemaComparison {
    pub fn objects(&self) -> &[ComparedObject] {
        &self.objects
    }

    /// The tables each table depends on, by name, for those that depend on one or that
    /// another depends on.
    pub fn dependencies(&self) -> Vec<(String, Vec<String>, Vec<String>)> {
        let Some(graph) = &self.result.dependency_graph else { return Vec::new() };
        let mut nodes: Vec<_> = graph.nodes.values().collect();
        nodes.sort_by(|a, b| a.table_name.cmp(&b.table_name));
        nodes
            .into_iter()
            .map(|node| (node.table_name.clone(), node.depends_on.clone(), node.depended_by.clone()))
            .collect()
    }

    fn parts(&self, id: usize) -> impl Iterator<Item = &ComparedObject> {
        // The parts of a table come right after it.
        self.objects[id + 1..].iter().take_while(move |part| part.parent == Some(id))
    }

    fn actionable(&self, id: usize) -> Vec<usize> {
        let parts = self.parts(id).filter(|part| part.operation != CompareOperation::None);
        let parts: Vec<_> = parts.map(|part| part.id).collect();
        if parts.is_empty() {
            vec![id]
        } else {
            parts
        }
    }

    /// Take some objects into the script, or leave them out. What one of them cannot do
    /// without comes with it.
    pub fn select(&mut self, ids: &[usize], selected: bool) -> Result<(), String> {
        if ids.iter().any(|id| *id >= self.objects.len()) {
            return Err("The comparison has no such object".into());
        }
        for id in ids {
            for target in self.actionable(*id) {
                self.set(target, selected);
                self.follow(target, selected, &mut HashSet::new());
            }
        }
        Ok(())
    }

    fn set(&mut self, id: usize, selected: bool) {
        self.objects[id].selected = selected;
        if let Some(parent) = self.objects[id].parent {
            let all = self.actionable(parent).iter().all(|part| self.objects[*part].selected);
            self.objects[parent].selected = all;
        }
    }

    fn follow(&mut self, id: usize, selected: bool, seen: &mut HashSet<(usize, bool)>) {
        let Some(table) = self.objects[id].parent.filter(|_| seen.insert((id, selected))) else { return };
        self.set(id, selected);
        for (needed, selected) in self.consequences(table, id, selected) {
            self.follow(needed, selected, seen);
        }
    }

    /// What else is taken in or left out along with a part of a table, so that the script
    /// still runs: a new index needs its new columns, and a column that goes takes the keys
    /// on it with it.
    fn consequences(&self, table: usize, id: usize, selected: bool) -> Vec<(usize, bool)> {
        let object = &self.objects[id];
        let diff = &self.result.diffs[self.objects[table].position];
        let part = |kind, position| {
            self.parts(table).find(|part| part.kind == kind && part.position == position).map(|part| part.id)
        };
        let columns: Vec<_> = diff.columns.iter().flatten().collect();
        let new = |column: &ColumnDiff| matches!(column.diff_type.as_str(), "added" | "renamed");
        let column = |name: &str| {
            let position = columns.iter().position(|column| column.name == name)?;
            new(columns[position]).then(|| part(ComparedKind::Column, position)).flatten()
        };
        let indexes = || diff.indexes.iter().flatten().enumerate();
        let keys = || diff.foreign_keys.iter().flatten().enumerate();
        let built = |diff_type: &str| matches!(diff_type, "added" | "modified");
        let dropped = |diff_type: &str| matches!(diff_type, "removed" | "modified");
        let mut follow: Vec<(Option<usize>, bool)> = Vec::new();
        match object.kind {
            ComparedKind::Column => {
                let this = columns[object.position];
                if selected {
                    if let (true, Some(ColumnAddPosition::After(before))) =
                        (this.diff_type == "added", &this.add_position)
                    {
                        follow.push((column(before), true));
                    }
                    if this.diff_type == "removed" {
                        for (position, index) in indexes() {
                            let on = index.target.as_ref().is_some_and(|index| index.columns.contains(&this.name));
                            if dropped(&index.diff_type) && on {
                                follow.push((part(ComparedKind::Index, position), true));
                            }
                        }
                        for (position, key) in keys() {
                            if dropped(&key.diff_type) && key_columns(&key.target).contains(&this.name.as_str()) {
                                follow.push((part(ComparedKind::ForeignKey, position), true));
                            }
                        }
                    }
                } else if new(this) {
                    for (position, next) in columns.iter().enumerate() {
                        let after = matches!(&next.add_position, Some(ColumnAddPosition::After(before)) if *before == this.name);
                        if next.diff_type == "added" && after {
                            follow.push((part(ComparedKind::Column, position), false));
                        }
                    }
                    for (position, index) in indexes() {
                        let on = index.source.as_ref().is_some_and(|index| {
                            index
                                .columns
                                .iter()
                                .chain(index.included_columns.iter().flatten())
                                .any(|name| *name == this.name)
                        });
                        if built(&index.diff_type) && on {
                            follow.push((part(ComparedKind::Index, position), false));
                        }
                    }
                    for (position, key) in keys() {
                        if built(&key.diff_type) && key_columns(&key.source).contains(&this.name.as_str()) {
                            follow.push((part(ComparedKind::ForeignKey, position), false));
                        }
                    }
                }
            }
            ComparedKind::Index if selected => {
                if let Some(index) =
                    diff.indexes.iter().flatten().nth(object.position).and_then(|index| index.source.as_ref())
                {
                    let names = index.columns.iter().chain(index.included_columns.iter().flatten());
                    follow.extend(names.map(|name| (column(name), true)));
                }
            }
            ComparedKind::ForeignKey if selected => {
                if let Some(key) = diff.foreign_keys.iter().flatten().nth(object.position) {
                    follow.extend(key_columns(&key.source).into_iter().map(|name| (column(name), true)));
                }
            }
            _ => {}
        }
        follow.into_iter().filter_map(|(id, selected)| Some((id?, selected))).collect()
    }

    /// The script for what is selected of the tables and what is with them, or of the routines.
    pub fn plan(&self, routines: bool, script: &SchemaScriptOptions) -> SchemaComparePlan {
        let chosen = |object: &ComparedObject| object.selected && (object.kind == ComparedKind::Function) == routines;
        self.write(&self.objects.iter().map(chosen).collect(), script)
    }

    /// The script for one object and the tables it depends on, whatever is selected.
    pub fn plan_object(&self, id: usize, script: &SchemaScriptOptions) -> Result<SchemaComparePlan, String> {
        let object = self.objects.get(id).ok_or("The comparison has no such object")?;
        let root = object.parent.unwrap_or(id);
        let needed = self.needed_tables(&self.objects[root].name);
        let chosen = |other: &ComparedObject| {
            let top = &self.objects[other.parent.unwrap_or(other.id)];
            other.id == id || other.parent == Some(id) || top.id != root && needed.contains(top.name.as_str())
        };
        Ok(self.write(&self.objects.iter().map(chosen).collect(), script))
    }

    fn needed_tables(&self, name: &str) -> HashSet<&str> {
        let mut needed = HashSet::new();
        let Some(graph) = &self.result.dependency_graph else { return needed };
        let mut pending = vec![name];
        while let Some(table) = pending.pop() {
            for other in graph.nodes.get(table).iter().flat_map(|node| &node.depends_on) {
                if other != name && needed.insert(other.as_str()) {
                    pending.push(other);
                }
            }
        }
        needed
    }

    fn write(&self, chosen: &Chosen, script: &SchemaScriptOptions) -> SchemaComparePlan {
        let options = &self.request.options;
        let mut diffs: Vec<TableDiff> = Vec::new();
        let (mut functions, mut sequences): (Vec<FunctionDiff>, Vec<SequenceDiff>) = (Vec::new(), Vec::new());
        let (mut rules, mut owners): (Vec<RuleDiff>, Vec<OwnerDiff>) = (Vec::new(), Vec::new());
        for object in self.objects.iter().filter(|object| object.parent.is_none()) {
            let taken = chosen[object.id] && object.operation != CompareOperation::None;
            match object.kind {
                ComparedKind::Table | ComparedKind::View => {
                    diffs.extend(self.chosen_table(object, taken, chosen));
                }
                ComparedKind::Function if taken => functions.push(self.result.function_diffs[object.position].clone()),
                ComparedKind::Sequence if taken => sequences.push(self.result.sequence_diffs[object.position].clone()),
                ComparedKind::Rule if taken => rules.push(self.result.rule_diffs[object.position].clone()),
                ComparedKind::Owner if taken => owners.push(self.result.owner_diffs[object.position].clone()),
                _ => {}
            }
        }
        if diffs.is_empty() && functions.is_empty() && sequences.is_empty() && rules.is_empty() && owners.is_empty() {
            return SchemaComparePlan::default();
        }
        let plan = generate_schema_sync_sql_plan_with_target_options(
            &diffs,
            &functions,
            &sequences,
            &rules,
            &owners,
            self.target_type,
            qualifying_schema(self.target_type, &self.request.target).as_deref(),
            options.cascade_delete,
            Some(DialectKind::from_database_type(self.source_type)),
            &[],
            options.enable_rollback,
            script.ignore_foreign_key_checks && self.target_type == DatabaseType::Mysql,
            None,
            options.compare_charset,
            script.include_database_name,
            self.target_version.as_deref(),
        );
        SchemaComparePlan {
            sql: plan.sync_sql,
            rollback: plan.rollback_sync_sql.unwrap_or_default(),
            incomplete: plan.forward_completeness == RollbackCompleteness::Incomplete,
            rollback_incomplete: plan.rollback_completeness == RollbackCompleteness::Incomplete,
            missing: plan.missing_rollback_objects,
            issues: plan.generation_issues,
            warnings: plan.version_compatibility_warnings,
        }
    }

    /// The part of a table's difference that is chosen.
    fn chosen_table(&self, object: &ComparedObject, taken: bool, chosen: &Chosen) -> Option<TableDiff> {
        let diff = &self.result.diffs[object.position];
        let mut parts = self.parts(object.id).peekable();
        if diff.diff_type != "modified" || object.kind == ComparedKind::View || parts.peek().is_none() {
            return taken.then(|| TableDiff { sync_sql: None, ..diff.clone() });
        }
        let taken: HashSet<_> = parts
            .filter(|part| chosen[part.id] && part.operation != CompareOperation::None)
            .map(|part| (part.kind as u8, part.position))
            .collect();
        if taken.is_empty() {
            return None;
        }
        fn keep<T: Clone>(all: &Option<Vec<T>>, taken: impl Fn(usize) -> bool) -> Option<Vec<T>> {
            let kept = all.iter().flatten().enumerate().filter(|(position, _)| taken(*position));
            Some(kept.map(|(_, part)| part.clone()).collect())
        }
        let is = |kind: ComparedKind| {
            let taken = &taken;
            move |position| taken.contains(&(kind as u8, position))
        };
        let mut part = TableDiff {
            columns: keep(&diff.columns, is(ComparedKind::Column)),
            indexes: keep(&diff.indexes, is(ComparedKind::Index)),
            foreign_keys: keep(&diff.foreign_keys, is(ComparedKind::ForeignKey)),
            triggers: keep(&diff.triggers, is(ComparedKind::Trigger)),
            sync_sql: None,
            ..diff.clone()
        };
        if !is(ComparedKind::TableOption)(0) {
            (part.source_table_comment, part.target_table_comment, part.table_charset) = (None, None, None);
        }
        Some(part)
    }

    /// The definitions of the object, or of the table it is part of, on both sides. What the
    /// comparison did not need is read now.
    pub async fn definitions(&self, state: &AppState, id: usize) -> Result<ComparedDefinitions, String> {
        let object = self.objects.get(id).ok_or("The comparison has no such object")?;
        let object = &self.objects[object.parent.unwrap_or(id)];
        let mut found = match object.kind {
            ComparedKind::Table | ComparedKind::View => {
                let diff = &self.result.diffs[object.position];
                ComparedDefinitions {
                    source: diff.ddl.clone().unwrap_or_default(),
                    target: diff.target_ddl.clone().unwrap_or_default(),
                }
            }
            ComparedKind::Function => {
                let diff = &self.result.function_diffs[object.position];
                let text = |routine: &Option<FunctionInfo>| {
                    routine.as_ref().map(|routine| routine.definition.clone()).unwrap_or_default()
                };
                ComparedDefinitions { source: text(&diff.source), target: text(&diff.target) }
            }
            ComparedKind::Sequence => {
                let diff = &self.result.sequence_diffs[object.position];
                let text = |sequence: &Option<SequenceInfo>| sequence.as_ref().map(sequence_text).unwrap_or_default();
                ComparedDefinitions { source: text(&diff.source), target: text(&diff.target) }
            }
            ComparedKind::Rule => {
                let diff = &self.result.rule_diffs[object.position];
                let text = |rule: &Option<crate::db::RuleInfo>| {
                    rule.as_ref().map(|rule| rule.definition.clone()).unwrap_or_default()
                };
                ComparedDefinitions { source: text(&diff.source), target: text(&diff.target) }
            }
            _ => ComparedDefinitions::default(),
        };
        if !matches!(object.kind, ComparedKind::View | ComparedKind::Function) {
            return Ok(found);
        }
        for (at, name, text) in [
            (&self.request.source, &object.source_name, &mut found.source),
            (&self.request.target, &object.target_name, &mut found.target),
        ] {
            let Some(name) = name.as_ref().filter(|_| text.trim().is_empty()) else { continue };
            let kind =
                if object.kind == ComparedKind::View { ObjectSourceKind::View } else { self.routine_kind(object) };
            let arguments = Some(object.arguments.as_str()).filter(|arguments| !arguments.is_empty());
            let read = schema::get_object_source_core(
                state,
                &at.connection_id,
                &at.database,
                &at.schema,
                name,
                kind,
                arguments,
                None,
            );
            // One the user may not read is shown as missing.
            if let Ok(source) = read.await {
                *text = source.source;
            }
        }
        Ok(found)
    }

    fn routine_kind(&self, object: &ComparedObject) -> ObjectSourceKind {
        let diff = &self.result.function_diffs[object.position];
        let kind = diff.source.as_ref().or(diff.target.as_ref()).map(|routine| routine.function_type.to_uppercase());
        if kind.is_some_and(|kind| kind.contains("PROC")) {
            ObjectSourceKind::Procedure
        } else {
            ObjectSourceKind::Function
        }
    }
}

fn sequence_text(sequence: &SequenceInfo) -> String {
    let mut lines = vec![format!("CREATE SEQUENCE {}", sequence.name)];
    let mut line = |word: &str, value: &str| {
        if !value.is_empty() {
            lines.push(format!("    {word} {value}"));
        }
    };
    line("AS", &sequence.data_type);
    line("START WITH", &sequence.start_value);
    line("INCREMENT BY", &sequence.increment);
    line("MINVALUE", &sequence.min_value);
    line("MAXVALUE", &sequence.max_value);
    lines.push(format!("    {}CYCLE", if sequence.cycle { "" } else { "NO " }));
    lines.push(";".into());
    if let Some(value) = &sequence.last_value {
        lines.push(format!("SELECT setval('{}', {value});", sequence.name));
    }
    lines.join("\n")
}

/// The statements of a script that drop or empty something. The user agrees to these.
pub fn destructive_statements(sql: &str, database_type: DatabaseType) -> Vec<DestructiveStatement> {
    let drop = Regex::new(
        r"(?i)^DROP\s+(?:TEMPORARY\s+)?(MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|EVENT\s+TRIGGER|USER\s+MAPPING|OWNED\s+BY|[A-Z_]+)\b",
    )
    .expect("a valid pattern");
    let clause =
        Regex::new(r"(?i)\bDROP\s+(COLUMN|CONSTRAINT|INDEX|KEY|PRIMARY\s+KEY|FOREIGN\s+KEY|PARTITION|DEFAULT)\b")
            .expect("a valid pattern");
    let mut found = Vec::new();
    for statement in crate::sql::split_sql_statements_for_database(sql, database_type) {
        let statement = statement.trim().trim_end_matches(';').trim_end().to_owned();
        let bare = without_quoted(&statement);
        let bare = bare.trim();
        let mut add = |action, object_type: &str| {
            let object_type = object_type.to_uppercase();
            found.push(DestructiveStatement { action, object_type, statement: statement.clone() });
        };
        let word = bare.split_whitespace().next().unwrap_or_default().to_uppercase();
        match word.as_str() {
            "DROP" => {
                if let Some(kind) = drop.captures(bare) {
                    add("drop", &kind[1]);
                }
            }
            "TRUNCATE" => add("truncate", "TABLE"),
            "ALTER" => {
                for kind in clause.captures_iter(bare) {
                    add("drop", &kind[1]);
                }
            }
            _ => {}
        }
    }
    found
}

/// A statement with its comments, strings and quoted names blanked out.
fn without_quoted(sql: &str) -> String {
    let mut text = String::with_capacity(sql.len());
    let mut chars = sql.chars().peekable();
    while let Some(char) = chars.next() {
        let closing = match char {
            '\'' | '"' | '`' => char,
            '[' => ']',
            '#' => '\n',
            '-' if chars.peek() == Some(&'-') => '\n',
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut last = ' ';
                for next in chars.by_ref() {
                    if last == '*' && next == '/' {
                        break;
                    }
                    last = next;
                }
                text.push(' ');
                continue;
            }
            _ => {
                text.push(char);
                continue;
            }
        };
        text.push(' ');
        while let Some(next) = chars.next() {
            if next != closing {
                continue;
            }
            // A doubled quote stands for itself.
            if closing != '\n' && chars.peek() == Some(&closing) {
                chars.next();
                continue;
            }
            break;
        }
        text.push(' ');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn table(name: &str, kind: &str) -> TableInfo {
        serde_json::from_value(json!({"name": name, "table_type": kind})).unwrap()
    }

    fn names(tables: &[TableInfo]) -> Vec<&str> {
        tables.iter().map(|table| table.name.as_str()).collect()
    }

    #[test]
    fn rules_choose_the_tables() {
        assert_eq!(split_rules(r"^im_, a{1,2}$,[,]x,(a,b)\,c"), ["^im_", " a{1,2}$", "[,]x", r"(a,b)\,c"]);
        let tables = || ["user_a", "user_log", "im_x", "other"].map(|name| table(name, "BASE TABLE")).to_vec();
        let mut options = SchemaCompareOptions {
            table_include_pattern: "^user_\n^im_".into(),
            table_exclude_pattern: "log$, ^im_".into(),
            ..Default::default()
        };
        let kept = |options: &SchemaCompareOptions| compared_tables(tables(), tables(), options).unwrap().0;
        assert_eq!(names(&kept(&options)), ["user_a"]);
        options.include_wins = true;
        assert_eq!(names(&kept(&options)), ["user_a", "user_log", "im_x"]);
        options.table_exclude_pattern = "(".into();
        assert!(compared_tables(tables(), tables(), &options)
            .unwrap_err()
            .starts_with("Invalid exclude table name regex"));
    }

    #[test]
    fn selected_tables_have_one_target_each() {
        let mapping = |source: &str, target: &str| SchemaDiffTableMapping {
            source_table: source.into(),
            target_table: target.into(),
        };
        let pairs = |mappings: &[SchemaDiffTableMapping], ignore_case| {
            let found = match_tables(&["a", "b", "C"], &["a", "b2", "c"], mappings, ignore_case);
            found.into_iter().map(|pair| (pair.source_table, pair.target_table)).collect::<Vec<_>>()
        };
        let pair = |source: &str, target: &str| (source.to_owned(), target.to_owned());
        assert_eq!(pairs(&[], false), [pair("a", "a")]);
        assert_eq!(pairs(&[mapping("b", "b2")], true), [pair("a", "a"), pair("b", "b2"), pair("C", "c")]);
        assert_eq!(pairs(&[mapping("b", "a")], false), [pair("b", "a")], "a target that was given away is taken");

        let options = SchemaCompareOptions {
            selected_tables: Some(vec!["b".into()]),
            table_mappings: vec![mapping("b", "b2")],
            ..Default::default()
        };
        let tables = |names: &[&str]| names.iter().map(|name| table(name, "TABLE")).collect();
        let (source, target) = compared_tables(tables(&["a", "b"]), tables(&["a", "b", "b2"]), &options).unwrap();
        assert_eq!((names(&source), names(&target)), (vec!["b"], vec!["b2"]));
    }

    fn comparison(diffs: serde_json::Value) -> SchemaComparison {
        let result: SchemaDiffPreparation = serde_json::from_value(json!({"diffs": diffs, "syncSql": ""})).unwrap();
        let objects = compared_objects(&result, |_| String::new());
        let at = CompareEndpoint { connection_id: String::new(), database: "db".into(), schema: "public".into() };
        SchemaComparison {
            request: SchemaCompareRequest { source: at.clone(), target: at, options: Default::default() },
            source_type: DatabaseType::Postgres,
            target_type: DatabaseType::Postgres,
            target_version: None,
            result,
            objects,
        }
    }

    fn column(name: &str) -> serde_json::Value {
        json!({"name": name, "data_type": "integer", "is_nullable": true, "is_primary_key": false})
    }

    fn changed() -> SchemaComparison {
        let index = json!({"name": "i", "columns": ["new"], "is_unique": false, "is_primary": false});
        comparison(json!([
            {"type": "modified", "name": "t",
             "columns": [{"type": "added", "name": "new", "source": column("new")},
                         {"type": "added", "name": "newer", "source": column("newer"), "addPosition": {"after": "new"}},
                         {"type": "removed", "name": "old", "target": column("old")}],
             "indexes": [{"type": "added", "name": "i", "source": index}]},
            {"type": "removed", "name": "gone"}
        ]))
    }

    fn selected(comparison: &SchemaComparison) -> Vec<&str> {
        comparison.objects().iter().filter(|object| object.selected).map(|object| object.name.as_str()).collect()
    }

    #[test]
    fn a_table_is_not_dropped_unless_the_user_says_so() {
        let mut comparison = changed();
        assert_eq!(selected(&comparison), ["t", "new", "newer", "old", "i"]);
        assert!(!comparison.plan(false, &Default::default()).sql.contains("DROP TABLE"));
        let gone = comparison.objects().iter().find(|object| object.name == "gone").unwrap().id;
        comparison.select(&[gone], true).unwrap();
        assert!(comparison.plan(false, &Default::default()).sql.contains("DROP TABLE"));
        assert!(comparison.select(&[99], true).is_err());
    }

    #[test]
    fn what_needs_a_column_goes_with_it() {
        let mut comparison = changed();
        let id = |comparison: &SchemaComparison, name: &str| {
            comparison.objects().iter().find(|object| object.name == name).unwrap().id
        };
        let new = id(&comparison, "new");
        comparison.select(&[new], false).unwrap();
        assert_eq!(selected(&comparison), ["old"], "the next column and the index need it");
        let index = id(&comparison, "i");
        comparison.select(&[index], true).unwrap();
        assert_eq!(selected(&comparison), ["new", "old", "i"]);
        let table = id(&comparison, "t");
        comparison.select(&[table], true).unwrap();
        assert_eq!(selected(&comparison), ["t", "new", "newer", "old", "i"]);
        comparison.select(&[table], false).unwrap();
        assert!(selected(&comparison).is_empty());
        assert_eq!(comparison.plan(false, &Default::default()).sql, "");
    }

    #[test]
    fn the_script_of_one_object_does_not_depend_on_the_selection() {
        let mut comparison = changed();
        comparison.select(&[0], false).unwrap();
        let old = comparison.objects().iter().find(|object| object.name == "old").unwrap().id;
        let sql = comparison.plan_object(old, &Default::default()).unwrap().sql;
        assert!(sql.contains("DROP COLUMN") && !sql.contains("newer"), "{sql}");
        assert!(comparison.plan_object(0, &Default::default()).unwrap().sql.contains("newer"));
    }

    #[test]
    fn finds_what_a_script_takes_away() {
        let sql = "ALTER TABLE a ADD COLUMN \"DROP COLUMN x\" int;\n-- DROP TABLE no\nDROP MATERIALIZED VIEW m;\n\
                   ALTER TABLE a DROP COLUMN b, DROP CONSTRAINT c;\nTRUNCATE a;\nSELECT 'DROP TABLE a';";
        let found = destructive_statements(sql, DatabaseType::Postgres);
        let kinds: Vec<_> = found.iter().map(|found| (found.action, found.object_type.as_str())).collect();
        assert_eq!(
            kinds,
            [("drop", "MATERIALIZED VIEW"), ("drop", "COLUMN"), ("drop", "CONSTRAINT"), ("truncate", "TABLE")]
        );
    }

    #[test]
    fn routines_are_compared_within_a_family() {
        assert!(compares_routines(DatabaseType::Postgres, DatabaseType::Kingbase));
        assert!(!compares_routines(DatabaseType::Postgres, DatabaseType::Mysql));
        assert!(!compares_routines(DatabaseType::Oracle, DatabaseType::Oracle), "these have a deployment of their own");
        assert!(!deploys_routines(DatabaseType::Mysql));
    }
}
