mod agent_skill;

use std::{env, path::PathBuf, process::ExitCode, sync::Arc};

use dbx_core::{
    models::connection::{ConnectionConfig, DatabaseType},
    production_safety::{
        is_production_database, mongo_pipeline_targets_production_database, targets_production_database,
    },
    sql_risk::{classify_sql_risk_for_database, SqlRisk},
    storage::{McpGlobalPolicy, Storage},
    types::{ColumnInfo, QueryMessage, QueryResult, TableInfo},
};
use dbx_mcp::{
    backend::{DocsSnapshotOptions, DBX_NOT_RUNNING_MESSAGE},
    mongo::{self, MongoSafetyError},
    DbxBackend, LocalBackend, WebBackend,
};
use serde::Serialize;
use serde_json::{json, Map, Value};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DIRECT_QUERY_TYPES: &[&str] =
    &["postgres", "redshift", "mysql", "doris", "starrocks", "manticoresearch", "sqlite", "rqlite", "kwdb", "questdb"];
const BRIDGE_REQUIRED_TYPES: &[&str] = &[
    "cloudflare-d1",
    "redis",
    "mongodb",
    "duckdb",
    "clickhouse",
    "sqlserver",
    "oracle",
    "elasticsearch",
    "easysearch",
    "meilisearch",
    "qdrant",
    "milvus",
    "weaviate",
    "chromadb",
    "etcd",
    "dameng",
    "kingbase",
    "highgo",
    "uxdb",
    "vastbase",
    "goldendb",
    "databend",
    "gaussdb",
    "yashandb",
    "databricks",
    "saphana",
    "teradata",
    "vertica",
    "firebird",
    "exasol",
    "opengauss",
    "oceanbase-oracle",
    "gbase",
    "tdengine",
    "iotdb",
    "h2",
    "snowflake",
    "trino",
    "prestosql",
    "hive",
    "spark",
    "db2",
    "informix",
    "iris",
    "neo4j",
    "nebula",
    "cassandra",
    "bigquery",
    "spanner",
    "kylin",
    "ignite",
    "ignite3",
    "sundb",
    "oscar",
    "xugu",
    "jdbc",
    "access",
    "influxdb",
    "zookeeper",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OutputFormat {
    Table,
    Json,
    Csv,
}

#[derive(Debug)]
struct Flags {
    args: Vec<String>,
    format: OutputFormat,
    schema: Option<String>,
    database: Option<String>,
    tables: Vec<String>,
    max_tables: Option<usize>,
    max_rows: Option<usize>,
    timeout_ms: Option<u64>,
    file: Option<PathBuf>,
    out: Option<PathBuf>,
    notes: Option<PathBuf>,
    lang: Option<String>,
    skills_dir: Option<PathBuf>,
    allow_writes: bool,
    allow_dangerous: bool,
    transfer_content: Option<String>,
    transfer_mode: Option<String>,
    transfer_batch_size: Option<usize>,
    transfer_create_table: bool,
    transfer_confirm: bool,
    transfer_skip_target_foreign_key_checks: bool,
    transfer_transaction_per_table: bool,
    force: bool,
    help: bool,
    version: bool,
}

#[derive(Debug)]
struct CliError {
    code: &'static str,
    message: String,
}

impl CliError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// `--notes` names a file explicitly, so a missing one is a typo rather than
/// "no notes yet".
///
/// `load_annotations` deliberately returns `Ok(None)` for a missing file,
/// because the implicit per-connection notes path may legitimately not exist
/// yet. That is the right behaviour there and the wrong behaviour here: without
/// this check, `--notes ./typo.json` produces DBML with every note silently
/// absent and no diagnostic at all, which reads exactly like a database that
/// has no documentation.
fn require_notes_file(path: &std::path::Path) -> Result<(), CliError> {
    if path.exists() {
        return Ok(());
    }
    Err(CliError::new("NOTES_NOT_FOUND", format!("Notes file {} does not exist.", path.display())))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Diagnostics {
    app_data_dir: String,
    db_path: String,
    db_path_exists: bool,
    connections_table_exists: bool,
    connection_row_count: usize,
    load_connections_ok: bool,
    loaded_connection_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    load_connections_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    load_connections_hint: Option<String>,
    bridge_port_file: String,
    bridge_port_file_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridge_url: Option<String>,
    direct_query_types: Vec<&'static str>,
    bridge_required_types: Vec<&'static str>,
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(env::args().skip(1).collect()).await {
        Ok(output) => {
            print!("{output}");
            ExitCode::SUCCESS
        }
        Err((error, json_output)) => {
            if json_output {
                eprintln!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "error": { "code": error.code, "message": error.message } }))
                        .unwrap()
                );
            } else {
                eprintln!("Error [{}]: {}", error.code, error.message);
            }
            ExitCode::FAILURE
        }
    }
}

async fn run(argv: Vec<String>) -> Result<String, (CliError, bool)> {
    // Set aws_lc_rs as the process-level default CryptoProvider to prevent a rustls panic
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();

    let wants_json = argv.iter().any(|arg| arg == "--json");
    let flags = parse_flags(&argv).map_err(|error| (error, wants_json))?;
    let json_output = flags.format == OutputFormat::Json;
    if flags.version {
        return Ok(format!("{VERSION}\n"));
    }
    if flags.args.is_empty() || flags.help || flags.args.first().is_some_and(|arg| arg == "help") {
        return Ok(format!("{}\n", usage()));
    }
    validate_agent_only_flags(&flags).map_err(|error| (error, json_output))?;
    if flags.args[0] == "doctor" {
        ensure_arg_count(&flags.args, 1, "dbx doctor").map_err(|error| (error, json_output))?;
        let diagnostics = diagnostics().await;
        return format_diagnostics(&diagnostics, flags.format).map_err(|error| (error, json_output));
    }
    if flags.args[0] == "capabilities" {
        ensure_arg_count(&flags.args, 1, "dbx capabilities").map_err(|error| (error, json_output))?;
        return format_capabilities(flags.format).map_err(|error| (error, json_output));
    }
    if flags.args[0] == "agent" {
        return agent_skill::run(&flags.args, flags.format, flags.skills_dir.as_deref(), flags.force)
            .map_err(|error| (error, json_output));
    }

    let backend: Arc<dyn DbxBackend> = if let Ok(base_url) = env::var("DBX_WEB_URL") {
        Arc::new(
            WebBackend::new(base_url, env::var("DBX_WEB_PASSWORD").unwrap_or_default())
                .map_err(|message| (CliError::new("CONNECTION_STORE_ERROR", message), json_output))?,
        )
    } else {
        let db_path = dbx_mcp::paths::storage_db_path()
            .map_err(|message| (CliError::new("CONNECTION_STORE_ERROR", message), json_output))?;
        Arc::new(
            LocalBackend::open(&db_path)
                .await
                .map_err(|message| (CliError::new("CONNECTION_STORE_ERROR", message), json_output))?
                .wait_for_writes(),
        )
    };

    let result = run_with_backend(backend.as_ref(), flags).await;
    result.map_err(|error| (error, json_output))
}

async fn run_with_backend(backend: &dyn DbxBackend, flags: Flags) -> Result<String, CliError> {
    let args = &flags.args;
    if args.first().is_some_and(|arg| arg == "connections") && args.get(1).is_some_and(|arg| arg == "list") {
        ensure_arg_count(args, 2, "dbx connections list")?;
        return format_connections(&backend.load_connections().await.map_err(store_error)?, flags.format);
    }
    if args.first().is_some_and(|arg| arg == "schema") && args.get(1).is_some_and(|arg| arg == "list") {
        ensure_arg_count(args, 3, "dbx schema list")?;
        let connection_name = required(args.get(2), "Connection name is required.")?;
        let connection = find_connection(backend, connection_name).await?;
        let database = selected_database(&connection, flags.database.as_deref());
        let schema = flags.schema.as_deref().unwrap_or("");
        let tables = backend.list_tables(&connection, &database, schema).await.map_err(command_error)?;
        return format_tables(connection_name, flags.schema.as_deref(), &tables, flags.format);
    }
    if args.first().is_some_and(|arg| arg == "schema") && args.get(1).is_some_and(|arg| arg == "describe") {
        ensure_arg_count(args, 4, "dbx schema describe")?;
        let connection_name = required(args.get(2), "Connection name is required.")?;
        let table = required(args.get(3), "Table name is required.")?;
        let connection = find_connection(backend, connection_name).await?;
        let database = selected_database(&connection, flags.database.as_deref());
        let schema = flags.schema.as_deref().unwrap_or("");
        let columns = backend.get_columns(&connection, &database, schema, table).await.map_err(command_error)?;
        return format_columns(connection_name, flags.schema.as_deref(), table, &columns, flags.format);
    }
    if args.first().is_some_and(|arg| arg == "query") {
        return run_query(backend, &flags).await;
    }
    if args.first().is_some_and(|arg| arg == "transfer") {
        return run_transfer(backend, &flags).await;
    }
    if args.first().is_some_and(|arg| arg == "context") {
        return run_context(backend, &flags).await;
    }
    if args.first().is_some_and(|arg| arg == "dbml") {
        return run_dbml(backend, &flags).await;
    }
    if args.first().is_some_and(|arg| arg == "docs") {
        return run_docs(backend, &flags).await;
    }
    if args.first().is_some_and(|arg| arg == "open") {
        ensure_arg_count(args, 3, "dbx open")?;
        let connection = required(args.get(1), "Connection name is required.")?;
        let table = required(args.get(2), "Table name is required.")?;
        if flags.format == OutputFormat::Csv {
            return Err(CliError::new("INVALID_OPTION", "CSV format is not supported for dbx open."));
        }
        backend
            .bridge_request(
                "/open-table",
                optional_object([
                    ("connection_name", Some(json!(connection))),
                    ("table", Some(json!(table))),
                    ("schema", flags.schema.clone().map(|value| json!(value))),
                    ("database", flags.database.clone().map(|value| json!(value))),
                ]),
            )
            .await
            .map_err(|message| {
                // Any other error is Desktop's own reply, e.g. an unknown connection.
                if message == DBX_NOT_RUNNING_MESSAGE {
                    CliError::new("DBX_NOT_RUNNING", message)
                } else {
                    command_error(message)
                }
            })?;
        if flags.format == OutputFormat::Json {
            return json_string(&optional_object([
                ("opened", Some(json!(true))),
                ("connection", Some(json!(connection))),
                ("table", Some(json!(table))),
                ("schema", flags.schema.clone().map(|value| json!(value))),
                ("database", flags.database.clone().map(|value| json!(value))),
            ]));
        }
        return Ok(format!("Opened {table} in DBX\n"));
    }
    Err(CliError::new("USAGE", usage()))
}

