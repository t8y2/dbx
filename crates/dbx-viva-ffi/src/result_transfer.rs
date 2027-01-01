//! The rows of a result into a table of any connection: `QueryResultTransferDialog.vue` of
//! the web client. `dbx-core` writes the statements, as it does to move tables.
//!
//! A table that is made has the columns of the one the result was read from, where that is
//! known, and no indexes of it but the key.

use dbx_core::connection::AppState;
use dbx_core::db::ColumnInfo;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{connection_readonly_name, execute_statements_in_transaction_typed};
use dbx_core::schema::{get_columns_core, list_tables_core};
use dbx_core::sql_risk::{NOT_REPEATED, repeating_changes_data};
use dbx_core::transfer::{
    generate_comment_ddl, generate_create_table_ddl, generate_insert_typed, is_identity_column_extra,
    is_mysql_generated_column_extra, is_postgres_generated_always_identity_extra, is_postgres_generated_column_extra,
    kingbase_sequence_sync_statement, map_column_type, qualified_table,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::export::{CANCELLED, read_all};
use crate::partiql;
use crate::session::{Session, Target, configured};
use crate::table_structure_mysql::MysqlTable;
use crate::tree::{query_schema_of, statement_schema};

/// How many rows a statement has at most, and how long it is.
const BATCH_ROWS: usize = 200;
const BATCH_BYTES: usize = 512 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultTransfer {
    source: Target,
    /// The statement, which runs again when there are no `rows`.
    sql: String,
    rows: Option<Vec<Vec<Value>>>,
    /// How many columns the result has, and those that are written.
    width: usize,
    columns: Vec<MovedColumn>,
    /// The table all of the columns are of, when there is one.
    #[serde(default)]
    source_table: Option<SourceTable>,
    to: Target,
    table: String,
    create: bool,
    overwrite: bool,
    /// The user has named the columns, so none of them may be left out.
    mapped: bool,
}

#[derive(Deserialize)]
struct SourceTable {
    schema: String,
    name: String,
}

#[derive(Deserialize)]
struct MovedColumn {
    /// Its place in the result.
    at: usize,
    /// What it is called in the table.
    name: String,
    /// Its type in the result, and its name in the table it is from.
    kind: String,
    #[serde(default)]
    origin: Option<String>,
}

#[derive(Serialize)]
struct Moved {
    rows: usize,
    total: usize,
}

/// The statements of a transfer. A table is made by itself where the server commits that at
/// once.
struct Plan {
    create: Vec<String>,
    write: Vec<String>,
}

impl Session {
    /// Write a result to a table, as a task. Nothing is changed when it fails, and a table
    /// that was made for it is dropped again.
    pub(crate) fn transfer_result(&self, transfer: ResultTransfer) -> Result<String, String> {
        let source_type = self.database_type(&transfer.source.connection_id)?;
        self.start(move |state, task| async move {
            let to = transfer.to.clone();
            let config = configured(&state, &to.connection_id).await?;
            let kind = config.db_type;
            if !takes_results(kind) {
                return Err("This database cannot take a result in one transaction".into());
            }
            if let Some(name) = connection_readonly_name(&state, &to.connection_id).await {
                return Err(format!("Read-only mode: target connection '{name}' has read-only protection enabled."));
            }
            let schema = query_schema_of(&config, &to);
            let existing = tokio::select! {
                _ = task.cancellation.cancelled() => return Err(CANCELLED.into()),
                existing = look(&state, &transfer, kind, &schema) => existing?,
            };
            let rows = match &transfer.rows {
                Some(rows) => rows.clone(),
                None if repeating_changes_data(&transfer.sql, source_type) => {
                    return Err(NOT_REPEATED.into());
                }
                None if partiql::is_select(&transfer.sql, source_type) => return Err(partiql::NOT_WHOLE.into()),
                None => tokio::select! {
                    _ = task.cancellation.cancelled() => return Err(CANCELLED.into()),
                    rows = read_all(&state, &transfer.source, &transfer.sql) => rows?,
                },
            };
            if rows.iter().any(|row| row.len() != transfer.width) {
                return Err("The query result is incomplete. No data was written; rerun the query with a complete result before transferring.".into());
            }
            let total = rows.len();
            task.report(&Moved { rows: 0, total });
            let origin = origins(&state, &transfer).await;
            let schema = statement_schema(&config, &to).unwrap_or_default();
            let plan = plan(&transfer, &rows, source_type, origin, kind, existing, &schema)?;
            if task.cancellation.is_cancelled() {
                return Err("Transfer cancelled before writing to the target database.".into());
            }
            write(&state, &to, kind, &schema, &transfer.table, plan).await?;
            task.report(&Moved { rows: total, total });
            Ok(())
        })
    }
}

/// The databases that `execute_statements_in_transaction` has a transaction for: those of
/// `TRANSACTIONAL_TRANSFER_TYPES` in `queryResultTransfer.ts`.
pub(crate) fn takes_results(kind: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(
        kind,
        Mysql
            | Postgres
            | Sqlite
            | SqlServer
            | Oracle
            | OceanbaseOracle
            | Dameng
            | Yashandb
            | Kingbase
            | Highgo
            | Vastbase
            | H2
            | Db2
            | Iris
            | Goldendb
    )
}

/// Make sure of the table: it must not be there when it is to be made, and otherwise it has
/// columns, and can undo a part of what is written.
async fn look(
    state: &AppState,
    transfer: &ResultTransfer,
    kind: DatabaseType,
    schema: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let (to, table) = (&transfer.to, &transfer.table);
    let (id, database) = (&to.connection_id, &to.database);
    if transfer.create {
        let tables = list_tables_core(state, id, database, schema, None, None, None, None, None).await?;
        if tables.iter().any(|known| known.name.eq_ignore_ascii_case(table)) {
            return Err(format!(
                "The target table {table} already exists. Disable Create target table to write to it, or choose another table."
            ));
        }
        return Ok(Vec::new());
    }
    let columns = get_columns_core(state, id, database, schema, table).await?;
    if columns.is_empty() {
        return Err(format!("The target table {table} was not found"));
    }
    if matches!(kind, DatabaseType::Mysql | DatabaseType::Goldendb)
        && !MysqlTable::read(state, to, schema, table).await.engine.eq_ignore_ascii_case("InnoDB")
    {
        return Err("Writing to an existing MySQL table requires InnoDB so a failed transfer can roll back.".into());
    }
    Ok(columns)
}

/// What is known of the columns in the table they were read from. Without it there are only
/// the types of the result.
async fn origins(state: &AppState, transfer: &ResultTransfer) -> Vec<ColumnInfo> {
    let Some(table) = transfer.source_table.as_ref().filter(|_| transfer.create) else { return Vec::new() };
    let mut source = transfer.source.clone();
    if !table.schema.is_empty() {
        source.schema = Some(table.schema.clone());
    }
    let Ok(config) = configured(state, &source.connection_id).await else { return Vec::new() };
    let schema = query_schema_of(&config, &source);
    get_columns_core(state, &source.connection_id, &source.database, &schema, &table.name).await.unwrap_or_default()
}

fn plan(
    transfer: &ResultTransfer,
    rows: &[Vec<Value>],
    from: DatabaseType,
    origins: Vec<ColumnInfo>,
    to: DatabaseType,
    existing: Vec<ColumnInfo>,
    schema: &str,
) -> Result<Plan, String> {
    let table = transfer.table.as_str();
    let mut plan = Plan { create: Vec::new(), write: Vec::new() };
    let in_postgres =
        matches!(to, DatabaseType::Postgres | DatabaseType::Kingbase | DatabaseType::Highgo | DatabaseType::Vastbase);
    let mut columns = Vec::new(); // of the table, each with its place in the result
    if transfer.create {
        let known = |moved: &MovedColumn| {
            let name = moved.origin.as_ref()?;
            origins.iter().find(|column| column.name.eq_ignore_ascii_case(name)).cloned()
        };
        // A part of a key does not tell rows apart.
        let whole_key = origins.iter().filter(|column| column.is_primary_key).all(|key| {
            let mut moved = transfer.columns.iter().filter_map(|moved| moved.origin.as_ref());
            moved.any(|origin| origin.eq_ignore_ascii_case(&key.name))
        });
        for moved in &transfer.columns {
            let mut column = known(moved).unwrap_or_else(|| ColumnInfo {
                data_type: full_type(&moved.kind, from, rows.iter().map(|row| &row[moved.at])),
                is_nullable: true,
                ..blank()
            });
            column.name = moved.name.clone();
            column.is_primary_key &= whole_key;
            column.column_default = None; // of the source, where the functions in it are
            let mysql = |kind| matches!(kind, DatabaseType::Mysql | DatabaseType::Goldendb);
            if mysql(from) && !mysql(to) {
                let counts =
                    column.extra.as_deref().is_some_and(|extra| extra.to_lowercase().contains("auto_increment"));
                column.data_type = signed(&column.data_type, counts);
            }
            // A column goes on counting where a statement can give it values of its own. The
            // values of a computed one are copied.
            let counts = is_identity_column_extra(column.extra.as_deref())
                || column.extra.as_deref().is_some_and(|extra| extra.to_lowercase().contains("auto_increment"));
            if !counts || !(in_postgres || matches!(to, DatabaseType::Mysql | DatabaseType::Goldendb)) {
                column.extra = None;
            } else if in_postgres {
                column.extra = Some("auto_increment".into()); // and not always
            }
            columns.push((moved.at, column));
        }
        let infos: Vec<_> = columns.iter().map(|(_, column)| column.clone()).collect();
        let ddl = generate_create_table_ddl(&infos, table, "", schema, &to, &from, None, None);
        // A table somebody else makes meanwhile is not to be written to.
        let ddl = ddl.replacen("CREATE TABLE IF NOT EXISTS ", "CREATE TABLE ", 1);
        let start = ddl.find("CREATE TABLE ").unwrap_or_default();
        plan.create.push(ddl[start..].to_string());
        plan.create.extend(generate_comment_ddl(&infos, table, schema, &to, None));
        for (_, column) in &mut columns {
            column.data_type = map_column_type(&column.data_type, &from, &to);
        }
    } else {
        for moved in &transfer.columns {
            let found = column_named(&existing, &moved.name, to);
            let column = found
                .filter(|column| !transfer.mapped || !computed(column, to))
                .ok_or_else(|| format!("The target table has no writable column named {}.", moved.name))?;
            if !computed(column, to) {
                columns.push((moved.at, column.clone()));
            }
        }
        if transfer.overwrite {
            plan.write.push(format!("DELETE FROM {}", qualified_table(table, schema, &to, None)));
        }
    }
    if columns.is_empty() {
        return Err("The result contains no columns that can be written to the target table.".into());
    }
    let identity = |column: &ColumnInfo| is_identity_column_extra(column.extra.as_deref());
    let counted: Vec<_> = columns.iter().map(|(_, column)| column).filter(|column| counts(column)).collect();
    if !transfer.create && !in_postgres && counted.iter().any(|column| identity(column)) {
        return Err("This target driver cannot safely preserve explicit identity values and advance their sequence. No data was written.".into());
    }
    let names: Vec<_> = columns.iter().map(|(_, column)| column.name.clone()).collect();
    let types: Vec<_> = columns.iter().map(|(_, column)| Some(column.data_type.clone())).collect();
    let always = columns.iter().any(|(_, column)| is_postgres_generated_always_identity_extra(column.extra.as_deref()));
    for batch in rows.chunks(BATCH_ROWS) {
        let batch: Vec<Vec<_>> =
            batch.iter().map(|row| columns.iter().map(|(at, _)| row[*at].clone()).collect()).collect();
        insert(&mut plan.write, &batch, &|rows| {
            let sql = generate_insert_typed(&names, &types, rows, table, schema, &to, None);
            // The values of the result are wanted, and not new ones.
            if always { sql.replacen(") VALUES\n", ") OVERRIDING SYSTEM VALUE VALUES\n", 1) } else { sql }
        })?;
    }
    if in_postgres && !rows.is_empty() {
        let full = qualified_table(table, schema, &to, None);
        plan.write.extend(counted.iter().map(|column| kingbase_sequence_sync_statement(&full, &column.name)));
    }
    Ok(plan)
}

/// Add the statements for rows: one, or more where it would be too long.
fn insert(
    statements: &mut Vec<String>,
    rows: &[Vec<Value>],
    write: &dyn Fn(&[Vec<Value>]) -> String,
) -> Result<(), String> {
    let sql = write(rows);
    if sql.len() <= BATCH_BYTES {
        statements.push(sql);
        return Ok(());
    }
    if rows.len() == 1 {
        return Err("A single row exceeds the transfer statement size limit (512 KiB). Reduce the value size before transferring.".into());
    }
    let (first, rest) = rows.split_at(rows.len() / 2);
    insert(statements, first, write)?;
    insert(statements, rest, write)
}

/// Whether a sequence of its own gives a column its values, which has to go on after those
/// that are written.
fn counts(column: &ColumnInfo) -> bool {
    let counter = column.extra.as_deref().is_some_and(|extra| extra.to_lowercase().contains("auto_increment"));
    counter && column.is_primary_key
        || is_identity_column_extra(column.extra.as_deref())
        || column.column_default.as_deref().is_some_and(|default| default.to_lowercase().contains("nextval("))
}

fn computed(column: &ColumnInfo, kind: DatabaseType) -> bool {
    let extra = column.extra.as_deref();
    match kind {
        DatabaseType::Mysql | DatabaseType::Goldendb => is_mysql_generated_column_extra(extra),
        DatabaseType::SqlServer => {
            let base = column.data_type.to_lowercase();
            base == "timestamp"
                || base == "rowversion"
                || extra.is_some_and(|extra| extra.to_lowercase().contains("computed"))
        }
        _ => is_postgres_generated_column_extra(extra),
    }
}

fn column_named<'a>(columns: &'a [ColumnInfo], name: &str, kind: DatabaseType) -> Option<&'a ColumnInfo> {
    use DatabaseType::{Goldendb, Mysql, SqlServer, Sqlite};
    columns.iter().find(|column| column.name == name).or_else(|| {
        let folds = matches!(kind, Mysql | Goldendb | SqlServer | Sqlite);
        columns.iter().find(|column| folds && column.name.eq_ignore_ascii_case(name))
    })
}

