//! Changing the structure of a table: what it has now as the drafts of
//! `TableStructureEditor.vue`, and the statements that turn it into what was drafted.
//!
//! `dbx-core` makes the statements. How a column becomes a draft follows
//! `tableStructureEditorState.ts`; change both sides together. PostgreSQL, MySQL,
//! SQLite, DuckDB, Oracle, Dameng, KingbaseES, SQL Server and ClickHouse.

use std::collections::HashSet;
use std::time::Instant;

use dbx_core::connection::AppState;
use dbx_core::db::{ColumnInfo, ForeignKeyInfo, IndexInfo, MetadataIdentityMode, MetadataReadOptions, TriggerInfo};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::execute_statements_with_transaction_option;
use dbx_core::schema::{
    get_columns_core, get_table_comment_core, get_table_ddl_core, get_table_owner_core, list_data_types_core,
    list_foreign_keys_core, list_indexes_core, list_invalid_indexes_core, list_tables_core, list_triggers_core,
    list_triggers_core_with_options, table_partition_status_core,
};
use dbx_core::table_structure_sql::{
    ColumnExtra, ColumnIdentity, CreateTableDialectOptions, EditableStructureColumn, EditableStructureForeignKey,
    EditableStructureIndex, EditableStructureTrigger, MysqlTableCharsetChange, TableStructureSqlOptions,
    TableStructureSqlResult, apply_sqlite_table_structure_change, build_create_table_sql_with_dialect_options,
    build_table_structure_change_sql_plan, preview_sqlite_table_structure_change,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::history::record_structure;
use crate::session::{Session, Target, configured};
use crate::table_structure_agents as agents;
use crate::table_structure_mssql as mssql;
use crate::table_structure_mysql::{self as mysql, MysqlOptions, MysqlTable};
use crate::table_structure_rules;
use crate::tree::{ObjectRequest, query_schema_of, statement_schema};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Structure {
    columns: Vec<EditableStructureColumn>,
    indexes: Vec<EditableStructureIndex>,
    foreign_keys: Vec<EditableStructureForeignKey>,
    /// Those that can be changed, as drafts of the core whose original is all that was told:
    /// the web client's code of Oracle compares it with what the server says.
    triggers: Vec<Value>,
    comment: String,
    owner: Option<String>,
    types: Vec<DataType>,
    /// The table is a parent of partitions, or nobody could tell.
    partitioned: bool,
    foreign: bool,
    /// Comes back with the drafts.
    #[serde(skip_serializing_if = "Option::is_none")]
    mysql: Option<MysqlTable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<MysqlOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    choices: Option<mysql::Choices>,
}

/// A type a column can have.
#[derive(Serialize)]
struct DataType {
    name: String,
    /// The length it starts with, which may be none. A type without this takes none.
    length: Option<&'static str>,
}

/// What a table shall be, next to what it was.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Draft {
    #[serde(flatten)]
    pub(crate) object: ObjectRequest,
    columns: Vec<EditableStructureColumn>,
    indexes: Vec<EditableStructureIndex>,
    foreign_keys: Vec<EditableStructureForeignKey>,
    #[serde(default)]
    triggers: Vec<EditableStructureTrigger>,
    comment: String,
    original_comment: String,
    partitioned: bool,
    foreign: bool,
    #[serde(default)]
    mysql: Option<MysqlTable>,
    #[serde(default)]
    options: Option<MysqlOptions>,
    /// There is no such table yet.
    #[serde(default)]
    pub(crate) creating: bool,
}