async fn run_transfer(backend: &dyn DbxBackend, flags: &Flags) -> Result<String, CliError> {
    let args = &flags.args;
    let action = required(args.get(1), "Transfer action is required.")?;
    match action {
        "status" | "cancel" => {
            ensure_arg_count(args, 3, "dbx transfer")?;
            let transfer_id = required(args.get(2), "transfer_id is required.")?;
            let existing = backend.transfer_status(transfer_id).await.map_err(command_error)?.ok_or_else(|| {
                CliError::new("TRANSFER_NOT_FOUND", format!("Transfer \"{transfer_id}\" was not found."))
            })?;
            if action == "cancel" {
                backend.cancel_transfer(transfer_id).await.map_err(command_error)?;
                return format_transfer_value(&json!({ "transfer_id": transfer_id, "cancelled": true }), flags.format);
            }
            return format_transfer_value(&existing, flags.format);
        }
        "preview" | "start" => {}
        _ => {
            return Err(CliError::new("INVALID_ARGUMENT", "Transfer action must be preview, start, status, or cancel."))
        }
    }
    ensure_arg_count(args, 8, "dbx transfer")?;
    let request = build_transfer_request(backend, flags, action == "start").await?;
    if action == "preview" {
        let preview = backend.preview_transfer(request).await.map_err(command_error)?;
        return format_transfer_value(
            &serde_json::to_value(preview).map_err(|error| command_error(error.to_string()))?,
            flags.format,
        );
    }
    if !flags.transfer_confirm {
        return Err(CliError::new(
            "TRANSFER_CONFIRMATION_REQUIRED",
            "Pass --confirm after reviewing dbx transfer preview.",
        ));
    }
    let operation_timeout_secs = flags.timeout_ms.map(|value| value.div_ceil(1000));
    let started = backend
        .start_transfer(request, operation_timeout_secs, flags.transfer_skip_target_foreign_key_checks)
        .await
        .map_err(command_error)?;
    let transfer_id = started
        .get("transferId")
        .or_else(|| started.get("transfer_id"))
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::new("TRANSFER_START_ERROR", "The transfer backend did not return transfer_id."))?
        .to_string();
    let mut last_progress = None;
    loop {
        if let Some(value) = backend.transfer_status(&transfer_id).await.map_err(command_error)? {
            if flags.format != OutputFormat::Json {
                if let Some(progress) = transfer_progress_message(&value) {
                    if last_progress.as_deref() != Some(progress.as_str()) {
                        eprintln!("{progress}");
                        last_progress = Some(progress);
                    }
                }
            }
            let status = value.pointer("/run/status").and_then(Value::as_str).unwrap_or_default();
            if !status.is_empty() && status != "running" {
                if matches!(status, "failed" | "partial_failed" | "cancelled" | "incomplete" | "error") {
                    return Err(CliError::new(
                        "TRANSFER_FAILED",
                        format!("Transfer {transfer_id} finished with status {status}."),
                    ));
                }
                return format_transfer_value(&value, flags.format);
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}

async fn build_transfer_request(
    backend: &dyn DbxBackend,
    flags: &Flags,
    write: bool,
) -> Result<dbx_core::transfer::TransferRequest, CliError> {
    let args = &flags.args;
    let source = find_connection(backend, required(args.get(2), "Source connection is required.")?).await?;
    let target = find_connection(backend, required(args.get(5), "Target connection is required.")?).await?;
    if source.db_type != DatabaseType::Mysql || target.db_type != DatabaseType::Mysql {
        return Err(CliError::new(
            "TRANSFER_UNSUPPORTED",
            "CLI transfer currently supports MySQL-compatible connections, including OceanBase MySQL mode.",
        ));
    }
    let content = match flags.transfer_content.as_deref().unwrap_or("structure_and_data") {
        "structure_and_data" | "structureAndData" => dbx_core::transfer::TransferContent::StructureAndData,
        "structure_only" | "structureOnly" => dbx_core::transfer::TransferContent::StructureOnly,
        "data_only" | "dataOnly" => dbx_core::transfer::TransferContent::DataOnly,
        value => return Err(CliError::new("INVALID_OPTION", format!("Unsupported --content value: {value}"))),
    };
    let mode = match flags.transfer_mode.as_deref().unwrap_or("append") {
        "append" => dbx_core::transfer::TransferMode::Append,
        "overwrite" => dbx_core::transfer::TransferMode::Overwrite,
        "upsert" => dbx_core::transfer::TransferMode::Upsert,
        "skip_duplicates" | "skipDuplicates" => dbx_core::transfer::TransferMode::SkipDuplicates,
        value => return Err(CliError::new("INVALID_OPTION", format!("Unsupported --mode value: {value}"))),
    };
    if flags.tables.is_empty() {
        return Err(CliError::new(
            "TRANSFER_NO_TABLES",
            "Pass --tables table_a,table_b for the source tables to transfer.",
        ));
    }
    let source_database = required(args.get(3), "Source database is required.")?.trim().to_string();
    let source_schema = required(args.get(4), "Source schema is required.")?.trim().to_string();
    let target_database = required(args.get(6), "Target database is required.")?.trim().to_string();
    let target_schema = required(args.get(7), "Target schema is required.")?.trim().to_string();
    if source_database.trim().is_empty()
        || source_schema.trim().is_empty()
        || target_database.trim().is_empty()
        || target_schema.trim().is_empty()
    {
        return Err(CliError::new(
            "INVALID_TRANSFER_TARGET",
            "Source and target database and schema values cannot be empty.",
        ));
    }
    let source_policy = load_policy_and_group_ids(backend, &source).await?;
    let target_policy = load_policy_and_group_ids(backend, &target).await?;
    ensure_database_in_connection_scope(&source_policy.0, &source.id, &source_database)?;
    ensure_database_in_connection_scope(&target_policy.0, &target.id, &target_database)?;
    let (target_read_only, target_allow_dangerous) =
        dbx_core::mcp_policy::effective_database_execution_policy_with_groups(
            &target_policy.0,
            &target_policy.1,
            &target.id,
            &target_database,
        );
    let transfer = dbx_core::transfer::TransferRequest {
        transfer_id: uuid::Uuid::new_v4().to_string(),
        source_connection_id: source.id,
        source_database,
        source_schema,
        source_catalog: None,
        target_connection_id: target.id.clone(),
        target_database: target_database.clone(),
        target_schema,
        target_catalog: None,
        tables: flags.tables.clone(),
        create_table: flags.transfer_create_table,
        content,
        objects: None,
        mode,
        target_table_name_case: dbx_core::transfer::TransferTableNameCase::Preserve,
        target_table_names: Default::default(),
        target_column_name_case: dbx_core::transfer::TransferColumnNameCase::Preserve,
        quote_target_column_names: true,
        strip_not_null: false,
        transaction_per_table: flags.transfer_transaction_per_table,
        ownership_policy: dbx_core::transfer::TransferOwnershipPolicy::Preserve,
        batch_size: flags.transfer_batch_size.unwrap_or(0),
        table_filters: Default::default(),
        drop_target_before_create: false,
        drop_target_confirmed: false,
        oracle_packages: None,
    };
    if write {
        if target_read_only || target.read_only {
            return Err(CliError::new("TRANSFER_BLOCKED", "The target database or connection is read-only."));
        }
        if dbx_core::transfer::transfer_requires_full_access(&transfer, flags.transfer_skip_target_foreign_key_checks)
            && !target_allow_dangerous
        {
            return Err(CliError::new(
                "TRANSFER_BLOCKED",
                "Structural or destructive transfers require Full/dangerous access on the target database.",
            ));
        }
        if is_production_database(&target, &target_database) {
            return Err(CliError::new("TRANSFER_BLOCKED", "Transfers into production databases are blocked."));
        }
    }
    Ok(transfer)
}

fn format_transfer_value(value: &Value, format: OutputFormat) -> Result<String, CliError> {
    if format == OutputFormat::Csv {
        return Err(CliError::new("INVALID_OPTION", "CSV format is not supported for dbx transfer."));
    }
    if format == OutputFormat::Json {
        return json_string(value);
    }
    serde_json::to_string_pretty(value)
        .map(|value| format!("{value}\n"))
        .map_err(|error| CliError::new("ERROR", error.to_string()))
}

fn transfer_progress_message(value: &Value) -> Option<String> {
    let status = value.pointer("/run/status").and_then(Value::as_str).unwrap_or("unknown");
    let items = value.get("items").and_then(Value::as_array)?;
    let total = value
        .pointer("/transfer/tableTotal")
        .and_then(Value::as_i64)
        .filter(|total| *total >= 0)
        .map(|total| total as usize)
        .unwrap_or(items.len());
    let completed = items
        .iter()
        .filter(|item| {
            matches!(
                item.get("status").and_then(Value::as_str),
                Some("succeeded" | "skipped" | "failed" | "cancelled" | "incomplete")
            )
        })
        .count();
    let current = items
        .iter()
        .find(|item| item.get("status").and_then(Value::as_str) == Some("running"))
        .and_then(|item| item.get("sourceObject").and_then(Value::as_str));
    Some(match current {
        Some(table) => format!("Transfer progress: {completed}/{total} tables, current {table}, status {status}"),
        None => format!("Transfer progress: {completed}/{total} tables, status {status}"),
    })
}

async fn run_query(backend: &dyn DbxBackend, flags: &Flags) -> Result<String, CliError> {
    let args = &flags.args;
    let default_connection = env::var("DBX_CONNECTION").ok().filter(|value| !value.is_empty());
    let uses_default = default_connection.is_some() && args.len() == if flags.file.is_some() { 1 } else { 2 };
    ensure_arg_count(
        args,
        if uses_default {
            if flags.file.is_some() {
                1
            } else {
                2
            }
        } else if flags.file.is_some() {
            2
        } else {
            3
        },
        "dbx query",
    )?;
    let connection_name = if uses_default {
        default_connection.as_deref().unwrap()
    } else {
        required(args.get(1), "Connection name is required.")?
    };
    if flags.file.is_some() && args.get(2).is_some() {
        return Err(CliError::new("INVALID_ARGUMENT", "Provide SQL either inline or with --file, not both."));
    }
    let sql = if let Some(file) = &flags.file {
        tokio::fs::read_to_string(file).await.map_err(|error| CliError::new("ERROR", error.to_string()))?
    } else {
        required(args.get(if uses_default { 1 } else { 2 }), "SQL string or --file is required.")?.to_string()
    };
    let connection = find_connection(backend, connection_name).await?;
    let env_allow_writes = env_flag("DBX_MCP_ALLOW_WRITES");
    let env_allow_dangerous = env_flag("DBX_MCP_ALLOW_DANGEROUS_SQL");
    if flags.allow_dangerous && !flags.allow_writes && !env_allow_writes {
        return Err(CliError::new("INVALID_OPTION", "--allow-dangerous-sql requires --allow-writes."));
    }
    let allow_writes = flags.allow_writes || env_allow_writes;
    let allow_dangerous = flags.allow_dangerous || env_allow_dangerous;
    let database = selected_database(&connection, flags.database.as_deref());
    if connection.db_type == DatabaseType::Redis {
        return Err(CliError::new(
            "REDIS_COMMAND_REQUIRED",
            "Redis connections do not accept SQL through dbx query. Use an MCP Redis command tool or DBX directly.",
        ));
    }
    if connection.db_type == DatabaseType::MongoDb {
        let command = mongo::parse(&sql).map_err(|message| CliError::new("QUERY_ERROR", message))?;
        // `db.getSiblingDB("other")` executes against `other`, so permission,
        // scope, and production checks must use that target database rather
        // than the active one.
        let target_database = command.target_database().unwrap_or(&database);
        let (allow_writes, allow_dangerous, production_database) =
            mongo_write_permissions(backend, &connection, target_database, &command, allow_writes, allow_dangerous)
                .await?;
        if let Err(error) = mongo::validate_safety(&command, allow_writes, allow_dangerous, production_database) {
            return Err(match error {
                MongoSafetyError::WritesDisabled => CliError::new(
                    "SQL_BLOCKED",
                    if flags.allow_writes || env_allow_writes {
                        "MongoDB write command is blocked by the connection access policy."
                    } else {
                        "MongoDB write command is blocked. Pass --allow-writes to allow it."
                    },
                ),
                MongoSafetyError::EmptyFilter => CliError::new(
                    "SQL_BLOCKED",
                    "MongoDB update/delete commands require a non-empty filter unless --allow-dangerous-sql is set.",
                ),
                MongoSafetyError::Dangerous => CliError::new(
                    "SQL_BLOCKED",
                    if flags.allow_dangerous || env_allow_dangerous {
                        "Dangerous MongoDB command is blocked by the connection access policy."
                    } else {
                        "Dangerous MongoDB command is blocked. Pass --allow-dangerous-sql to allow it."
                    },
                ),
                MongoSafetyError::ProductionWrite => {
                    CliError::new("SQL_BLOCKED", "Writes and DDL are blocked for production databases.")
                }
            });
        }
        let mut result =
            backend.execute_mongo_command(&connection, &database, &command).await.map_err(command_error)?;
        truncate_query_result(&mut result, flags.max_rows);
        return format_query(connection_name, &result, flags.format);
    }
    let risk = classify_sql_risk_for_database(&sql, connection.db_type)
        .map_err(|message| CliError::new("SQL_BLOCKED", message))?;
    // The database execution scope applies to reads as well as writes, as in
    // the MCP server: a cross-database `SELECT` must not bypass
    // database-specific execution rules.
    let (allow_writes, allow_dangerous) =
        capped_write_permissions(backend, &connection, &database, &sql, allow_writes, allow_dangerous).await?;
    if risk == SqlRisk::Transaction
        || risk == SqlRisk::Write && !allow_writes
        || risk == SqlRisk::Ddl && !allow_dangerous
    {
        return Err(CliError::new("SQL_BLOCKED", format!("{risk} statement is blocked.")));
    }
    if risk != SqlRisk::ReadOnly && targets_production_database(&connection, &database, &sql) {
        return Err(CliError::new("SQL_BLOCKED", "Writes and DDL are blocked for production databases."));
    }
    let timeout_secs = flags.timeout_ms.map(|value| value.div_ceil(1000));
    let result = backend
        .execute_query(&connection, &database, &sql, flags.max_rows, timeout_secs)
        .await
        .map_err(command_error)?;
    format_query(connection_name, &result, flags.format)
}

/// Cap the per-run write flags by the saved access policy, mirroring the MCP
/// server: the effective global/group/connection/database tier and the
/// connection read-only flag are upper bounds the flags cannot widen.
async fn capped_write_permissions(
    backend: &dyn DbxBackend,
    connection: &ConnectionConfig,
    database: &str,
    sql: &str,
    allow_writes: bool,
    allow_dangerous: bool,
) -> Result<(bool, bool), CliError> {
    let (policy, group_ids) = load_policy_and_group_ids(backend, connection).await?;
    dbx_core::mcp_policy::ensure_sql_database_execution_scope(&policy, connection, database, sql)
        .map_err(|message| CliError::new("SQL_BLOCKED", message))?;
    Ok(cap_write_flags(&policy, &group_ids, connection, database, allow_writes, allow_dangerous))
}

/// Cap the per-run write flags for a MongoDB command against the database it
/// actually targets, and report whether that target (including any `$out` /
/// `$merge` output database) is production-protected.
async fn mongo_write_permissions(
    backend: &dyn DbxBackend,
    connection: &ConnectionConfig,
    target_database: &str,
    command: &mongo::MongoCommand,
    allow_writes: bool,
    allow_dangerous: bool,
) -> Result<(bool, bool, bool), CliError> {
    let (policy, group_ids) = load_policy_and_group_ids(backend, connection).await?;
    ensure_database_in_connection_scope(&policy, &connection.id, target_database)?;
    let command_to_validate = match command {
        mongo::MongoCommand::InDatabase { command, .. } => command.as_ref(),
        command => command,
    };
    let production_database = if let mongo::MongoCommand::Aggregate { pipeline, .. } = command_to_validate {
        dbx_core::mcp_policy::ensure_mongo_database_execution_scope(&policy, &connection.id, target_database, pipeline)
            .map_err(|message| match message.strip_prefix("QUERY_ERROR: ") {
                Some(message) => CliError::new("QUERY_ERROR", message.to_string()),
                None => CliError::new("SQL_BLOCKED", message),
            })?;
        for output_database in dbx_core::mcp_policy::mongo_pipeline_output_databases(pipeline, target_database)
            .map_err(|message| CliError::new("QUERY_ERROR", message))?
        {
            ensure_database_in_connection_scope(&policy, &connection.id, &output_database)?;
        }
        mongo_pipeline_targets_production_database(connection, target_database, pipeline)
    } else {
        is_production_database(connection, target_database)
    };
    let (allow_writes, allow_dangerous) =
        cap_write_flags(&policy, &group_ids, connection, target_database, allow_writes, allow_dangerous);
    Ok((allow_writes, allow_dangerous, production_database))
}

async fn load_policy_and_group_ids(
    backend: &dyn DbxBackend,
    connection: &ConnectionConfig,
) -> Result<(McpGlobalPolicy, Vec<String>), CliError> {
    let policy = backend.load_mcp_global_policy().await.map_err(store_error)?;
    let group_ids = backend
        .load_connection_group_details()
        .await
        .map_err(store_error)?
        .get(&connection.id)
        .map(|path| path.ids.clone())
        .unwrap_or_default();
    Ok((policy, group_ids))
}

fn cap_write_flags(
    policy: &McpGlobalPolicy,
    group_ids: &[String],
    connection: &ConnectionConfig,
    database: &str,
    allow_writes: bool,
    allow_dangerous: bool,
) -> (bool, bool) {
    let (read_only, policy_allow_dangerous) = dbx_core::mcp_policy::effective_database_execution_policy_with_groups(
        policy,
        group_ids,
        &connection.id,
        database,
    );
    let policy_allow_writes = !read_only && !connection.read_only;
    (allow_writes && policy_allow_writes, allow_dangerous && policy_allow_writes && policy_allow_dangerous)
}

/// The connection database scope bounds MongoDB execution exactly as it
/// bounds SQL and MCP: a command (including a `getSiblingDB()` target and
/// `$out` / `$merge` outputs) may only execute against an in-scope database,
/// and a `None` scope admits none.
fn ensure_database_in_connection_scope(
    policy: &McpGlobalPolicy,
    connection_id: &str,
    database: &str,
) -> Result<(), CliError> {
    dbx_core::mcp_policy::ensure_database_in_connection_scope(policy, connection_id, database).map_err(|message| {
        CliError::new("SQL_BLOCKED", message.strip_prefix("DATABASE_OUT_OF_SCOPE: ").unwrap_or(&message).to_string())
    })
}

fn truncate_query_result(result: &mut QueryResult, max_rows: Option<usize>) {
    let Some(max_rows) = max_rows else { return };
    if result.rows.len() > max_rows {
        result.rows.truncate(max_rows);
        result.truncated = true;
    }
}

async fn run_context(backend: &dyn DbxBackend, flags: &Flags) -> Result<String, CliError> {
    let args = &flags.args;
    let default_connection = env::var("DBX_CONNECTION").ok().filter(|value| !value.is_empty());
    let uses_default = default_connection.is_some() && args.len() == 1;
    ensure_arg_count(args, if uses_default { 1 } else { 2 }, "dbx context")?;
    if flags.format == OutputFormat::Csv {
        return Err(CliError::new("INVALID_OPTION", "CSV format is not supported for dbx context."));
    }
    let connection_name = if uses_default {
        default_connection.as_deref().unwrap()
    } else {
        required(args.get(1), "Connection name is required.")?
    };
    let connection = find_connection(backend, connection_name).await?;
    let database = selected_database(&connection, flags.database.as_deref());
    let schema = flags.schema.as_deref().unwrap_or("");
    let all_tables = backend.list_tables(&connection, &database, schema).await.map_err(command_error)?;
    let max_tables = flags.max_tables.unwrap_or(8).clamp(1, 20);
    let requested = !flags.tables.is_empty();
    let selected: Vec<TableInfo> = if !requested {
        all_tables.iter().take(max_tables).cloned().collect()
    } else {
        all_tables
            .iter()
            .filter(|table| flags.tables.iter().any(|name| name.eq_ignore_ascii_case(&table.name)))
            .cloned()
            .collect()
    };
    let truncated = selected.len() > max_tables || (!requested && all_tables.len() > max_tables);
    let selected = selected.into_iter().take(max_tables).collect::<Vec<_>>();
    let mut context_tables = Vec::new();
    for table in selected {
        let columns = backend.get_columns(&connection, &database, schema, &table.name).await.map_err(command_error)?;
        context_tables.push(json!({ "name": table.name, "type": table.table_type, "columns": columns }));
    }
    let payload = json!({
        "connection": connection_name,
        "database": database,
        "schema": schema,
        "truncated": truncated,
        "tables": context_tables,
    });
    if flags.format == OutputFormat::Json {
        return json_string(&payload);
    }
    let mut header = vec![format!("Connection: {connection_name}")];
    if !database.is_empty() {
        header.push(format!("Database: {database}"));
    }
    if !schema.is_empty() {
        header.push(format!("Schema: {schema}"));
    }
    let mut output = format!("{}\n", header.join("\n"));
    for table in payload["tables"].as_array().unwrap() {
        output.push_str(&format!(
            "\n## {}\nType: {}\n",
            table["name"].as_str().unwrap_or_default(),
            table["type"].as_str().unwrap_or_default()
        ));
        for column in table["columns"].as_array().unwrap_or(&Vec::new()) {
            output.push_str(&format!(
                "- {} {} {}{}{}\n",
                column["name"].as_str().unwrap_or_default(),
                column["data_type"].as_str().unwrap_or_default(),
                if column["is_nullable"].as_bool().unwrap_or(false) { "NULL" } else { "NOT NULL" },
                if column["is_primary_key"].as_bool().unwrap_or(false) { " PK" } else { "" },
                column["comment"].as_str().map(|comment| format!(" -- {comment}")).unwrap_or_default()
            ));
        }
    }
    if truncated {
        output.push_str("\nNote: table list was truncated; request specific table names for more context.\n");
    }
    Ok(output)
}

async fn run_dbml(backend: &dyn DbxBackend, flags: &Flags) -> Result<String, CliError> {
    let args = &flags.args;
    let connection_name = required(args.get(1), "Connection name is required.")?;
    let connection = find_connection(backend, connection_name).await?;
    let database = selected_database(&connection, flags.database.as_deref());

    let options = DocsSnapshotOptions {
        schemas: flags.schema.clone().into_iter().collect(),
        tables: flags.tables.clone(),
        project_name: Some(connection.name.clone()),
    };

    let mut snapshot = backend.collect_docs_snapshot(&connection, &database, options).await.map_err(command_error)?;

    if let Some(path) = flags.notes.as_ref() {
        require_notes_file(path)?;
        if let Some(annotations) = dbx_core::docs::annotations::load_annotations(path)
            .map_err(|error| CliError::new("NOTES_INVALID", error))?
        {
            dbx_core::docs::annotations::apply_annotations(&mut snapshot, &annotations, connection.db_type);
        }
    }

    let output = dbx_core::docs::to_dbml(&snapshot);

    for warning in &output.warnings {
        eprintln!("warning: {warning}");
    }

    match flags.out.as_ref() {
        Some(path) => {
            std::fs::write(path, &output.text).map_err(|error| {
                CliError::new("WRITE_FAILED", format!("Failed to write {}: {error}", path.display()))
            })?;
            Ok(format!("Wrote {} bytes to {}", output.text.len(), path.display()))
        }
        None => Ok(output.text),
    }
}

async fn run_docs(backend: &dyn DbxBackend, flags: &Flags) -> Result<String, CliError> {
    let args = &flags.args;
    let connection_name = required(args.get(1), "Connection name is required.")?;
    let connection = find_connection(backend, connection_name).await?;
    let database = selected_database(&connection, flags.database.as_deref());

    let options = DocsSnapshotOptions {
        schemas: flags.schema.clone().into_iter().collect(),
        tables: flags.tables.clone(),
        project_name: Some(connection.name.clone()),
    };

    let mut snapshot = backend.collect_docs_snapshot(&connection, &database, options).await.map_err(command_error)?;

    // Unlike run_dbml, the AnnotationFile is needed AFTER it has been applied:
    // the merge resolves groups into TableGroups and drops the hue the viewer
    // colours with, so the raw file has to travel too.
    //
    // AnnotationFile does not derive Default and `format_version` must be 1,
    // so the empty value is constructed explicitly rather than defaulted.
    let mut annotations = dbx_core::docs::annotations::AnnotationFile {
        format_version: 1,
        project: None,
        groups: Vec::new(),
        tables: std::collections::BTreeMap::new(),
    };
    if let Some(path) = flags.notes.as_ref() {
        require_notes_file(path)?;
        if let Some(loaded) = dbx_core::docs::annotations::load_annotations(path)
            .map_err(|error| CliError::new("NOTES_INVALID", error))?
        {
            dbx_core::docs::annotations::apply_annotations(&mut snapshot, &loaded, connection.db_type);
            annotations = loaded;
        }
    }

    for warning in &snapshot.warnings {
        eprintln!("warning: {warning}");
    }

    let lang = flags.lang.as_deref().unwrap_or("en");
    let html = dbx_core::docs::to_standalone_html(&snapshot, &annotations, lang)
        .map_err(|error| CliError::new("EXPORT_FAILED", error))?;

    match flags.out.as_ref() {
        Some(path) => {
            std::fs::write(path, &html).map_err(|error| {
                CliError::new("WRITE_FAILED", format!("Failed to write {}: {error}", path.display()))
            })?;
            Ok(format!("Wrote {} bytes to {}", html.len(), path.display()))
        }
        None => Ok(html),
    }
}

async fn find_connection(backend: &dyn DbxBackend, name: &str) -> Result<ConnectionConfig, CliError> {
    backend
        .load_connections()
        .await
        .map_err(store_error)?
        .into_iter()
        .find(|connection| connection.name.eq_ignore_ascii_case(name))
        .ok_or_else(|| CliError::new("CONNECTION_NOT_FOUND", format!("Connection \"{name}\" not found.")))
}

fn selected_database(connection: &ConnectionConfig, override_database: Option<&str>) -> String {
    override_database.map(ToOwned::to_owned).or_else(|| connection.database.clone()).unwrap_or_default()
}

fn parse_flags(argv: &[String]) -> Result<Flags, CliError> {
    let mut flags = Flags {
        args: Vec::new(),
        format: OutputFormat::Table,
        schema: None,
        database: None,
        tables: Vec::new(),
        max_tables: None,
        max_rows: None,
        timeout_ms: None,
        file: None,
        out: None,
        notes: None,
        lang: None,
        skills_dir: None,
        allow_writes: false,
        allow_dangerous: false,
        transfer_content: None,
        transfer_mode: None,
        transfer_batch_size: None,
        transfer_create_table: false,
        transfer_confirm: false,
        transfer_skip_target_foreign_key_checks: false,
        transfer_transaction_per_table: false,
        force: false,
        help: false,
        version: false,
    };
    let mut index = 0;
    while index < argv.len() {
        let arg = &argv[index];
        if arg == "--" {
            flags.args.extend(argv[index + 1..].iter().cloned());
            break;
        }
        match arg.as_str() {
            "--json" => flags.format = OutputFormat::Json,
            "--format" => {
                let value = option_value(argv, &mut index, "--format")?;
                flags.format = match value.as_str() {
                    "table" => OutputFormat::Table,
                    "json" => OutputFormat::Json,
                    "csv" => OutputFormat::Csv,
                    _ => return Err(CliError::new("INVALID_OPTION", "--format must be one of: table, json, csv.")),
                };
            }
            "--help" | "-h" => flags.help = true,
            "--version" | "-V" => flags.version = true,
            "--schema" => flags.schema = Some(option_value(argv, &mut index, "--schema")?),
            "--database" => flags.database = Some(option_value(argv, &mut index, "--database")?),
            "--tables" => {
                flags.tables = option_value(argv, &mut index, "--tables")?
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned)
                    .collect()
            }
            "--max-tables" => {
                flags.max_tables =
                    Some(positive_usize(&option_value(argv, &mut index, "--max-tables")?, "--max-tables")?)
            }
            "--limit" => flags.max_rows = Some(positive_usize(&option_value(argv, &mut index, "--limit")?, "--limit")?),
            "--timeout" => {
                flags.timeout_ms = Some(duration_ms(&option_value(argv, &mut index, "--timeout")?, "--timeout")?)
            }
            "--file" => flags.file = Some(PathBuf::from(option_value(argv, &mut index, "--file")?)),
            "--out" => flags.out = Some(PathBuf::from(option_value(argv, &mut index, "--out")?)),
            "--notes" => flags.notes = Some(PathBuf::from(option_value(argv, &mut index, "--notes")?)),
            "--lang" => flags.lang = Some(option_value(argv, &mut index, "--lang")?),
            "--skills-dir" => flags.skills_dir = Some(PathBuf::from(option_value(argv, &mut index, "--skills-dir")?)),
            "--allow-writes" => flags.allow_writes = true,
            "--allow-dangerous-sql" => flags.allow_dangerous = true,
            "--content" => flags.transfer_content = Some(option_value(argv, &mut index, "--content")?),
            "--mode" => flags.transfer_mode = Some(option_value(argv, &mut index, "--mode")?),
            "--batch-size" => {
                flags.transfer_batch_size =
                    Some(positive_usize(&option_value(argv, &mut index, "--batch-size")?, "--batch-size")?)
            }
            "--create-table" => flags.transfer_create_table = true,
            "--confirm" => flags.transfer_confirm = true,
            "--skip-target-foreign-key-checks" => flags.transfer_skip_target_foreign_key_checks = true,
            "--transaction-per-table" => flags.transfer_transaction_per_table = true,
            "--force" => flags.force = true,
            value if value.starts_with('-') => {
                return Err(CliError::new("UNKNOWN_OPTION", format!("Unknown option: {value}")))
            }
            _ => flags.args.push(arg.clone()),
        }
        index += 1;
    }
    Ok(flags)
}

fn option_value(argv: &[String], index: &mut usize, option: &'static str) -> Result<String, CliError> {
    *index += 1;
    argv.get(*index)
        .filter(|value| !value.starts_with('-'))
        .cloned()
        .ok_or_else(|| CliError::new("INVALID_OPTION", format!("{option} requires a value.")))
}

fn positive_usize(value: &str, option: &'static str) -> Result<usize, CliError> {
    value
        .parse::<usize>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| CliError::new("INVALID_OPTION", format!("{option} must be a positive integer.")))
}