fn blank() -> ColumnInfo {
    serde_json::from_value(serde_json::json!({
        "name": "", "data_type": "", "is_nullable": true, "column_default": null, "is_primary_key": false, "extra": null,
        "comment": null, "numeric_precision": null, "numeric_scale": null, "character_maximum_length": null,
    }))
    .expect("all of its fields are there")
}

/// A type of MySQL as another of its own that other databases have room for: one without a
/// sign as a longer one, and several bits as text. A column that counts has to stay a whole
/// number.
fn signed(kind: &str, counts: bool) -> String {
    let lower = kind.to_lowercase();
    if lower.starts_with("bit") && lower != "bit(1)" {
        return "longtext".into();
    }
    let Some(signed) = lower.split(" unsigned").next().filter(|signed| signed.len() < lower.len()) else {
        return kind.into();
    };
    match signed.split('(').next().unwrap_or_default() {
        "bigint" if !counts => "decimal(20,0)".into(),
        "int" | "integer" | "bigint" => "bigint".into(),
        "tinyint" | "smallint" | "mediumint" => "int".into(),
        _ => signed.into(),
    }
}

/// The type of a column of a result so that a table can have it. Results tell types without
/// their length, and a table would cut values to the usual one.
fn full_type<'a>(kind: &str, database: DatabaseType, values: impl Iterator<Item = &'a Value>) -> String {
    use DatabaseType::{Dameng, Goldendb, Mysql, OceanbaseOracle, Oracle, SqlServer, Yashandb};
    let mysql = matches!(database, Mysql | Goldendb);
    let oracle = matches!(database, Oracle | OceanbaseOracle | Dameng | Yashandb);
    let text = match database {
        SqlServer => "nvarchar(max)",
        _ if mysql => "longtext",
        _ if oracle => "clob",
        _ => "text",
    };
    let kind = kind.trim().to_lowercase();
    // The name of a type of the user can be anything, and means nothing elsewhere.
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '(' | ')' | ',' | '[' | ']');
    if kind.is_empty() || !kind.chars().all(plain) {
        return text.into();
    }
    match kind.as_str() {
        "varchar" | "char" | "nvarchar" | "nchar" | "varchar2" | "nvarchar2" | "character" | "character varying"
        | "bpchar" | "enum" | "set" | "name" | "unknown" | "null" => text.into(),
        "binary" | "varbinary" | "raw" | "long raw" => match database {
            SqlServer => "varbinary(max)".into(),
            _ if mysql => "longblob".into(),
            _ => "blob".into(),
        },
        "decimal" | "numeric" | "number" | "dec" => {
            // No more places than there are, as the whole part needs the room.
            let places = values.filter_map(|value| match value {
                Value::String(text) => Some(text.clone()),
                Value::Number(number) => Some(number.to_string()),
                _ => None,
            });
            let scale =
                places.map(|text| text.split_once('.').map_or(0, |(_, places)| places.len())).max().unwrap_or(0);
            format!("decimal({},{})", if mysql { 65 } else { 38 }, scale.min(30))
        }
        // Results do not tell that a number has no sign.
        "bigint" if mysql && values.into_iter().any(beyond_bigint) => "bigint unsigned".into(),
        "datetime" | "timestamp" | "time" if mysql => format!("{kind}(6)"),
        "bit" if mysql => "bit(64)".into(),
        _ => kind,
    }
}