/// The statements that make a change, and what is wrong with it.
#[derive(Serialize)]
pub(crate) struct Plan {
    statements: Vec<String>,
    warnings: Vec<String>,
    /// SQLite rebuilds the table, from the drafts and only while it is as it was.
    #[serde(skip_serializing_if = "Option::is_none")]
    rebuilds: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct AlterTableRequest {
    #[serde(flatten)]
    object: ObjectRequest,
    /// The statements of the plan the user has seen.
    statements: Vec<String>,
    /// What to rebuild the table from, and `rebuilds` of the plan.
    #[serde(default)]
    draft: Option<Draft>,
    #[serde(default)]
    rebuilds: Option<String>,
}

fn changes(database_type: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(database_type, Postgres | Mysql | Sqlite | Oracle | Dameng | Kingbase | SqlServer | ClickHouse | DuckDb)
        || table_structure_rules::of(database_type).is_some()
}

impl Session {
    pub(crate) fn table_structure(&self, request: ObjectRequest) -> Result<Structure, String> {
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let database_type = table_structure_rules::followed(&config);
            if !changes(database_type) {
                return Err("The structure of tables of this database cannot be changed here".into());
            }
            let schema = query_schema_of(&config, &target);
            let (id, database) = (&target.connection_id, &target.database);
            let columns = get_columns_core(&state, id, database, &schema, &name).await?;
            let rules = table_structure_rules::of(database_type);
            // Not every database of the rules has these to ask for.
            let indexes = match rules.is_none_or(|rules| rules.indexes) {
                true => list_indexes_core(&state, id, database, &schema, &name).await?,
                false => Vec::new(),
            };
            let foreign_keys = match rules.is_none_or(|rules| rules.foreign_keys) {
                true => list_foreign_keys_core(&state, id, database, &schema, &name).await?,
                false => Vec::new(),
            };
            let comment = match get_table_comment_core(&state, id, database, &schema, &name).await {
                Err(_) if matches!(database_type, DatabaseType::Sqlite | DatabaseType::DuckDb) => None, // they have none
                // They have no lookup of their own; the web client takes the one of the table list.
                Err(_) if database_type == DatabaseType::ClickHouse || rules.is_some() => {
                    let tables =
                        list_tables_core(&state, id, database, &schema, Some(&name), None, None, None, None).await?;
                    tables.into_iter().find(|table| table.name == name).and_then(|table| table.comment)
                }
                comment => comment?,
            };
            let owner = get_table_owner_core(&state, id, database, &schema, &name).await.ok().flatten();
            // Without its own list the server still takes the types everyone has.
            let types = list_data_types_core(&state, id, database).await.unwrap_or_default();
            let mut structure = Structure {
                columns: Vec::with_capacity(columns.len()),
                indexes: indexes.into_iter().map(index_draft).collect::<Result<_, _>>()?,
                foreign_keys: foreign_key_drafts(foreign_keys)?,
                triggers: Vec::new(),
                comment: comment.unwrap_or_default(),
                owner,
                types: data_types(database_type, types),
                partitioned: false,
                foreign: false,
                mysql: None,
                options: None,
                choices: None,
            };
            for (position, column) in columns.into_iter().enumerate() {
                structure.columns.push(column_draft(database_type, position, column)?);
            }
            if database_type == DatabaseType::Mysql {
                let triggers = list_triggers_core(&state, id, database, &schema, &name).await?;
                structure.triggers = triggers.into_iter().map(trigger_draft).collect();
                let table = MysqlTable::read(&state, &target, &schema, &name).await;
                structure.options = Some(table.options());
                structure.choices = Some(mysql::Choices::read(&state, &target).await);
                structure.mysql = Some(table);
            } else if database_type == DatabaseType::SqlServer {
                let triggers = list_triggers_core(&state, id, database, &schema, &name).await?;
                structure.triggers = triggers.into_iter().map(trigger_draft).collect();
            } else if database_type == DatabaseType::Oracle {
                // What the web client's code compares a trigger with tells who it is exactly.
                let exact = MetadataReadOptions { identity_mode: Some(MetadataIdentityMode::Exact), catalog: None };
                let triggers = list_triggers_core_with_options(&state, id, database, &schema, &name, &exact).await?;
                structure.triggers = triggers.into_iter().map(trigger_draft).collect();
            } else if database_type == DatabaseType::Postgres {
                let status = table_partition_status_core(&state, id, database, &schema, &name).await.ok();
                structure.partitioned = status.as_ref().is_none_or(|status| status.is_partitioned_parent);
                structure.foreign = status.is_some_and(|status| status.is_foreign);
            }
            Ok(structure)
        })
    }

    /// A table without anything in it yet, and what there is to choose from for it.
    pub(crate) fn new_table_structure(&self, target: Target) -> Result<Structure, String> {
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let types = list_data_types_core(&state, &target.connection_id, &target.database).await.unwrap_or_default();
            let database_type = table_structure_rules::followed(&config);
            let mysql = database_type == DatabaseType::Mysql;
            let table = mysql.then(MysqlTable::default);
            Ok(Structure {
                columns: Vec::new(),
                indexes: Vec::new(),
                foreign_keys: Vec::new(),
                triggers: Vec::new(),
                comment: String::new(),
                owner: None,
                types: data_types(database_type, types),
                partitioned: false,
                foreign: false,
                options: table.as_ref().map(MysqlTable::options),
                choices: if mysql { Some(mysql::Choices::read(&state, &target).await) } else { None },
                mysql: table,
            })
        })
    }

    /// The statements that make the change, or what is wrong with it.
    pub(crate) fn plan_table_change(&self, draft: Draft) -> Result<Plan, String> {
        self.run(move |state| async move {
            let target = draft.object.target.clone();
            let config = configured(&state, &target.connection_id).await?;
            if draft.creating {
                let quote = identifier_quote(&state, &config, &target).await?;
                let plan = creation(&config, draft, quote)?;
                return Ok(Plan { statements: plan.statements, warnings: plan.warnings, rebuilds: None });
            }
            if config.db_type == DatabaseType::Sqlite && changes_type(&draft.columns) {
                let options = change_options(&config, draft)?;
                let (id, database) = (&target.connection_id, &target.database);
                let plan = preview_sqlite_table_structure_change(&state, id, database, options).await?;
                return Ok(Plan {
                    statements: plan.statements,
                    warnings: plan.warnings,
                    rebuilds: Some(plan.schema_revision),
                });
            }
            let after = match (&draft.mysql, &draft.options) {
                (Some(table), Some(options)) => Some((table.clone(), options.clone(), draft.columns.clone())),
                _ => None,
            };
            let name = draft.object.name.clone();
            let mut options = change_options(&config, draft)?;
            options.identifier_quote = identifier_quote(&state, &config, &target).await?;
            let mut more = Plan { statements: Vec::new(), warnings: Vec::new(), rebuilds: None };
            if let Some((table, changed, columns)) = after {
                let made = table.option_statements(&options, &target.database, &changed, &columns);
                (more.statements, more.warnings) = made?;
            }
            let mut starrocks = None;
            if table_structure_rules::followed(&config) == DatabaseType::StarRocks {
                let (id, database) = (&target.connection_id, &target.database);
                let schema = query_schema_of(&config, &target);
                let ddl = get_table_ddl_core(&state, id, database, &schema, &name, None).await?;
                let server =
                    state.connection_database_info(id, Some(database)).await.ok().flatten().unwrap_or_default();
                let version = server.product_version.unwrap_or_default();
                starrocks = Some(table_structure_rules::starrocks_table(&ddl, &version)?);
            }
            let mut plan = build_table_structure_change_sql_plan(options, starrocks).sql;
            if config.db_type == DatabaseType::Dameng {
                let schema = query_schema_of(&config, &target);
                agents::name_dropped_key(&state, &target, &schema, &name, &mut plan.statements).await?;
            }
            plan.statements.append(&mut more.statements);
            plan.warnings.append(&mut more.warnings);
            Ok(Plan { statements: plan.statements, warnings: plan.warnings, rebuilds: None })
        })
    }

    /// Run the statements of a plan. The user has answered the questions about them.
    pub(crate) fn alter_table(&self, request: AlterTableRequest) -> Result<(), String> {
        let AlterTableRequest { object, statements, draft, rebuilds } = request;
        self.run(move |state| async move {
            let target = &object.target;
            let config = configured(&state, &target.connection_id).await?;
            let schema = query_schema_of(&config, target);
            refuse_invalid_indexes(&state, target, &schema, &object.name, &statements).await?;
            let started = Instant::now();
            // Not one transaction: an index that is built concurrently cannot be in one.
            let (id, database) = (&target.connection_id, &target.database);
            let result = if let (Some(draft), Some(revision)) = (draft, rebuilds) {
                let options = change_options(&config, draft)?;
                apply_sqlite_table_structure_change(&state, id, database, options, &revision).await
            } else {
                let schema = Some(schema.as_str());
                execute_statements_with_transaction_option(&state, id, database, &statements, schema, false, None).await
            };
            let result = result.map(|result| result.affected_rows);
            record_structure(&state, target, object.name.clone(), statements.join("\n"), started, result.clone()).await;
            result.map(|_| ())
        })
    }
}

