//! What the menus of tables do: statements to start from, the structure as a text, copies of
//! a table and its upkeep.
//!
//! The web client's own code writes the statements and the texts, bundled in
//! js/web-tables.js, so both clients give the same. It asks for columns and DDL, which are
//! read here.

use std::sync::Arc;
use std::time::Instant;

use dbx_core::connection::AppState;
use dbx_core::db_admin_sql::{
    MysqlAutoIncrementSqlOptions, VacuumTableSqlOptions, build_copy_table_data_sql,
    build_duplicate_table_structure_sql, build_mysql_auto_increment_sql, build_mysql_rename_database_sql,
    build_rename_database_preflight_sql, build_vacuum_table_sql,
};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::object_source_sql::build_view_ddl_sql;
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed, execute_sql_statement};
use dbx_core::schema;
use dbx_core::sql_dialect::quote_table_identifier;
use dbx_core::table_structure_sql::build_create_table_sql_plan_with_dialect_options;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::history::record_statement;
use crate::hosted::{Asked, Hosted};
use crate::session::{Session, Target};
use crate::tasks::Task;
use crate::tree::{ObjectRequest, query_schema, statement_schema};

pub(crate) const SOURCE: &str = include_str!("../js/web-tables.js");
/// The formatter calls itself for nested SQL, deeper than the caller's stack may allow.
const STACK: usize = 6 << 20;
const CANCELLED: &str = "Copying cancelled";

/// A request for the script, which has an action of its own; see js/web-tables.ts.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Writing {
    connection_id: String,
    #[serde(flatten)]
    request: serde_json::Map<String, Value>,
}