fn beyond_bigint(value: &Value) -> bool {
    match value {
        Value::String(text) => text.parse::<i64>().is_err() && text.parse::<u64>().is_ok(),
        Value::Number(number) => !number.is_i64() && number.is_u64(),
        _ => false,
    }
}

async fn write(
    state: &AppState,
    to: &Target,
    kind: DatabaseType,
    schema: &str,
    table: &str,
    plan: Plan,
) -> Result<(), String> {
    let run = async |statements: &[String]| {
        if statements.is_empty() {
            return Ok(());
        }
        let schema = Some(schema).filter(|schema| !schema.is_empty());
        let (id, database) = (&to.connection_id, &to.database);
        let result = execute_statements_in_transaction_typed(state, id, database, statements, schema, None, None).await;
        result.map(|_| ()).map_err(crate::query::query_error)
    };
    if !commits_at_once(kind) {
        return run(&[plan.create, plan.write].concat()).await;
    }
    let Some((first, rest)) = plan.create.split_first() else { return run(&plan.write).await };
    // What exists from here on was made by this statement, and is ours to drop.
    run(std::slice::from_ref(first)).await?;
    let result = async {
        run(rest).await?;
        run(&plan.write).await
    };
    let Err(error) = result.await else { return Ok(()) };
    let full = qualified_table(table, schema, &kind, None);
    match run(&[format!("DROP TABLE {full}")]).await {
        Ok(()) => Err(error),
        Err(left) => Err(format!("Transfer failed: {error}. The temporary table {full} could not be removed: {left}.")),
    }
}