/// A database of KingbaseES can be one that takes MySQL's quotes, and then only those.
async fn identifier_quote(
    state: &AppState,
    config: &ConnectionConfig,
    target: &Target,
) -> Result<Option<String>, String> {
    if config.db_type != DatabaseType::Kingbase {
        return Ok(None);
    }
    state.connection_identifier_quote(&target.connection_id, Some(&target.database)).await
}

/// The statements that make a new table.
fn creation(
    config: &ConnectionConfig,
    mut draft: Draft,
    quote: Option<String>,
) -> Result<TableStructureSqlResult, String> {
    draft.object.name = draft.object.name.trim().into();
    if draft.object.name.is_empty() {
        return Ok(TableStructureSqlResult { statements: Vec::new(), warnings: vec!["Table name is required".into()] });
    }
    let filled = |text: &str| Some(text.trim().to_string()).filter(|text| !text.is_empty());
    let charset = draft.options.as_ref().and_then(|options| {
        let charset = filled(&options.charset)?;
        Some(MysqlTableCharsetChange { charset, collation: filled(&options.collation) })
    });
    let dialect = CreateTableDialectOptions { mysql_table_charset: charset, ..Default::default() };
    let mut options = change_options(config, draft)?;
    options.identifier_quote = quote;
    Ok(build_create_table_sql_with_dialect_options(options, None, dialect))
}