fn duration_ms(value: &str, option: &'static str) -> Result<u64, CliError> {
    let (number, multiplier) = if let Some(value) = value.strip_suffix("ms") {
        (value, 1)
    } else if let Some(value) = value.strip_suffix('s') {
        (value, 1000)
    } else if let Some(value) = value.strip_suffix('m') {
        (value, 60_000)
    } else {
        (value, 1)
    };
    number
        .parse::<u64>()
        .ok()
        .filter(|amount| *amount > 0)
        .and_then(|amount| amount.checked_mul(multiplier))
        .ok_or_else(|| {
            CliError::new("INVALID_OPTION", format!("{option} must be a positive duration such as 500ms, 10s, or 1m."))
        })
}

fn validate_agent_only_flags(flags: &Flags) -> Result<(), CliError> {
    if flags.args.first().is_some_and(|arg| arg == "agent") {
        return Ok(());
    }
    if flags.skills_dir.is_some() {
        return Err(CliError::new("INVALID_OPTION", "--skills-dir is only supported by dbx agent commands."));
    }
    if flags.force {
        return Err(CliError::new("INVALID_OPTION", "--force is only supported by dbx agent setup."));
    }
    Ok(())
}

fn ensure_arg_count(args: &[String], count: usize, command: &'static str) -> Result<(), CliError> {
    if args.len() == count {
        Ok(())
    } else {
        Err(CliError::new(
            "INVALID_ARGUMENT",
            format!("{command} expects {} argument(s); received {}.", count - 1, args.len().saturating_sub(1)),
        ))
    }
}