/// Work on a table that changes none of its rows.
#[derive(Deserialize)]
pub(crate) struct UpkeepRequest {
    #[serde(flatten)]
    object: ObjectRequest,
    work: Upkeep,
    #[serde(default)]
    full: bool,
    #[serde(default)]
    analyze: bool,
    /// The next number, for AUTO_INCREMENT.
    #[serde(default)]
    value: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Upkeep {
    Vacuum,
    Analyze,
    Check,
    Optimize,
    Repair,
    Reindex,
    AutoIncrement,
}

#[derive(Deserialize)]
pub(crate) struct CopyRequest {
    #[serde(flatten)]
    target: Target,
    copies: Vec<TableCopy>,
}

/// The statements that copy one table. Either can be missing.
#[derive(Deserialize)]
struct TableCopy {
    name: String,
    create: String,
    fill: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
enum CopyNews<'a> {
    Creating { name: &'a str },
    Filling { name: &'a str },
    Copied { name: &'a str, rows: Option<u64> },
    Failed { name: &'a str, error: &'a str, created: bool },
}

/// What can be done to the tables of a connection. The web client has the same for
/// PostgreSQL and MySQL, but for ANALYZE and REINDEX of PostgreSQL, and nothing for SQLite.
pub(crate) fn upkeep(config: &ConnectionConfig) -> Vec<Upkeep> {
    let profile = config.driver_profile.as_deref().unwrap_or_default().trim().to_lowercase();
    match config.db_type {
        DatabaseType::Postgres => vec![Upkeep::Vacuum, Upkeep::Analyze, Upkeep::Reindex],
        DatabaseType::Gaussdb
        | DatabaseType::Kwdb
        | DatabaseType::Kingbase
        | DatabaseType::Highgo
        | DatabaseType::Uxdb
        | DatabaseType::Vastbase
        | DatabaseType::Gbase8c
        | DatabaseType::OpenGauss => vec![Upkeep::Vacuum],
        DatabaseType::Sqlite => vec![Upkeep::Analyze, Upkeep::Reindex],
        DatabaseType::Goldendb => vec![Upkeep::AutoIncrement],
        // Other servers with the protocol of MySQL reject some of these statements.
        DatabaseType::Mysql => match profile.as_str() {
            "" | "mysql" | "mariadb" | "greatsql" => {
                vec![Upkeep::AutoIncrement, Upkeep::Analyze, Upkeep::Check, Upkeep::Optimize, Upkeep::Repair]
            }
            "tidb" | "oceanbase" | "tdsql" | "polardb" | "custom_mysql" | "dolt" | "goldendb" => {
                vec![Upkeep::AutoIncrement]
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn upkeep_statement(config: &ConnectionConfig, request: UpkeepRequest) -> Result<String, String> {
    if !upkeep(config).contains(&request.work) {
        return Err("This database does not have this kind of maintenance.".into());
    }
    let database_type = Some(config.db_type);
    let schema = statement_schema(config, &request.object.target);
    let name = request.object.name;
    let quote = |name: &str| quote_table_identifier(database_type, name);
    let table = match schema.as_deref().filter(|schema| !schema.is_empty()) {
        Some(schema) => format!("{}.{}", quote(schema), quote(&name)),
        None => quote(&name),
    };
    match request.work {
        Upkeep::Vacuum => build_vacuum_table_sql(VacuumTableSqlOptions {
            database_type,
            schema,
            table_name: name,
            full: request.full,
            analyze: request.analyze,
            identifier_quote: None,
        }),
        Upkeep::AutoIncrement => build_mysql_auto_increment_sql(MysqlAutoIncrementSqlOptions {
            database_type,
            driver_profile: config.driver_profile.clone(),
            schema: Some(request.object.target.database),
            table_name: name,
            value: request.value,
        }),
        Upkeep::Analyze if config.db_type != DatabaseType::Mysql => Ok(format!("ANALYZE {table};")),
        Upkeep::Reindex if config.db_type == DatabaseType::Postgres => Ok(format!("REINDEX TABLE {table};")),
        Upkeep::Reindex => Ok(format!("REINDEX {table};")),
        // The web client names the table alone: the statement runs in its database.
        Upkeep::Analyze => Ok(format!("ANALYZE TABLE {}", quote(&name))),
        Upkeep::Check => Ok(format!("CHECK TABLE {}", quote(&name))),
        Upkeep::Optimize => Ok(format!("OPTIMIZE TABLE {}", quote(&name))),
        Upkeep::Repair => Ok(format!("REPAIR TABLE {}", quote(&name))),
    }
}

/// A connection as a script gets it: it needs the type and the options, not the passwords.
pub(crate) fn for_script(config: &ConnectionConfig) -> Result<Value, String> {
    let mut known = config.clone();
    known.password.clear();
    known.transport_layers.clear();
    json(known)
}

impl Session {
    pub(crate) fn table_upkeep(&self, request: UpkeepRequest) -> Result<String, String> {
        let config = self.connection(&request.object.target.connection_id)?;
        upkeep_statement(&config, request)
    }

    /// Write something about tables of one connection.
    pub(crate) fn write_tables(&self, writing: Writing) -> Result<Box<RawValue>, String> {
        let config = self.connection(&writing.connection_id)?;
        let mut request = writing.request;
        request.insert("connection".into(), for_script(&config)?);
        let database = request.get("tables").and_then(|tables| tables[0]["database"].as_str()).map(String::from);
        let id = writing.connection_id;
        let quote = self.run(move |state| async move {
            // Most servers have only the one of their type, which the script knows.
            state.connection_identifier_quote(&id, database.as_deref()).await
        })?;
        if let Some(quote) = quote {
            request.insert("identifierQuote".into(), quote.into());
        }
        let request = Value::from(request).to_string();

        let work = || {
            let script = Hosted::load(SOURCE, "webTables", STACK)?;
            self.wait(script.complete(request, async |asked| answer(&self.state, &config, asked).await))
        };
        let reply = std::thread::scope(|scope| {
            let thread = std::thread::Builder::new().stack_size(2 * STACK).spawn_scoped(scope, work);
            thread.map_err(|error| error.to_string())?.join().map_err(|_| "The script stopped".to_string())?
        })?;
        RawValue::from_string(reply).map_err(|error| error.to_string())
    }

    /// Copy tables, one after the other. One that fails does not keep the others from being
    /// copied; they are told one by one, and the task ends well.
    pub(crate) fn copy_tables(&self, request: CopyRequest) -> Result<String, String> {
        self.start(|state, task| async move {
            for copy in &request.copies {
                let name = copy.name.as_str();
                match copy.run(&state, &task, &request.target).await {
                    Ok(rows) => task.tell(&CopyNews::Copied { name, rows }),
                    Err((error, created)) => task.tell(&CopyNews::Failed { name, error: &error, created }),
                }
                if task.cancellation.is_cancelled() {
                    return Err(CANCELLED.into());
                }
            }
            Ok(())
        })
    }
}

impl TableCopy {
    /// Copy the table and return how many rows it has got, or why not and whether there is a
    /// new table nevertheless.
    async fn run(&self, state: &Arc<AppState>, task: &Task, target: &Target) -> Result<Option<u64>, (String, bool)> {
        let name = self.name.as_str();
        let create = !self.create.is_empty();
        if create {
            task.report(&CopyNews::Creating { name });
            // It is not cancelled: nobody could tell then whether there is a table.
            execute(state, target, name, &self.create, None).await.map_err(|error| (error, false))?;
        }
        if self.fill.is_empty() {
            return Ok(None);
        }
        if task.cancellation.is_cancelled() {
            return Err((CANCELLED.into(), create));
        }
        task.report(&CopyNews::Filling { name });
        let stop = Some(task.cancellation.clone());
        execute(state, target, name, &self.fill, stop).await.map(Some).map_err(|error| (error, create))
    }
}

/// Run statements as the user's own, without a limit of time, and return the rows the last
/// of them wrote.
async fn execute(
    state: &Arc<AppState>,
    target: &Target,
    name: &str,
    sql: &str,
    stop: Option<tokio_util::sync::CancellationToken>,
) -> Result<u64, String> {
    let started = Instant::now();
    let options = QueryExecutionOptions { timeout_secs: Some(0), ..Default::default() };
    let (id, database) = (&target.connection_id, &target.database);
    let schema = target.schema.as_deref().filter(|schema| !schema.is_empty());
    let results = execute_multi_core_with_options_for_client_typed(state, id, database, sql, schema, stop, options)
        .await
        .map_err(crate::query::query_error);
    let result = results.and_then(|results| match results.iter().find(|result| result.execution_error) {
        Some(failed) => Err(crate::query::statement_error(failed)),
        None => Ok(results.last().map_or(0, |result| result.result.affected_rows)),
    });
    record_statement(state, target, sql, name, started.elapsed(), &result).await;
    result
}

/// What only needs the core and no database.
fn compose(asked: &Asked) -> Option<Result<Value, String>> {
    let composed = match asked.method.as_str() {
        "buildCreateTableSql" => argument(asked, 0)
            .and_then(|table| json(build_create_table_sql_plan_with_dialect_options(table, None, Default::default()))),
        "buildDuplicateTableStructureSql" => {
            argument(asked, 0).and_then(|copy| json(build_duplicate_table_structure_sql(copy)))
        }
        "buildRenameDatabasePreflightSql" => argument(asked, 0).and_then(|of: Value| {
            let name = of["databaseName"].as_str().unwrap_or_default();
            json(build_rename_database_preflight_sql(Some(DatabaseType::Mysql), name)?)
        }),
        "buildMysqlRenameDatabaseSql" => {
            argument(asked, 0).and_then(|rename| json(build_mysql_rename_database_sql(rename)?))
        }
        "buildCopyTableDataSql" => argument(asked, 0).and_then(|copy| json(build_copy_table_data_sql(copy))),
        "buildViewDdlSql" => argument(asked, 0).and_then(|view| json(build_view_ddl_sql(view))),
        _ => return None,
    };
    Some(composed)
}

/// Run a statement of the script's own. Most ask about the catalogue; a change goes to the history.
async fn ask_server(state: &Arc<AppState>, config: &ConnectionConfig, asked: &Asked) -> Result<Value, String> {
    let (id, database, sql) = (asked.text(0), asked.text(1), asked.text(2));
    let schema = Some(asked.text(3)).filter(|schema| !schema.is_empty());
    let started = Instant::now();
    let result = execute_sql_statement(state, id, database, sql, schema, None).await;
    if !sql.trim_start().to_uppercase().starts_with("SELECT") {
        let database = if database.is_empty() { config.database.clone().unwrap_or_default() } else { database.into() };
        let target = Target { connection_id: id.into(), database, schema: None };
        let written = result.as_ref().map(|result| result.affected_rows).map_err(Clone::clone);
        record_statement(state, &target, sql, "", started.elapsed(), &written).await;
    }
    json(result?)
}

/// Answer what the script wants to know.
pub(crate) async fn answer(state: &Arc<AppState>, config: &ConnectionConfig, asked: &Asked) -> Result<Value, String> {
    if let Some(composed) = compose(asked) {
        return composed;
    }
    if asked.method == "executeQuery" {
        return ask_server(state, config, asked).await;
    }
    // The others begin with the connection, the database, the schema and the table.
    let (id, database, table) = (asked.text(0), asked.text(1), asked.text(3));
    let schema = Some(asked.text(2).to_string()).filter(|schema| schema != database);
    let place = Target { connection_id: id.into(), database: database.into(), schema };
    let schema = &query_schema(&crate::tree::database_type(config), &place);
    match asked.method.as_str() {
        "getColumns" => json(schema::get_columns_core(state, id, database, schema, table).await?),
        "getTableComment" => json(schema::get_table_comment_core(state, id, database, schema, table).await?),
        "listIndexes" => json(schema::list_indexes_core(state, id, database, schema, table).await?),
        "listForeignKeys" => json(schema::list_foreign_keys_core(state, id, database, schema, table).await?),
        "listTriggers" => json(schema::list_triggers_core(state, id, database, schema, table).await?),
        "listForeignKeysForDatabase" => {
            json(schema::list_foreign_keys_for_database_core(state, id, database, schema).await?)
        }
        "listObjects" => {
            let kinds: Vec<String> = argument(asked, 3)?;
            json(schema::list_objects_core(state, id, database, schema, None, None, None, Some(&kinds), None).await?)
        }
        "getObjectSource" => {
            let kind = argument(asked, 4)?;
            json(schema::get_object_source_core(state, id, database, schema, table, kind, None, None).await?)
        }
        "getTableDisplayDdl" => {
            let kind = argument(asked, 4)?;
            json(schema::get_table_display_ddl_core(state, id, database, schema, table, kind).await?)
        }
        "getTableDdl" => {
            let (kind, portable, separate): (_, bool, bool) =
                (argument(asked, 4)?, argument(asked, 5)?, argument(asked, 6)?);
            let ddl = if portable {
                schema::get_table_export_ddl_core(state, id, database, schema, table, kind).await?
            } else {
                schema::get_table_ddl_core(state, id, database, schema, table, kind).await?
            };
            if !separate {
                return json(ddl);
            }
            let owner = Some(asked.text(7)).filter(|owner| !owner.is_empty());
            json(schema::separate_table_ddl_indexes_core(state, id, database, schema, table, &ddl, owner).await?)
        }
        other => Err(format!("Unknown question: {other}")),
    }
}

pub(crate) fn argument<T: DeserializeOwned>(asked: &Asked, index: usize) -> Result<T, String> {
    serde_json::from_value(asked.args.get(index).cloned().unwrap_or_default()).map_err(|error| error.to_string())
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn connection(changes: Value) -> ConnectionConfig {
        let mut config = json!({"id": "c", "name": "c", "db_type": "postgres", "host": "h", "port": 1, "username": "", "password": ""});
        config.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        serde_json::from_value(config).unwrap()
    }

    #[test]
    fn upkeep_is_written_for_the_servers_that_have_it() {
        let write = |config: Value, schema: &str, more: Value| {
            let mut request = json!({"connectionId": "c", "database": "shop", "schema": schema, "name": "a\"b`"});
            request.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            upkeep_statement(&connection(config), serde_json::from_value(request).unwrap())
        };
        let vacuum = json!({"work": "vacuum", "full": true, "analyze": true});
        assert_eq!(write(json!({}), "s", vacuum.clone()).unwrap(), "VACUUM FULL ANALYZE \"s\".\"a\"\"b`\";");
        assert_eq!(write(json!({}), "s", json!({"work": "reindex"})).unwrap(), "REINDEX TABLE \"s\".\"a\"\"b`\";");
        let sqlite = json!({"db_type": "sqlite"});
        assert_eq!(write(sqlite.clone(), "", json!({"work": "analyze"})).unwrap(), "ANALYZE \"shop\".\"a\"\"b`\";");
        assert!(write(sqlite, "", vacuum).is_err());
        let mysql = json!({"db_type": "mysql"});
        assert_eq!(write(mysql.clone(), "", json!({"work": "optimize"})).unwrap(), "OPTIMIZE TABLE `a\"b```");
        let number = json!({"work": "autoIncrement", "value": "7"});
        assert_eq!(
            write(mysql.clone(), "", number.clone()).unwrap(),
            "ALTER TABLE `shop`.`a\"b``` AUTO_INCREMENT = 7;"
        );
        assert!(write(mysql, "", json!({"work": "autoIncrement", "value": "0"})).is_err());
        let doris = json!({"db_type": "mysql", "driver_profile": "doris"});
        assert!(write(doris, "", number).is_err());
    }

    fn written(config: Value, mut request: Value) -> Result<Value, String> {
        request["connection"] = serde_json::to_value(connection(config)).unwrap();
        for table in request["tables"].as_array_mut().unwrap() {
            table["connectionId"] = "c".into();
            table["database"] = "shop".into();
            table["kind"] = "TABLE".into();
        }
        let columns = json!([
            {"name": "id", "data_type": "integer", "is_nullable": false, "column_default": null, "is_primary_key": true, "extra": "generated by default as identity"},
            {"name": "note", "data_type": "text", "is_nullable": true, "column_default": null, "is_primary_key": false, "extra": null, "comment": "a|b"},
        ]);
        let script = Hosted::load(SOURCE, "webTables", 1 << 20).unwrap();
        let reply = script.complete(request.to_string(), async |asked| match asked.method.as_str() {
            "getColumns" => Ok(columns.clone()),
            "getTableDdl" => Ok("CREATE TABLE \"s\".\"a\" (\"id\" integer)".into()),
            _ => compose(asked).unwrap(),
        });
        futures::executor::block_on(reply).map(|reply| serde_json::from_str(&reply).unwrap())
    }

    #[test]
    fn statements_and_texts_are_those_of_the_web_client() {
        let settings = json!({});
        let tables = json!([{"schema": "s", "name": "a"}]);
        let template = |kind: &str, rows: usize| {
            let request = json!({"action": "template", "kind": kind, "rows": rows, "identifierQuote": "\"", "settings": settings, "tables": tables});
            written(json!({"default_schema": "public"}), request).unwrap()["sql"].as_str().unwrap().to_string()
        };
        assert_eq!(template("SELECT", 1), "SELECT id, note\nFROM s.a;");
        assert!(template("INSERT", 1).starts_with("INSERT INTO s.a"), "{}", template("INSERT", 1));
        assert_eq!(template("INSERT", 3).matches("INSERT INTO").count(), 3);

        let labels = json!({"structureDocColumn": "Column", "structureDocType": "Type"});
        let request = json!({"action": "document", "format": "markdown", "labels": labels, "tables": tables});
        let text = written(json!({}), request).unwrap();
        assert!(text.as_str().unwrap().contains("| Column | Type |"), "{text}");
        assert!(text.as_str().unwrap().contains("| a\\|b |"), "{text}");

        let request = json!({"action": "names", "tables": tables});
        assert_eq!(written(json!({}), request).unwrap(), json!(["\"s\".\"a\""]));
    }

    #[test]
    fn a_copy_has_the_statements_of_what_was_chosen() {
        let clone = |config: Value, mode: &str| {
            let tables = json!([{"schema": "s", "name": "a", "target": "b"}]);
            written(config, json!({"action": "clone", "mode": mode, "settings": {}, "tables": tables})).unwrap()[0]
                .clone()
        };
        let both = clone(json!({}), "structure-and-data");
        assert!(both["create"].as_str().unwrap().starts_with("CREATE TABLE \"s\".\"b\" (LIKE"), "{both}");
        // The numbers of an identity column are copied too.
        assert!(both["fill"].as_str().unwrap().contains("OVERRIDING SYSTEM VALUE"), "{both}");
        assert_eq!(clone(json!({}), "structure-only")["fill"], "");
        assert_eq!(clone(json!({"db_type": "mysql"}), "data-only")["create"], "");
    }

    #[test]
    fn a_structure_has_the_options_of_its_database() {
        let structure = |schema: bool| {
            let preferences = json!({"compactDdlSql": true, "includeDdlStorage": false, "separateDdlIndexes": false, "includeDdlSchema": schema});
            let tables = json!([{"schema": "s", "name": "a"}]);
            written(
                json!({}),
                json!({"action": "structure", "settings": {}, "tables": tables, "preferences": preferences}),
            )
            .unwrap()
        };
        assert!(structure(true)["sql"].as_str().unwrap().contains("\"s\".\"a\""));
        assert!(!structure(false)["sql"].as_str().unwrap().contains("\"s\"."));
        assert_eq!(structure(true)["options"], json!(["includeDdlSchema"]));
    }

    #[test]
    fn the_menus_have_what_the_server_can_do() {
        let menus = |config: Value| -> Value {
            let request = json!({"action": "menus", "connection": config}).to_string();
            let script = Hosted::load(SOURCE, "webTables", STACK).unwrap();
            crate::hosted::read(
                tokio::runtime::Runtime::new()
                    .unwrap()
                    .block_on(script.complete(request, async |_| Err("?".into())))
                    .unwrap(),
            )
            .unwrap()
        };
        let has = |entries: &Value, name: &str| entries.as_array().unwrap().iter().any(|entry| entry == name);
        let mysql = menus(json!({"id": "c", "db_type": "mysql"}));
        for entry in ["charset", "rename", "ddl", "eachTable", "drop"] {
            assert!(has(&mysql["database"], entry), "{entry}");
        }
        let locked = menus(json!({"id": "c", "db_type": "mysql", "read_only": true}));
        for entry in ["charset", "rename", "eachTable", "drop", "createDatabase"] {
            assert!(!has(&locked["database"], entry), "{entry}");
        }
        assert!(!has(
            &menus(json!({"id": "c", "db_type": "mysql", "driver_profile": "doris"}))["database"],
            "eachTable"
        ));
        let postgres = menus(json!({"id": "c", "db_type": "postgres"}));
        assert!(has(&postgres["schema"], "aggregates") && has(&postgres["database"], "visibleSchemas"));
        assert_eq!(menus(json!({"id": "c", "db_type": "sqlite"}))["renames"], json!(["TABLE"]));
    }
}