/// What `dbx-core` makes the statements from.
pub(crate) fn change_options(config: &ConnectionConfig, draft: Draft) -> Result<TableStructureSqlOptions, String> {
    let (mut columns, mut indexes) = (draft.columns, draft.indexes);
    if let Some(table) = &draft.mysql {
        table.keep_directions(&mut indexes);
        columns.iter_mut().for_each(mysql::leave_computed);
    }
    for column in &mut columns {
        // A name that was typed ends where its last letter does.
        if column.original.as_ref().is_none_or(|original| original.name != column.name) {
            column.name.truncate(column.name.trim_end().len());
        }
    }
    let kept = |column: &&EditableStructureColumn| column.is_primary_key && !column.marked_for_drop;
    let keys: Vec<_> = columns.iter().filter(kept).map(|column| column.name.clone()).collect();
    let original_key = indexes.iter().find(|index| index.is_primary).map(|index| index.columns.clone());
    let keys = key_order(&columns, keys, original_key);
    let engine =
        draft.mysql.as_ref().zip(draft.options.as_ref()).and_then(|(table, options)| table.new_engine(options));
    serde_json::from_value(json!({
        "databaseType": table_structure_rules::followed(config),
        "driverProfile": config.driver_profile,
        "schema": statement_schema(config, &draft.object.target),
        "tableName": draft.object.name,
        "columns": columns,
        "indexes": indexes,
        "foreignKeys": draft.foreign_keys,
        "triggers": draft.triggers,
        "tableComment": draft.comment,
        "originalTableComment": draft.original_comment,
        "tableCollation": draft.mysql.as_ref().and_then(|table| table.collation.clone()),
        "mysqlEngine": engine,
        "originalMysqlEngine": draft.mysql.map(|table| table.engine).filter(|engine| !engine.is_empty()),
        "partitioned": draft.partitioned,
        "foreignTable": draft.foreign,
        "primaryKeyColumns": Some(keys).filter(|keys| !keys.is_empty()),
    }))
    .map_err(|error| error.to_string())
}

/// SQLite can rename a column, but to give it another type it needs another table.
fn changes_type(columns: &[EditableStructureColumn]) -> bool {
    let changed = |column: &EditableStructureColumn| {
        !column.marked_for_drop
            && column.original.as_ref().is_some_and(|original| original.data_type != column.data_type)
    };
    columns.iter().any(changed)
}

fn trigger_draft(trigger: TriggerInfo) -> Value {
    json!({
        "id": format!("existing:{}", trigger.name),
        "name": trigger.name,
        "timing": trigger.timing,
        "event": trigger.event,
        "statement": trigger.statement,
        "enabled": trigger.enabled,
        "original": trigger,
    })
}

/// An index whose concurrent build was stopped is left behind, invalid, and has the name
/// the new one is to have.
async fn refuse_invalid_indexes(
    state: &AppState,
    target: &Target,
    schema: &str,
    table: &str,
    statements: &[String],
) -> Result<(), String> {
    let concurrent: Vec<_> = statements.iter().filter(|statement| statement.contains("CONCURRENTLY")).collect();
    if concurrent.is_empty() {
        return Ok(());
    }
    let (id, database) = (&target.connection_id, &target.database);
    let mut invalid = list_invalid_indexes_core(state, id, database, schema, table).await.unwrap_or_default();
    invalid.retain(|name| {
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        concurrent.iter().any(|statement| statement.contains(&quoted))
    });
    if invalid.is_empty() {
        return Ok(());
    }
    Err(format!(
        "Save blocked: an INVALID index (left behind by a cancelled concurrent build) already exists with the same name: {}. Drop it first.",
        invalid.join(", ")
    ))
}