fn required<'a>(value: Option<&'a String>, message: &'static str) -> Result<&'a str, CliError> {
    value.map(String::as_str).filter(|value| !value.is_empty()).ok_or_else(|| CliError::new("ERROR", message))
}

fn env_flag(name: &str) -> bool {
    env::var(name).ok().is_some_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true"))
}

fn store_error(message: String) -> CliError {
    CliError::new("CONNECTION_STORE_ERROR", message)
}
fn command_error(message: String) -> CliError {
    CliError::new("ERROR", message)
}

fn db_type_name(db_type: DatabaseType) -> String {
    serde_json::to_value(db_type)
        .ok()
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| format!("{db_type:?}").to_ascii_lowercase())
}

fn format_connections(connections: &[ConnectionConfig], format: OutputFormat) -> Result<String, CliError> {
    let rows: Vec<Value> = connections
        .iter()
        .map(|connection| {
            optional_object([
                ("name", Some(json!(connection.name))),
                ("type", Some(json!(db_type_name(connection.db_type)))),
                ("host", Some(json!(connection.host))),
                ("port", Some(json!(connection.port))),
                ("database", connection.database.clone().filter(|value| !value.is_empty()).map(|value| json!(value))),
            ])
        })
        .collect();
    match format {
        OutputFormat::Json => json_string(&json!({ "connections": rows })),
        OutputFormat::Csv => Ok(csv_table(&["name", "type", "host", "port", "database"], &rows)),
        OutputFormat::Table => Ok(format!(
            "{}\n",
            markdown_table(
                &["Name", "Type", "Host", "Port", "Database"],
                &rows,
                &["name", "type", "host", "port", "database"]
            )
        )),
    }
}