/// Whether a server commits when a table is made, so that no transaction takes it back.
fn commits_at_once(kind: DatabaseType) -> bool {
    use DatabaseType::*;
    matches!(kind, Mysql | Goldendb | Oracle | OceanbaseOracle | Dameng | Yashandb | H2)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn transfer(more: Value) -> ResultTransfer {
        let mut all = json!({
            "source": {"connectionId": "a", "database": "shop"}, "sql": "", "width": 2, "to": {"connectionId": "b", "database": "x"},
            "table": "copy", "create": true, "overwrite": false, "mapped": false,
            "columns": [{"at": 1, "name": "label", "kind": "varchar"}, {"at": 0, "name": "price", "kind": "decimal"}],
        });
        all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        serde_json::from_value(all).unwrap()
    }

    fn column(name: &str, kind: &str, extra: &str) -> ColumnInfo {
        let extra = Some(extra.to_string()).filter(|extra| !extra.is_empty());
        ColumnInfo { name: name.into(), data_type: kind.into(), extra, ..blank() }
    }

    #[test]
    fn a_table_is_made_with_room_for_the_values() {
        let rows = vec![vec![json!("12.345"), json!("it's")], vec![json!(null), json!(null)]];
        let plan =
            plan(&transfer(json!({})), &rows, DatabaseType::Mysql, vec![], DatabaseType::Mysql, vec![], "").unwrap();
        assert!(
            plan.create[0].starts_with("CREATE TABLE `copy` (\n  `label` longtext,\n  `price` decimal(65,3)"),
            "{}",
            plan.create[0]
        );
        assert_eq!(plan.write, ["INSERT INTO `copy` (`label`, `price`) VALUES\n('it''s', 12.345),\n(NULL, NULL)"]);
    }

    #[test]
    fn a_known_table_gives_its_types_and_its_whole_key() {
        let mut id = column("id", "int unsigned", "auto_increment");
        id.is_primary_key = true;
        let origins = vec![id, column("name", "varchar(40)", "")];
        let of = |first: &str| {
            transfer(json!({"sourceTable": {"schema": "", "name": "t"}, "columns": [
                {"at": 0, "name": "a", "kind": "int", "origin": first}, {"at": 1, "name": "b", "kind": "varchar", "origin": "name"}]}))
        };
        let made = plan(&of("id"), &[], DatabaseType::Mysql, origins.clone(), DatabaseType::Postgres, vec![], "public")
            .unwrap();
        assert!(
            made.create[0].contains("PRIMARY KEY (\"a\")") && made.create[0].contains("VARCHAR(40)"),
            "{}",
            made.create[0]
        );
        assert!(made.write.is_empty());
        let part =
            plan(&of("name"), &[], DatabaseType::Mysql, origins, DatabaseType::Postgres, vec![], "public").unwrap();
        assert!(!part.create[0].contains("PRIMARY KEY"), "{}", part.create[0]);
    }

    #[test]
    fn a_table_that_is_there_takes_what_it_can() {
        let rows = vec![vec![json!("1"), json!("x")]];
        let into = |mapped: bool, second: ColumnInfo| {
            let request = transfer(json!({"create": false, "overwrite": true, "mapped": mapped}));
            let existing = vec![column("price", "integer", "GENERATED ALWAYS AS IDENTITY"), second];
            plan(&request, &rows, DatabaseType::Mysql, vec![], DatabaseType::Postgres, existing, "public")
        };
        let plan = into(true, column("label", "text", "")).unwrap();
        assert_eq!(plan.write[0], "DELETE FROM \"public\".\"copy\"");
        assert!(
            plan.write[1].starts_with(
                "INSERT INTO \"public\".\"copy\" (\"label\", \"price\") OVERRIDING SYSTEM VALUE VALUES\n("
            ),
            "{}",
            plan.write[1]
        );
        assert!(plan.write[2].contains("pg_get_serial_sequence"));
        let computed = || column("label", "text", "GENERATED ALWAYS AS (1) STORED");
        assert!(into(false, computed()).unwrap().write[1].contains("(\"price\")"));
        assert!(into(true, computed()).is_err() && into(false, column("other", "text", "")).is_err());
    }

    #[test]
    fn numbers_without_a_sign_keep_their_room() {
        for (kind, counts, wide) in [
            ("bigint unsigned", false, "decimal(20,0)"),
            ("bigint(20) unsigned zerofill", true, "bigint"),
            ("INT UNSIGNED", false, "bigint"),
            ("decimal(10,2) unsigned", false, "decimal(10,2)"),
            ("varchar(20)", false, "varchar(20)"),
            ("bit(5)", false, "longtext"),
            ("bit(1)", false, "bit(1)"),
        ] {
            assert_eq!(signed(kind, counts), wide);
        }
        let most = [json!("18446744073709551615"), json!(null)];
        assert_eq!(full_type("bigint", DatabaseType::Mysql, most.iter()), "bigint unsigned");
        assert_eq!(full_type("bigint", DatabaseType::Mysql, most[1..].iter()), "bigint");
    }

    #[test]
    fn long_statements_are_split() {
        let row = vec![json!("x".repeat(300 * 1024))];
        let mut statements = Vec::new();
        let write = |rows: &[Vec<Value>]| rows.iter().map(|row| row[0].as_str().unwrap()).collect::<String>();
        insert(&mut statements, &[row.clone(), row.clone(), row], &write).unwrap();
        assert_eq!(statements.len(), 3);
        assert!(insert(&mut statements, &[vec![json!("x".repeat(600 * 1024))]], &write).is_err());
    }
}