/// The columns of the key: those it had in the order it had them, then the new ones.
fn key_order(columns: &[EditableStructureColumn], keys: Vec<String>, original: Option<Vec<String>>) -> Vec<String> {
    let mut ordered: Vec<String> = original
        .unwrap_or_default()
        .iter()
        .filter_map(|name| {
            let column = columns.iter().find(|column| column.original.as_ref().is_some_and(|was| &was.name == name))?;
            keys.contains(&column.name).then(|| column.name.clone())
        })
        .collect();
    let added: Vec<_> = keys.into_iter().filter(|name| !ordered.contains(name)).collect();
    ordered.extend(added);
    ordered
}

fn column_draft(
    database_type: DatabaseType,
    position: usize,
    mut column: ColumnInfo,
) -> Result<EditableStructureColumn, String> {
    let extra = if database_type == DatabaseType::Mysql {
        mysql::as_drafted(&mut column);
        mysql::column_extra(column.extra.as_deref())
    } else if database_type == DatabaseType::Sqlite {
        let extra = column.extra.as_deref().unwrap_or_default().to_lowercase();
        let counts = extra.contains("auto_increment") || extra.contains("autoincrement");
        ColumnExtra { auto_increment: Some(counts), ..Default::default() }
    } else if database_type == DatabaseType::SqlServer {
        mssql::read_column(&mut column)
    } else if database_type == DatabaseType::ClickHouse {
        ColumnExtra::default() // its types and defaults are what they say
    } else if matches!(database_type, DatabaseType::Oracle | DatabaseType::Dameng) {
        agents::counted(column.extra.as_deref())
    } else if database_type == DatabaseType::Kingbase {
        match identity(column.extra.as_deref()) {
            None => agents::counted(column.extra.as_deref()),
            identity => ColumnExtra { identity, ..Default::default() },
        }
    } else {
        column.column_default =
            column.column_default.map(|default| without_text_cast(&default, &column.data_type).to_string());
        ColumnExtra { identity: identity(column.extra.as_deref()), ..Default::default() }
    };
    if matches!(
        database_type,
        DatabaseType::Oracle | DatabaseType::Dameng | DatabaseType::Kingbase | DatabaseType::SqlServer
    ) || table_structure_rules::of(database_type).is_some()
    {
        column.data_type = agents::whole_type(database_type, &column); // also what a change is told from
    }
    Ok(EditableStructureColumn {
        id: format!("existing:{}", column.name),
        name: column.name.clone(),
        data_type: column.data_type.clone(),
        is_nullable: column.is_nullable,
        default_value: column.column_default.clone().unwrap_or_default(),
        comment: column.comment.clone().unwrap_or_default(),
        is_primary_key: column.is_primary_key,
        extra: Some(extra),
        original: Some(converted(&column)?),
        original_position: Some(position),
        marked_for_drop: false,
        character_set: column.character_set.unwrap_or_default(),
        collation: column.collation.unwrap_or_default(),
    })
}

/// One draft for each key: a key of several columns comes as a row for each of them.
fn foreign_key_drafts(rows: Vec<ForeignKeyInfo>) -> Result<Vec<EditableStructureForeignKey>, String> {
    let mut keys: Vec<ForeignKeyInfo> = Vec::new();
    for row in rows {
        let same = |key: &&mut ForeignKeyInfo| {
            key.name == row.name && key.ref_schema == row.ref_schema && key.ref_table == row.ref_table
        };
        match keys.iter_mut().find(same) {
            Some(key) => {
                key.column = format!("{}, {}", key.column, row.column);
                key.ref_column = format!("{}, {}", key.ref_column, row.ref_column);
            }
            None => keys.push(row),
        }
    }
    let draft = |(place, key): (usize, ForeignKeyInfo)| {
        Ok(EditableStructureForeignKey {
            id: format!("existing:{}:{place}", key.name),
            original: Some(converted(&key)?),
            name: key.name,
            column: key.column,
            ref_schema: key.ref_schema.unwrap_or_default(),
            ref_table: key.ref_table,
            ref_column: key.ref_column,
            on_update: key.on_update.unwrap_or_default(),
            on_delete: key.on_delete.unwrap_or_default(),
            marked_for_drop: false,
        })
    };
    keys.into_iter().enumerate().map(draft).collect()
}

fn index_draft(index: IndexInfo) -> Result<EditableStructureIndex, String> {
    Ok(EditableStructureIndex {
        id: format!("existing:{}", index.name),
        original: Some(converted(&index)?),
        name: index.name,
        columns: index.columns,
        is_unique: index.is_unique,
        is_primary: index.is_primary,
        filter: index.filter.unwrap_or_default(),
        index_type: index.index_type.unwrap_or_default().trim().to_uppercase(),
        included_columns: index.included_columns.unwrap_or_default(),
        key_directions: None,
        mysql_order_context: None,
        column_opclasses: index.column_opclasses,
        comment: index.comment.unwrap_or_default(),
        concurrently: false,
        oracle_original_missing: false,
        marked_for_drop: false,
    })
}