fn format_tables(
    connection: &str,
    schema: Option<&str>,
    tables: &[TableInfo],
    format: OutputFormat,
) -> Result<String, CliError> {
    let rows: Vec<Value> = tables
        .iter()
        .map(|table| optional_object([("name", Some(json!(table.name))), ("type", Some(json!(table.table_type)))]))
        .collect();
    match format {
        OutputFormat::Json => json_string(&optional_object([
            ("connection", Some(json!(connection))),
            ("schema", schema.map(|value| json!(value))),
            ("tables", Some(json!(rows))),
        ])),
        OutputFormat::Csv => Ok(csv_table(&["name", "type"], &rows)),
        OutputFormat::Table => Ok(format!("{}\n", markdown_table(&["Table", "Type"], &rows, &["name", "type"]))),
    }
}

fn format_columns(
    connection: &str,
    schema: Option<&str>,
    table: &str,
    columns: &[ColumnInfo],
    format: OutputFormat,
) -> Result<String, CliError> {
    if format == OutputFormat::Json {
        return json_string(&optional_object([
            ("connection", Some(json!(connection))),
            ("schema", schema.map(|value| json!(value))),
            ("table", Some(json!(table))),
            ("columns", Some(json!(columns))),
        ]));
    }
    let rows: Vec<Value> = columns.iter().map(|column| json!({ "name": column.name, "data_type": column.data_type, "is_nullable": column.is_nullable, "is_primary_key": column.is_primary_key, "column_default": column.column_default, "comment": column.comment, "display_name": if column.is_primary_key { format!("{} (PK)", column.name) } else { column.name.clone() }, "nullable": if column.is_nullable { "YES" } else { "NO" } })).collect();
    if format == OutputFormat::Csv {
        return Ok(csv_table(
            &["name", "data_type", "is_nullable", "is_primary_key", "column_default", "comment"],
            &rows,
        ));
    }
    Ok(format!(
        "{}\n",
        markdown_table(
            &["Column", "Type", "Nullable", "Default", "Comment"],
            &rows,
            &["display_name", "data_type", "nullable", "column_default", "comment"]
        )
    ))
}

fn format_query(connection: &str, result: &QueryResult, format: OutputFormat) -> Result<String, CliError> {
    let rows: Vec<Value> = result
        .rows
        .iter()
        .map(|values| {
            Value::Object(result.columns.iter().cloned().zip(values.iter().cloned()).collect::<Map<String, Value>>())
        })
        .collect();
    let row_count = if result.columns.is_empty() { result.affected_rows } else { result.rows.len() as u64 };
    match format {
        OutputFormat::Json => {
            let mut output =
                json!({ "connection": connection, "columns": result.columns, "rows": rows, "row_count": row_count });
            if !result.messages.is_empty() {
                output["messages"] = json!(result.messages);
            }
            json_string(&output)
        }
        OutputFormat::Csv => Ok(csv_table(&result.columns.iter().map(String::as_str).collect::<Vec<_>>(), &rows)),
        OutputFormat::Table if result.columns.is_empty() => {
            Ok(format!("Query executed. {row_count} row(s) affected.\n{}", format_query_messages(&result.messages)))
        }
        OutputFormat::Table => Ok(format!(
            "{}\n\n{row_count} row(s)\n{}",
            markdown_table(
                &result.columns.iter().map(String::as_str).collect::<Vec<_>>(),
                &rows,
                &result.columns.iter().map(String::as_str).collect::<Vec<_>>()
            ),
            format_query_messages(&result.messages)
        )),
    }
}

fn format_query_messages(messages: &[QueryMessage]) -> String {
    let mut output = String::new();
    for message in messages {
        output.push_str(&message.format_line());
        output.push('\n');
    }
    output
}

fn format_capabilities(format: OutputFormat) -> Result<String, CliError> {
    match format {
        OutputFormat::Json => json_string(
            &json!({ "directQueryTypes": DIRECT_QUERY_TYPES, "bridgeRequiredTypes": BRIDGE_REQUIRED_TYPES }),
        ),
        OutputFormat::Csv => {
            let rows: Vec<Value> = DIRECT_QUERY_TYPES
                .iter()
                .map(|kind| json!({ "mode": "direct", "type": kind }))
                .chain(BRIDGE_REQUIRED_TYPES.iter().map(|kind| json!({ "mode": "bridge", "type": kind })))
                .collect();
            Ok(csv_table(&["mode", "type"], &rows))
        }
        OutputFormat::Table => {
            let rows = vec![
                json!({ "mode": "Direct", "types": DIRECT_QUERY_TYPES.join(", ") }),
                json!({ "mode": "Requires DBX Desktop", "types": BRIDGE_REQUIRED_TYPES.join(", ") }),
            ];
            Ok(format!("{}\n", markdown_table(&["Mode", "Types"], &rows, &["mode", "types"])))
        }
    }
}

async fn diagnostics() -> Diagnostics {
    let app_data_dir = dbx_mcp::paths::app_data_dir().unwrap_or_default();
    let db_path = app_data_dir.join(dbx_mcp::paths::STORAGE_DB_FILE_NAME);
    let bridge_port_file = app_data_dir.join("mcp-bridge-port");
    let db_path_exists = db_path.exists();
    let bridge_port_file_exists = bridge_port_file.exists();
    let bridge_url = if bridge_port_file_exists {
        tokio::fs::read_to_string(&bridge_port_file).await.ok().map(|port| format!("http://127.0.0.1:{}", port.trim()))
    } else {
        None
    };
    let loaded = if db_path_exists {
        match LocalBackend::open(&db_path).await {
            Ok(backend) => backend.load_connections().await,
            Err(error) => Err(error),
        }
    } else {
        Err("DBX database does not exist.".to_string())
    };
    let (load_connections_ok, connections, error) = match loaded {
        Ok(connections) => (true, connections, None),
        Err(error) => (false, Vec::new(), Some(error)),
    };
    // Opening the store can fail for reasons that say nothing about the
    // schema: a headless CLI cannot read a keychain-only encryption key, an
    // unfinished data-security upgrade blocks writes, and so on. Probing the
    // table directly keeps "table missing" apart from "connection loading
    // failed"; when the probe itself cannot read the file, keep the previous
    // load-based answer instead of inventing one.
    let (connections_table_exists, connection_row_count) = if db_path_exists {
        match Storage::open_unmigrated(&db_path).await {
            Ok(storage) => match storage.stored_connection_count().await {
                Ok(Some(count)) => (true, count as usize),
                Ok(None) => (false, 0),
                Err(_) => (load_connections_ok, connections.len()),
            },
            Err(_) => (load_connections_ok, connections.len()),
        }
    } else {
        (false, 0)
    };
    Diagnostics {
        app_data_dir: app_data_dir.display().to_string(),
        db_path: db_path.display().to_string(),
        db_path_exists,
        connections_table_exists,
        connection_row_count,
        load_connections_ok,
        loaded_connection_count: connections.len(),
        load_connections_error: error,
        load_connections_hint: None,
        bridge_port_file: bridge_port_file.display().to_string(),
        bridge_port_file_exists,
        bridge_url,
        direct_query_types: DIRECT_QUERY_TYPES.to_vec(),
        bridge_required_types: BRIDGE_REQUIRED_TYPES.to_vec(),
    }
}

fn format_diagnostics(value: &Diagnostics, format: OutputFormat) -> Result<String, CliError> {
    if format == OutputFormat::Json {
        return json_string(value);
    }
    let rows = vec![
        json!({ "check": "App data directory", "value": value.app_data_dir }),
        json!({ "check": "DBX database", "value": if value.db_path_exists { format!("found ({})", value.db_path) } else { format!("missing ({})", value.db_path) } }),
        json!({ "check": "Connections table", "value": if value.connections_table_exists { format!("{} row(s)", value.connection_row_count) } else { "missing".to_string() } }),
        json!({ "check": "Connection loading", "value": if value.load_connections_ok { format!("ok ({} loaded)", value.loaded_connection_count) } else { format!("failed ({})", value.load_connections_error.as_deref().unwrap_or("unknown error")) } }),
        json!({ "check": "Desktop bridge", "value": if value.bridge_port_file_exists { format!("available ({})", value.bridge_url.as_deref().unwrap_or(&value.bridge_port_file)) } else { "not running".to_string() } }),
        json!({ "check": "Direct query types", "value": value.direct_query_types.join(", ") }),
        json!({ "check": "Bridge-required types", "value": value.bridge_required_types.join(", ") }),
    ];
    if format == OutputFormat::Csv {
        return Ok(csv_table(&["check", "value"], &rows));
    }
    Ok(format!("{}\n", markdown_table(&["Check", "Value"], &rows, &["check", "value"])))
}

fn json_string(value: &impl Serialize) -> Result<String, CliError> {
    serde_json::to_string_pretty(value)
        .map(|value| format!("{value}\n"))
        .map_err(|error| CliError::new("ERROR", error.to_string()))
}

fn optional_object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Value {
    let mut object = Map::new();
    for (key, value) in fields {
        if let Some(value) = value {
            object.insert(key.to_string(), value);
        }
    }
    Value::Object(object)
}