/// The builder has types of its own for what is known of a table, with the same fields.
fn converted<T: Serialize, U: for<'a> Deserialize<'a>>(value: &T) -> Result<U, String> {
    serde_json::to_value(value).and_then(serde_json::from_value).map_err(|error| error.to_string())
}

/// `'x'::character varying` is what the server makes of `'x'`.
fn without_text_cast<'a>(default: &'a str, data_type: &str) -> &'a str {
    const TEXTUAL: &str = r"(?:character varying|character|varchar|char|text|bpchar|name|jsonb?|xml|bytea|uuid)";
    let matches = |pattern: String| Regex::new(&pattern).expect("the pattern is constant");
    if !matches(format!(r"(?i)^{TEXTUAL}(?:\s*\(.*)?$")).is_match(data_type.trim()) {
        return default;
    }
    matches(format!(r"(?i)^('(?:''|[^'])*')::\s*{TEXTUAL}(?:\s*\(\s*\d+\s*\))?$"))
        .captures(default.trim())
        .and_then(|found| found.get(1))
        .map_or(default, |literal| literal.as_str())
}

fn identity(extra: Option<&str>) -> Option<ColumnIdentity> {
    let extra = extra?.to_lowercase();
    let pattern = |pattern| Regex::new(pattern).expect("the pattern is constant");
    let kind = pattern(r"generated\s+(by\s+default|always)\s+as\s+identity").captures(&extra)?;
    let generation = if &kind[1] == "always" { "ALWAYS" } else { "BY DEFAULT" };
    let sequence = pattern(r"start\s+with\s*(-?\d+)\s+increment\s+by\s*(-?\d+)").captures(&extra);
    let number = |group: usize| sequence.as_ref().and_then(|found| found[group].parse().ok());
    Some(ColumnIdentity {
        generation: Some(generation.into()),
        seed: number(1),
        increment: number(2),
        current_value: None,
    })
}

/// The types everyone has, in the order of the web client.
const COMMON_TYPES: &[&str] = &[
    "smallint",
    "int2",
    "integer",
    "int",
    "int4",
    "bigint",
    "int8",
    "smallserial",
    "serial",
    "bigserial",
    "decimal",
    "numeric",
    "real",
    "float",
    "float4",
    "double precision",
    "float8",
    "money",
    "boolean",
    "bool",
    "char",
    "character",
    "varchar",
    "character varying",
    "text",
    "bytea",
    "date",
    "time",
    "time without time zone",
    "time with time zone",
    "timetz",
    "timestamp",
    "timestamp without time zone",
    "timestamp with time zone",
    "timestamptz",
    "interval",
    "uuid",
    "json",
    "jsonb",
    "xml",
    "bit",
    "bit varying",
    "varbit",
    "tsvector",
    "tsquery",
    "cidr",
    "inet",
    "macaddr",
    "macaddr8",
    "point",
    "line",
    "lseg",
    "box",
    "path",
    "polygon",
    "circle",
    "int4range",
    "int8range",
    "numrange",
    "tsrange",
    "tstzrange",
    "daterange",
    "oid",
];

/// The types that take no length.
const WITHOUT_LENGTH: &[&str] = &[
    "bigint",
    "int8",
    "bigserial",
    "serial8",
    "boolean",
    "bool",
    "box",
    "bytea",
    "cidr",
    "circle",
    "date",
    "double precision",
    "float",
    "float8",
    "inet",
    "integer",
    "int",
    "int4",
    "json",
    "jsonb",
    "line",
    "lseg",
    "macaddr",
    "macaddr8",
    "money",
    "path",
    "pg_lsn",
    "pg_snapshot",
    "point",
    "polygon",
    "real",
    "float4",
    "smallint",
    "int2",
    "smallserial",
    "serial2",
    "serial",
    "serial4",
    "text",
    "tsquery",
    "tsvector",
    "txid_snapshot",
    "uuid",
    "xml",
];

/// The length a column of a type starts with, or none when the type has no length.
type StartingLength = fn(&str) -> Option<&'static str>;

/// The types of the server, and those everyone has after them.
fn data_types(database_type: DatabaseType, listed: Vec<String>) -> Vec<DataType> {
    if database_type == DatabaseType::Mysql {
        let draft = |name: &&str| DataType { name: name.to_string(), length: mysql::starting_length(name) };
        return mysql::TYPES.iter().map(draft).collect();
    }
    if database_type == DatabaseType::Sqlite {
        let names = ["integer", "real", "text", "blob", "numeric"];
        return names.into_iter().map(|name| DataType { name: name.into(), length: Some("") }).collect();
    }
    if let Some(rules) = table_structure_rules::of(database_type) {
        return ruled_types(database_type, rules, listed);
    }
    let own: Option<(&[&str], StartingLength)> = match database_type {
        DatabaseType::DuckDb => Some((DUCKDB_TYPES, duckdb_length)),
        DatabaseType::ClickHouse => Some((CLICKHOUSE_TYPES, |name| Some(if name == "decimal" { "10,0" } else { "" }))),
        DatabaseType::Oracle => Some((agents::ORACLE_TYPES, agents::oracle_length)),
        DatabaseType::Dameng => Some((agents::DAMENG_TYPES, agents::dameng_length)),
        DatabaseType::SqlServer => Some((mssql::TYPES, mssql::starting_length)),
        _ => None,
    };
    if let Some((types, length)) = own {
        let mut seen = HashSet::new();
        let names = listed.into_iter().chain(types.iter().map(|name| name.to_string()));
        return names
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty() && seen.insert(name.to_lowercase()))
            .map(|name| DataType { length: length(&name.to_lowercase()), name })
            .collect();
    }
    let arrays = COMMON_TYPES.iter().filter(|name| !name.ends_with("serial")).map(|name| format!("{name}[]"));
    let common = COMMON_TYPES.iter().map(|name| name.to_string());
    let mut seen = HashSet::new();
    listed
        .into_iter()
        .chain(common)
        .chain(arrays)
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty() && seen.insert(name.to_lowercase()))
        .map(|name| DataType { length: starting_length(&name.to_lowercase()), name })
        .collect()
}

/// The types of the server and then those of the rules, as getDataTypeOptions of the web client.
fn ruled_types(
    database_type: DatabaseType,
    rules: &'static table_structure_rules::Rules,
    listed: Vec<String>,
) -> Vec<DataType> {
    let length = |name: &str| {
        let known = rules.types.iter().find(|(known, _)| known.eq_ignore_ascii_case(name));
        known.map_or(Some(""), |(_, length)| length.as_deref())
    };
    // StarRocks advertises types of MySQL that it does not have.
    let listed = if database_type == DatabaseType::StarRocks { Vec::new() } else { listed };
    let mut seen = HashSet::new();
    listed
        .into_iter()
        .chain(rules.types.iter().map(|(name, _)| name.clone()))
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty() && seen.insert(name.to_lowercase()))
        .map(|name| DataType { length: length(&name), name })
        .collect()
}

/// The types of DuckDB, in the order of the web client.
const DUCKDB_TYPES: &[&str] = &[
    "BOOLEAN",
    "TINYINT",
    "SMALLINT",
    "INTEGER",
    "BIGINT",
    "HUGEINT",
    "UTINYINT",
    "USMALLINT",
    "UINTEGER",
    "UBIGINT",
    "FLOAT",
    "DOUBLE",
    "DECIMAL",
    "VARCHAR",
    "TEXT",
    "BLOB",
    "DATE",
    "TIME",
    "TIMESTAMP",
    "TIMESTAMPTZ",
    "INTERVAL",
    "UUID",
    "JSON",
];

fn duckdb_length(name: &str) -> Option<&'static str> {
    match name {
        "decimal" => Some("10,0"),
        "varchar" => Some("255"),
        _ => None,
    }
}

/// The types of ClickHouse, in the order of the web client.
const CLICKHOUSE_TYPES: &[&str] = &[
    "Int8",
    "Int16",
    "Int32",
    "Int64",
    "Int128",
    "Int256",
    "UInt8",
    "UInt16",
    "UInt32",
    "UInt64",
    "UInt128",
    "UInt256",
    "Float16",
    "Float32",
    "Float64",
    "Decimal",
    "Decimal32",
    "Decimal64",
    "Decimal128",
    "Decimal256",
    "Bool",
    "String",
    "FixedString",
    "Date",
    "Date32",
    "DateTime",
    "DateTime64",
    "UUID",
    "IPv4",
    "IPv6",
    "Enum8",
    "Enum16",
    "Array",
    "Map",
    "Tuple",
    "Nested",
    "Nullable",
    "LowCardinality",
    "SimpleAggregateFunction",
    "AggregateFunction",
    "Point",
    "Ring",
    "Polygon",
    "MultiPolygon",
    "JSON",
];