fn markdown_table(headers: &[&str], rows: &[Value], keys: &[&str]) -> String {
    let mut output = format!("| {} |\n| {} |", headers.join(" | "), vec!["---"; headers.len()].join(" | "));
    for row in rows {
        output.push_str(&format!(
            "\n| {} |",
            keys.iter().map(|key| format_cell(&row[*key])).collect::<Vec<_>>().join(" | ")
        ));
    }
    output
}

fn csv_table(headers: &[&str], rows: &[Value]) -> String {
    let mut output = format!("{}\n", headers.join(","));
    for row in rows {
        output.push_str(&format!(
            "{}\n",
            headers.iter().map(|key| csv_cell(&format_cell(&row[*key]))).collect::<Vec<_>>().join(",")
        ));
    }
    output
}

fn format_cell(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.replace('|', "\\|").replace('\n', " "),
        Value::Bool(value) => value.to_string(),
        other => other.to_string(),
    }
}

fn csv_cell(value: &str) -> String {
    if value.contains([',', '"', '\n']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn usage() -> &'static str {
    "Usage:\n  dbx doctor [--json]\n  dbx capabilities [--json]\n  dbx agent setup [--skills-dir path] [--force] [--json]\n  dbx agent status [--skills-dir path] [--json]\n  dbx connections list [--json]\n  dbx schema list <connection> [--schema name] [--json]\n  dbx schema describe <connection> <table> [--schema name] [--json]\n  dbx query <connection> <sql> [--file path] [--limit n] [--timeout 10s] [--allow-writes] [--allow-dangerous-sql] [--json]\n  dbx transfer preview <source> <source-database> <source-schema> <target> <target-database> <target-schema> --tables a,b [--content structure_and_data|structure_only|data_only] [--mode append|overwrite|upsert|skip_duplicates] [--create-table] [--transaction-per-table] [--json]\n  dbx transfer start <source> <source-database> <source-schema> <target> <target-database> <target-schema> --tables a,b --confirm [--content structure_and_data|structure_only|data_only] [--mode append|overwrite|upsert|skip_duplicates] [--create-table] [--batch-size n] [--transaction-per-table] [--skip-target-foreign-key-checks] [--timeout 1m] [--json]\n  dbx transfer status <transfer_id> [--json]\n  dbx transfer cancel <transfer_id> [--json]\n  dbx context <connection> [--schema name] [--tables a,b] [--max-tables n] [--json]\n  dbx dbml <connection> [--out path] [--notes path] [--schema name] [--database name] [--tables a,b]\n  dbx docs <connection> [--out path] [--notes path] [--lang code] [--schema name] [--database name] [--tables a,b]\n  dbx open <connection> <table> [--schema name] [--database name] [--json]"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_notes_file_accepts_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("notes.json");
        std::fs::write(&path, "{}").expect("write");
        assert!(require_notes_file(&path).is_ok());
    }

    #[test]
    fn require_notes_file_rejects_a_mistyped_path() {
        // The regression: without this, `--notes ./typo.json` emitted DBML with
        // every note missing and printed nothing, indistinguishable from a
        // database that genuinely has no documentation.
        let dir = tempfile::tempdir().expect("tempdir");
        let error = require_notes_file(&dir.path().join("typo.json")).expect_err("missing file must error");
        assert_eq!(error.code, "NOTES_NOT_FOUND");
        assert!(error.message.contains("typo.json"), "message names the path: {}", error.message);
    }
    use async_trait::async_trait;
    use dbx_core::{
        agent_events::ToolResult,
        agent_tools::AgentSqlPermissions,
        storage::{McpConnectionPolicy, McpDatabasePolicy, McpDatabaseScope, McpGlobalPolicy, Storage},
    };
    use dbx_mcp::{backend::new_connection_config, mongo::MongoCommand};

    struct MongoBackend {
        connection: ConnectionConfig,
        policy: McpGlobalPolicy,
        executed_targets: std::sync::Mutex<Vec<String>>,
    }

    impl MongoBackend {
        fn new() -> Self {
            Self::with_policy(McpGlobalPolicy::default())
        }

        fn with_policy(policy: McpGlobalPolicy) -> Self {
            Self {
                connection: new_connection_config(
                    "mongo-test".to_string(),
                    "local-mongo".to_string(),
                    DatabaseType::MongoDb,
                    "127.0.0.1".to_string(),
                    27017,
                    String::new(),
                    String::new(),
                    Some("test".to_string()),
                    false,
                    None,
                )
                .unwrap(),
                policy,
                executed_targets: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn executed_targets(&self) -> Vec<String> {
            self.executed_targets.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl DbxBackend for MongoBackend {
        async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
            Ok(self.policy.clone())
        }

        async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
            Ok(vec![self.connection.clone()])
        }

        async fn execute_agent_tool(
            &self,
            _connection: &ConnectionConfig,
            _database: &str,
            _tool_name: &str,
            _arguments: Value,
            _permissions: AgentSqlPermissions,
        ) -> ToolResult {
            panic!("Mongo CLI queries must not fall through to agent SQL execution")
        }

        async fn execute_mongo_command(
            &self,
            _connection: &ConnectionConfig,
            database: &str,
            command: &MongoCommand,
        ) -> Result<QueryResult, String> {
            self.executed_targets.lock().unwrap().push(command.target_database().unwrap_or(database).to_string());
            let affected_rows = if matches!(command, MongoCommand::Insert { collection, .. } if collection == "products")
            {
                2
            } else {
                1
            };
            Ok(empty_query_result(affected_rows))
        }

        async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
            Ok(config)
        }

        async fn update_connection_credentials_for_mcp(
            &self,
            _update: dbx_core::storage::McpConnectionCredentialUpdate,
        ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
            Err("not exercised".to_string())
        }

        async fn duplicate_connection_for_mcp(
            &self,
            _source_id: &str,
            _copy_id: &str,
            _copy_name: &str,
        ) -> Result<ConnectionConfig, String> {
            Err("not exercised".to_string())
        }

        async fn remove_connection_for_mcp(&self, _connection_id: &str) -> Result<bool, String> {
            Ok(true)
        }
    }

    fn empty_query_result(affected_rows: u64) -> QueryResult {
        QueryResult {
            columns: Vec::new(),
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            spatial_values: vec![],
            rows: Vec::new(),
            affected_rows,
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

    struct SqlBackend {
        connection: ConnectionConfig,
        policy: McpGlobalPolicy,
        executed: std::sync::Mutex<Vec<String>>,
        /// Desktop's reply to a bridge call; `None` = Desktop not running.
        bridge_reply: Option<&'static str>,
    }

    impl SqlBackend {
        fn new(policy: McpGlobalPolicy) -> Self {
            Self::with_connection(
                policy,
                new_connection_config(
                    "sql-test".to_string(),
                    "local-mysql".to_string(),
                    DatabaseType::Mysql,
                    "127.0.0.1".to_string(),
                    3306,
                    String::new(),
                    String::new(),
                    Some("app".to_string()),
                    false,
                    None,
                )
                .unwrap(),
            )
        }

        fn with_connection(policy: McpGlobalPolicy, connection: ConnectionConfig) -> Self {
            Self { connection, policy, executed: std::sync::Mutex::new(Vec::new()), bridge_reply: None }
        }

        fn executed_sql(&self) -> Vec<String> {
            self.executed.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl DbxBackend for SqlBackend {
        async fn load_mcp_global_policy(&self) -> Result<McpGlobalPolicy, String> {
            Ok(self.policy.clone())
        }

        async fn load_connections(&self) -> Result<Vec<ConnectionConfig>, String> {
            Ok(vec![self.connection.clone()])
        }

        async fn execute_agent_tool(
            &self,
            _connection: &ConnectionConfig,
            _database: &str,
            _tool_name: &str,
            _arguments: Value,
            _permissions: AgentSqlPermissions,
        ) -> ToolResult {
            panic!("CLI queries must not fall through to agent SQL execution")
        }

        async fn execute_query(
            &self,
            _connection: &ConnectionConfig,
            _database: &str,
            sql: &str,
            _max_rows: Option<usize>,
            _timeout_secs: Option<u64>,
        ) -> Result<QueryResult, String> {
            self.executed.lock().unwrap().push(sql.to_string());
            Ok(empty_query_result(1))
        }

        async fn add_connection_for_mcp(&self, config: ConnectionConfig) -> Result<ConnectionConfig, String> {
            Ok(config)
        }

        async fn update_connection_credentials_for_mcp(
            &self,
            _update: dbx_core::storage::McpConnectionCredentialUpdate,
        ) -> Result<dbx_core::storage::McpUpdateConnectionsResult, String> {
            Err("not exercised".to_string())
        }

        async fn duplicate_connection_for_mcp(
            &self,
            _source_id: &str,
            _copy_id: &str,
            _copy_name: &str,
        ) -> Result<ConnectionConfig, String> {
            Err("not exercised".to_string())
        }

        async fn remove_connection_for_mcp(&self, _connection_id: &str) -> Result<bool, String> {
            Ok(true)
        }

        async fn bridge_request(&self, _path: &str, _body: Value) -> Result<(), String> {
            Err(self.bridge_reply.map_or_else(|| DBX_NOT_RUNNING_MESSAGE.to_string(), str::to_string))
        }
    }

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn parses_existing_json_and_query_flags() {
        let flags =
            parse_flags(&args(&["query", "local", "select 1", "--limit", "50", "--timeout", "10s", "--json"])).unwrap();
        assert_eq!(flags.args, args(&["query", "local", "select 1"]));
        assert_eq!(flags.max_rows, Some(50));
        assert_eq!(flags.timeout_ms, Some(10_000));
        assert!(flags.format == OutputFormat::Json);
    }

    #[test]
    fn parses_agent_skill_setup_flags() {
        let flags =
            parse_flags(&args(&["agent", "setup", "--skills-dir", "/tmp/skills", "--force", "--json"])).unwrap();
        assert_eq!(flags.args, args(&["agent", "setup"]));
        assert_eq!(flags.skills_dir.as_deref(), Some(std::path::Path::new("/tmp/skills")));
        assert!(flags.force);
        assert_eq!(flags.format, OutputFormat::Json);
    }

    #[test]
    fn agent_commands_appear_in_usage_text() {
        assert!(usage().contains("dbx agent setup"));
        assert!(usage().contains("dbx agent status"));
    }

    #[test]
    fn rejects_agent_only_flags_for_other_commands() {
        let force = parse_flags(&args(&["query", "local", "select 1", "--force"])).unwrap();
        assert_eq!(validate_agent_only_flags(&force).unwrap_err().code, "INVALID_OPTION");

        let skills_dir = parse_flags(&args(&["doctor", "--skills-dir", "/tmp/skills"])).unwrap();
        assert_eq!(validate_agent_only_flags(&skills_dir).unwrap_err().code, "INVALID_OPTION");
    }

    #[test]
    fn preserves_double_dash_sql() {
        let flags = parse_flags(&args(&["query", "local", "--json", "--", "-- comment\nselect 1"])).unwrap();
        assert_eq!(flags.args, args(&["query", "local", "-- comment\nselect 1"]));
    }

    #[test]
    fn rejects_unknown_options_with_stable_code() {
        let error = parse_flags(&args(&["connections", "list", "--wat"])).unwrap_err();
        assert_eq!(error.code, "UNKNOWN_OPTION");
    }

    #[test]
    fn formats_csv_using_existing_escaping_rules() {
        let rows = vec![json!({ "name": "alpha,beta", "value": "a\"b" })];
        assert_eq!(csv_table(&["name", "value"], &rows), "name,value\n\"alpha,beta\",\"a\"\"b\"\n");
    }

    #[test]
    fn dangerous_sql_requires_explicit_permission() {
        let risk = classify_sql_risk_for_database("drop table users", DatabaseType::Postgres).unwrap();
        assert_eq!(risk, SqlRisk::Ddl);
    }

    #[test]
    fn format_query_renders_server_messages_in_table_output() {
        let mut result = QueryResult {
            columns: Vec::new(),
            column_types: Vec::new(),
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: vec![],
            raw_key_cells: Vec::new(),
            spatial_values: vec![],
            rows: Vec::new(),
            affected_rows: 1,
            execution_time_ms: 0,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: vec![
                QueryMessage {
                    severity: "notice".to_string(),
                    message: "hello world".to_string(),
                    code: Some("00000".to_string()),
                    detail: None,
                    hint: Some("use a table".to_string()),
                },
                QueryMessage {
                    severity: "WARNING".to_string(),
                    message: "careful".to_string(),
                    code: None,
                    detail: None,
                    hint: None,
                },
            ],
        };
        let output = format_query("local", &result, OutputFormat::Table).unwrap();
        assert_eq!(
            output,
            "Query executed. 1 row(s) affected.\nNOTICE: hello world (code: 00000, hint: use a table)\nWARNING: careful\n"
        );

        let output = format_query("local", &result, OutputFormat::Json).unwrap();
        let value: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(
            value["messages"],
            json!([
                { "severity": "notice", "message": "hello world", "code": "00000", "hint": "use a table" },
                { "severity": "WARNING", "message": "careful" },
            ])
        );

        result.messages = Vec::new();
        let output = format_query("local", &result, OutputFormat::Table).unwrap();
        assert_eq!(output, "Query executed. 1 row(s) affected.\n");

        let output = format_query("local", &result, OutputFormat::Json).unwrap();
        let value: Value = serde_json::from_str(&output).unwrap();
        assert!(value.get("messages").is_none());
    }

    #[test]
    fn format_query_preserves_exact_decimal_values_in_json_table_and_csv() {
        let value = "9007199254740993.123456789012";
        let result = QueryResult {
            columns: vec!["amount".to_string()],
            column_types: vec!["NUMBER(38,12)".to_string()],
            deferred_large_value_cells: Vec::new(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            raw_key_cells: Vec::new(),
            spatial_values: Vec::new(),
            rows: vec![vec![serde_json::from_str(value).unwrap()]],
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

        let json_output = format_query("local", &result, OutputFormat::Json).unwrap();
        let json_value: Value = serde_json::from_str(&json_output).unwrap();
        assert_eq!(json_value["rows"][0]["amount"].as_number().unwrap().as_str(), value);
        assert!(format_query("local", &result, OutputFormat::Table).unwrap().contains(value));
        assert!(format_query("local", &result, OutputFormat::Csv).unwrap().contains(value));
    }

    #[tokio::test]
    async fn open_reports_dbx_not_running_only_when_desktop_is_unreachable() {
        for (reply, code, message) in [
            (None, "DBX_NOT_RUNNING", DBX_NOT_RUNNING_MESSAGE),
            (Some("Connection not found"), "ERROR", "Connection not found"),
        ] {
            let mut backend = SqlBackend::new(McpGlobalPolicy::default());
            backend.bridge_reply = reply;
            let flags = parse_flags(&args(&["open", "missing", "users", "--json"])).unwrap();
            let error = run_with_backend(&backend, flags).await.unwrap_err();
            assert_eq!((error.code, error.message.as_str()), (code, message));
        }
    }

    #[tokio::test]
    async fn routes_legacy_mongo_insert_through_shared_mongo_backend() {
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.products.insert([{name: 'first'}, {name: 'second'}])",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let output = run_with_backend(&MongoBackend::new(), flags).await.unwrap();
        let value: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(value["connection"], "local-mongo");
        assert_eq!(value["row_count"], 2);
        assert_eq!(value["columns"], json!([]));
    }

    #[tokio::test]
    async fn blocks_mongo_writes_without_explicit_permission() {
        let flags =
            parse_flags(&args(&["query", "local-mongo", "db.products.insertOne({name: 'demo'})", "--json"])).unwrap();
        let error = run_with_backend(&MongoBackend::new(), flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
    }

    #[tokio::test]
    async fn read_only_access_policy_blocks_flagged_ddl() {
        let backend = SqlBackend::new(McpGlobalPolicy { read_only: true, ..Default::default() });
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "create temporary table mysql._dbx_probe(x int)",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn write_access_policy_blocks_flagged_ddl() {
        let backend = SqlBackend::new(McpGlobalPolicy::default());
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "create temporary table _dbx_probe(x int)",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn write_access_policy_allows_flagged_write() {
        let backend = SqlBackend::new(McpGlobalPolicy::default());
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "update users set name = 'Ada' where id = 1",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    #[tokio::test]
    async fn full_access_policy_allows_flagged_ddl() {
        let backend = SqlBackend::new(McpGlobalPolicy { allow_dangerous_sql: true, ..Default::default() });
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "create temporary table _dbx_probe(x int)",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ]))
        .unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    #[tokio::test]
    async fn read_only_connection_blocks_flagged_write() {
        let mut connection = SqlBackend::new(McpGlobalPolicy::default()).connection;
        connection.read_only = true;
        let backend = SqlBackend::with_connection(
            McpGlobalPolicy { allow_dangerous_sql: true, ..Default::default() },
            connection,
        );
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "update users set name = 'Ada' where id = 1",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn read_only_access_policy_still_allows_reads() {
        let backend = SqlBackend::new(McpGlobalPolicy { read_only: true, ..Default::default() });
        let flags = parse_flags(&args(&["query", "local-mysql", "select 1", "--json"])).unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    fn database_read_only_policy() -> McpGlobalPolicy {
        McpGlobalPolicy {
            connection_policies: vec![McpConnectionPolicy {
                connection_id: "sql-test".to_string(),
                read_only: false,
                allow_dangerous_sql: true,
                execution_mode_configured: true,
                execution_mode_policy_version: Some(dbx_core::mcp_policy::MCP_EXECUTION_POLICY_VERSION),
                database_scope: Default::default(),
                allowed_databases: Vec::new(),
                database_policies: vec![McpDatabasePolicy {
                    database_name: "app".to_string(),
                    read_only: true,
                    allow_dangerous_sql: false,
                }],
                allow_salesforce_dml: false,
            }],
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn database_read_only_policy_blocks_flagged_write() {
        let backend = SqlBackend::new(database_read_only_policy());
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "update users set name = 'Ada' where id = 1",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn database_policy_blocks_cross_database_write() {
        let backend = SqlBackend::new(database_read_only_policy());
        let flags = parse_flags(&args(&[
            "query",
            "local-mysql",
            "update app.users set name = 'Ada' where id = 1",
            "--database",
            "other",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn database_policy_blocks_cross_database_select() {
        let backend = SqlBackend::new(database_read_only_policy());
        let flags = parse_flags(&args(&["query", "local-mysql", "select * from other_db.users", "--json"])).unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn database_policy_allows_same_database_qualified_select() {
        let backend = SqlBackend::new(database_read_only_policy());
        let flags = parse_flags(&args(&["query", "local-mysql", "select * from app.users", "--json"])).unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    fn database_scope_policy(
        connection_id: &str,
        database_scope: McpDatabaseScope,
        allowed_databases: Vec<&str>,
    ) -> McpGlobalPolicy {
        McpGlobalPolicy {
            connection_policies: vec![McpConnectionPolicy {
                connection_id: connection_id.to_string(),
                read_only: false,
                allow_dangerous_sql: true,
                execution_mode_configured: true,
                execution_mode_policy_version: Some(dbx_core::mcp_policy::MCP_EXECUTION_POLICY_VERSION),
                database_scope,
                allowed_databases: allowed_databases.iter().map(|database| (*database).to_string()).collect(),
                database_policies: Vec::new(),
                allow_salesforce_dml: false,
            }],
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn selected_scope_without_database_policies_blocks_requested_database() {
        let backend = SqlBackend::new(database_scope_policy("sql-test", McpDatabaseScope::Selected, vec!["app"]));
        let flags = parse_flags(&args(&["query", "local-mysql", "select 1", "--database", "other", "--json"])).unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn selected_scope_without_database_policies_blocks_qualified_select() {
        let backend = SqlBackend::new(database_scope_policy("sql-test", McpDatabaseScope::Selected, vec!["app"]));
        let flags = parse_flags(&args(&["query", "local-mysql", "select * from other_db.users", "--json"])).unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn selected_scope_without_database_policies_allows_listed_database() {
        let backend = SqlBackend::new(database_scope_policy("sql-test", McpDatabaseScope::Selected, vec!["app"]));
        let flags = parse_flags(&args(&["query", "local-mysql", "select * from app.users", "--json"])).unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    #[tokio::test]
    async fn none_scope_without_database_policies_blocks_sql() {
        let backend = SqlBackend::new(database_scope_policy("sql-test", McpDatabaseScope::None, Vec::new()));
        let flags = parse_flags(&args(&["query", "local-mysql", "select 1", "--json"])).unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    #[tokio::test]
    async fn none_scope_without_database_policies_blocks_mongo() {
        let backend =
            MongoBackend::with_policy(database_scope_policy("mongo-test", McpDatabaseScope::None, Vec::new()));
        let flags = parse_flags(&args(&["query", "local-mongo", "db.users.find({})", "--json"])).unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_targets().is_empty());
    }

    fn postgres_backend(driver_profile: Option<&str>) -> SqlBackend {
        let mut connection = new_connection_config(
            "sql-test".to_string(),
            "local-postgres".to_string(),
            DatabaseType::Postgres,
            "127.0.0.1".to_string(),
            5432,
            String::new(),
            String::new(),
            Some("app".to_string()),
            false,
            None,
        )
        .unwrap();
        connection.driver_profile = driver_profile.map(str::to_string);
        SqlBackend::with_connection(database_read_only_policy(), connection)
    }

    #[tokio::test]
    async fn postgres_schema_qualified_select_stays_allowed() {
        // `public` is a schema in the active database, not another database.
        let backend = postgres_backend(None);
        let flags = parse_flags(&args(&["query", "local-postgres", "select * from public.users", "--json"])).unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_sql().len(), 1);
    }

    #[tokio::test]
    async fn postgres_cross_database_select_is_blocked() {
        // Compatible engines resolve three-part names as database.schema.table,
        // so the qualified read must be rejected under database rules.
        let backend = postgres_backend(Some("cockroachdb"));
        let flags = parse_flags(&args(&[
            "query",
            "local-postgres",
            "with c as (select id from app.public.users) select c.id, 2 from c, other.public.secrets s",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_sql().is_empty());
    }

    fn mongo_sibling_policy(
        allowed_databases: Vec<&str>,
        other_read_only: bool,
        other_allow_dangerous: bool,
    ) -> McpGlobalPolicy {
        McpGlobalPolicy {
            connection_policies: vec![McpConnectionPolicy {
                connection_id: "mongo-test".to_string(),
                read_only: false,
                allow_dangerous_sql: true,
                execution_mode_configured: true,
                execution_mode_policy_version: Some(dbx_core::mcp_policy::MCP_EXECUTION_POLICY_VERSION),
                database_scope: McpDatabaseScope::Selected,
                allowed_databases: allowed_databases.iter().map(|database| (*database).to_string()).collect(),
                database_policies: vec![
                    McpDatabasePolicy {
                        database_name: "test".to_string(),
                        read_only: false,
                        allow_dangerous_sql: true,
                    },
                    McpDatabasePolicy {
                        database_name: "other".to_string(),
                        read_only: other_read_only,
                        allow_dangerous_sql: other_allow_dangerous,
                    },
                ],
                allow_salesforce_dml: false,
            }],
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn sibling_write_uses_target_read_only_policy() {
        let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test", "other"], true, false));
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.getSiblingDB(\"other\").users.insertOne({name: 'demo'})",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_targets().is_empty());
    }

    #[tokio::test]
    async fn sibling_write_allowed_when_target_is_writable() {
        let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test", "other"], false, false));
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.getSiblingDB(\"other\").users.insertOne({name: 'demo'})",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_targets(), vec!["other".to_string()]);
    }

    #[tokio::test]
    async fn sibling_read_outside_selected_scope_is_blocked() {
        let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test"], true, false));
        let flags =
            parse_flags(&args(&["query", "local-mongo", "db.getSiblingDB(\"other\").users.find({})", "--json"]))
                .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_targets().is_empty());
    }

    #[tokio::test]
    async fn sibling_read_in_scope_allowed_despite_read_only_target() {
        let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test", "other"], true, false));
        let flags =
            parse_flags(&args(&["query", "local-mongo", "db.getSiblingDB(\"other\").users.find({})", "--json"]))
                .unwrap();
        run_with_backend(&backend, flags).await.unwrap();
        assert_eq!(backend.executed_targets(), vec!["other".to_string()]);
    }

    #[tokio::test]
    async fn sibling_dangerous_command_uses_target_policy() {
        // The active database allows dangerous commands, but `other` does not.
        let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test", "other"], false, false));
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.getSiblingDB(\"other\").users.drop()",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(backend.executed_targets().is_empty());
    }

    #[tokio::test]
    async fn sibling_write_to_production_target_is_blocked() {
        let mut backend = MongoBackend::new();
        backend.connection.production_databases = vec!["other".to_string()];
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.getSiblingDB(\"other\").users.insertOne({name: 'demo'})",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(error.message.contains("production"), "{}", error.message);
        assert!(backend.executed_targets().is_empty());
    }

    #[tokio::test]
    async fn sibling_aggregate_out_to_production_is_blocked() {
        let mut backend =
            MongoBackend::with_policy(McpGlobalPolicy { allow_dangerous_sql: true, ..Default::default() });
        backend.connection.production_databases = vec!["production".to_string()];
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.getSiblingDB(\"staging\").items.aggregate([{\"$out\": {\"db\": \"production\", \"coll\": \"archive\"}}])",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
        assert!(error.message.contains("production"), "{}", error.message);
        assert!(backend.executed_targets().is_empty());
    }

    #[tokio::test]
    async fn aggregate_cross_database_outputs_are_blocked_by_execution_scope() {
        for pipeline in [
            "[{\"$merge\": {\"into\": {\"db\": \"other\", \"coll\": \"items\"}}}]",
            "[{\"$out\": {\"db\": \"other\", \"coll\": \"items\"}}]",
        ] {
            let backend = MongoBackend::with_policy(mongo_sibling_policy(vec!["test", "other"], false, true));
            let flags = parse_flags(&args(&[
                "query",
                "local-mongo",
                &format!("db.items.aggregate({pipeline})"),
                "--allow-writes",
                "--allow-dangerous-sql",
                "--json",
            ]))
            .unwrap();
            let error = run_with_backend(&backend, flags).await.unwrap_err();
            assert_eq!(error.code, "SQL_BLOCKED", "{pipeline}");
            assert!(backend.executed_targets().is_empty(), "{pipeline}");
        }
    }

    #[tokio::test]
    async fn read_only_access_policy_blocks_flagged_mongo_write() {
        let backend = MongoBackend::with_policy(McpGlobalPolicy { read_only: true, ..Default::default() });
        let flags = parse_flags(&args(&[
            "query",
            "local-mongo",
            "db.products.insertOne({name: 'demo'})",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let error = run_with_backend(&backend, flags).await.unwrap_err();
        assert_eq!(error.code, "SQL_BLOCKED");
    }

    #[tokio::test]
    #[ignore = "requires DBX_MCP_TEST_MONGO_HOST and DBX_MCP_TEST_MONGO_PASSWORD"]
    async fn executes_legacy_mongo_insert_without_desktop_process() {
        let host = env::var("DBX_MCP_TEST_MONGO_HOST").expect("MongoDB host");
        let port = env::var("DBX_MCP_TEST_MONGO_PORT")
            .unwrap_or_else(|_| "27017".to_string())
            .parse::<u16>()
            .expect("MongoDB port");
        let password = env::var("DBX_MCP_TEST_MONGO_PASSWORD").expect("MongoDB password");
        let directory = tempfile::tempdir().expect("temporary data directory");
        let db_path = directory.path().join("dbx.db");
        let storage = Storage::open(&db_path).await.expect("open storage");
        let mut connection = new_connection_config(
            "mongo-cli-e2e".to_string(),
            "mongo-cli-e2e".to_string(),
            DatabaseType::MongoDb,
            host,
            port,
            "root".to_string(),
            password,
            Some("dbx_mcp_test".to_string()),
            false,
            None,
        )
        .unwrap();
        connection.url_params = Some("authSource=admin".to_string());
        storage.save_connections(&[connection]).await.expect("save connection");
        let backend = LocalBackend::open(&db_path).await.expect("open local backend");

        let cleanup = parse_flags(&args(&[
            "query",
            "mongo-cli-e2e",
            "db.items.deleteMany({_id: {$in: ['rust-cli-e2e-1', 'rust-cli-e2e-2']}})",
            "--allow-writes",
        ]))
        .unwrap();
        run_with_backend(&backend, cleanup).await.expect("initial cleanup");

        let insert = parse_flags(&args(&[
            "query",
            "mongo-cli-e2e",
            "db.items.insert([{_id: 'rust-cli-e2e-1', name: 'Ada'}, {_id: 'rust-cli-e2e-2', name: 'Grace'}])",
            "--allow-writes",
            "--json",
        ]))
        .unwrap();
        let inserted: Value = serde_json::from_str(&run_with_backend(&backend, insert).await.unwrap()).unwrap();
        assert_eq!(inserted["row_count"], 2);

        let find = parse_flags(&args(&[
            "query",
            "mongo-cli-e2e",
            "db.items.find({_id: {$in: ['rust-cli-e2e-1', 'rust-cli-e2e-2']}}).sort({_id: 1})",
            "--json",
        ]))
        .unwrap();
        let found: Value = serde_json::from_str(&run_with_backend(&backend, find).await.unwrap()).unwrap();
        assert_eq!(found["row_count"], 2);
        assert_eq!(found["rows"][0]["name"], "Ada");
        assert_eq!(found["rows"][1]["name"], "Grace");

        let cleanup = parse_flags(&args(&[
            "query",
            "mongo-cli-e2e",
            "db.items.deleteMany({_id: {$in: ['rust-cli-e2e-1', 'rust-cli-e2e-2']}})",
            "--allow-writes",
        ]))
        .unwrap();
        run_with_backend(&backend, cleanup).await.expect("final cleanup");
    }

    #[test]
    fn parses_the_out_flag() {
        let flags = parse_flags(&args(&["dbml", "local", "--out", "schema.dbml"])).expect("parse");
        assert_eq!(flags.args, args(&["dbml", "local"]));
        assert_eq!(flags.out.as_deref(), Some(std::path::Path::new("schema.dbml")));
    }

    #[test]
    fn out_requires_a_value() {
        let error = parse_flags(&args(&["dbml", "local", "--out"])).expect_err("should fail");
        assert_eq!(error.code, "INVALID_OPTION");
    }

    #[test]
    fn parses_the_notes_flag() {
        let flags = parse_flags(&args(&["dbml", "local", "--notes", "docs/dbx-docs.json"])).expect("parse");
        assert_eq!(flags.args, args(&["dbml", "local"]));
        assert_eq!(flags.notes.as_deref(), Some(std::path::Path::new("docs/dbx-docs.json")));
    }

    #[test]
    fn notes_requires_a_value() {
        let error = parse_flags(&args(&["dbml", "local", "--notes"])).expect_err("should fail");
        assert_eq!(error.code, "INVALID_OPTION");
    }

    #[test]
    fn notes_appears_in_the_usage_text() {
        assert!(usage().contains("--notes"), "got: {}", usage());
    }

    #[test]
    fn dbml_appears_in_the_usage_text() {
        assert!(usage().contains("dbx dbml <connection>"), "got: {}", usage());
    }

    #[test]
    fn parses_the_lang_flag() {
        let flags = parse_flags(&args(&["docs", "local", "--lang", "zh-CN"])).expect("parse");
        assert_eq!(flags.args, args(&["docs", "local"]));
        assert_eq!(flags.lang.as_deref(), Some("zh-CN"));
    }

    #[test]
    fn lang_requires_a_value() {
        parse_flags(&args(&["docs", "local", "--lang"])).expect_err("should fail");
    }

    #[test]
    fn docs_appears_in_the_usage_text() {
        assert!(usage().contains("dbx docs <connection>"), "got: {}", usage());
    }
}