fn starting_length(name: &str) -> Option<&'static str> {
    if name.ends_with("[]") || WITHOUT_LENGTH.contains(&name) {
        return None;
    }
    Some(match name {
        "decimal" | "numeric" => "10,0",
        "char" | "character" | "bit" => "1",
        "varchar" | "character varying" => "255",
        _ => "",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_column_with_its_length_beside_the_type_starts_unchanged() {
        let column = serde_json::from_value(serde_json::json!({
            "name": "CREATED", "data_type": "TIMESTAMP", "is_nullable": true, "column_default": "SYSTIMESTAMP",
            "is_primary_key": false, "extra": null, "comment": null, "numeric_precision": null, "numeric_scale": 6,
            "character_maximum_length": null,
        }));
        let draft = column_draft(DatabaseType::Dameng, 0, column.unwrap()).unwrap();
        assert_eq!(draft.data_type, "TIMESTAMP(6)");
        assert_eq!(draft.original.unwrap().data_type, draft.data_type);
    }

    #[test]
    fn a_new_table_is_created_with_what_was_drafted() {
        let config: ConnectionConfig = serde_json::from_value(json!({
            "id": "1", "name": "", "db_type": "mysql", "host": "", "port": 3306, "username": "", "password": ""
        }))
        .unwrap();
        let draft = |name: &str| -> Draft {
            serde_json::from_value(json!({
                "connectionId": "1", "database": "shop", "name": name, "kind": "TABLE", "creating": true,
                "columns": [{
                    "id": "new:1", "name": "id", "dataType": "bigint", "isNullable": false, "defaultValue": "", "comment": "",
                    "isPrimaryKey": true, "extra": {"autoIncrement": true}, "markedForDrop": false
                }],
                "indexes": [], "foreignKeys": [], "comment": "all of them", "originalComment": "", "partitioned": false, "foreign": false,
                "mysql": MysqlTable::default(),
                "options": {"engine": "InnoDB", "charset": "utf8mb4", "collation": "", "counter": ""}
            }))
            .unwrap()
        };
        assert_eq!(creation(&config, draft(" "), None).unwrap().warnings, ["Table name is required"]);
        let plan = creation(&config, draft("parts"), None).unwrap();
        let sql = plan.statements.join("\n");
        assert!(plan.warnings.is_empty(), "{:?}", plan.warnings);
        for part in [
            "CREATE TABLE `parts`",
            "`id` bigint AUTO_INCREMENT",
            "PRIMARY KEY (`id`)",
            "ENGINE",
            "utf8mb4",
            "all of them",
        ] {
            assert!(sql.contains(part), "{part} is not in {sql}");
        }
    }

    #[test]
    fn a_text_default_loses_the_cast_the_server_adds() {
        assert_eq!(without_text_cast("'it''s'::character varying", "character varying(40)"), "'it''s'");
        assert_eq!(without_text_cast("'a'::bpchar(3)", "character(3)"), "'a'");
        assert_eq!(without_text_cast("'a'::text || 'b'::text", "text"), "'a'::text || 'b'::text");
        assert_eq!(without_text_cast("'1'::integer", "integer"), "'1'::integer");
    }

    #[test]
    fn an_identity_is_read_from_what_the_catalog_says() {
        let found = identity(Some("GENERATED BY DEFAULT AS IDENTITY (START WITH 5 INCREMENT BY 2)")).unwrap();
        assert_eq!((found.generation.as_deref(), found.seed, found.increment), (Some("BY DEFAULT"), Some(5), Some(2)));
        assert_eq!(identity(Some("generated always as identity")).unwrap().generation.as_deref(), Some("ALWAYS"));
        assert!(identity(Some("generated always as (a + 1) stored")).is_none());
        assert!(identity(None).is_none());
    }

    #[test]
    fn a_type_is_listed_once_and_knows_its_length() {
        let types = data_types(DatabaseType::Postgres, vec!["integer".into(), "Mood".into()]);
        let length = |name: &str| types.iter().find(|entry| entry.name == name).map(|entry| entry.length);
        assert_eq!(types.iter().filter(|entry| entry.name == "integer").count(), 1);
        assert_eq!(length("integer"), Some(None));
        assert_eq!(length("Mood"), Some(Some("")));
        assert_eq!(length("varchar"), Some(Some("255")));
        assert_eq!(length("varchar[]"), Some(None));
        assert_eq!(length("serial[]"), None);
    }
}
