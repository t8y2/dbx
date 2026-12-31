//! What the user has to agree to before SQL from the editor runs.
//!
//! It follows `continueExecute` in useSqlExecution.ts, with the classification of
//! dbx-core. dbx-core itself only refuses writes on a read-only connection.

use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::production_safety::targets_production_database;
use dbx_core::query::unlock_connection_writes_core;
use dbx_core::query_execution_sql::{SearchEngineQueryRisk, classify_search_engine_query_risk, strip_sql_comments};
use dbx_core::sql::split_sql_statements_for_database;
use dbx_core::sql_risk::{SqlRisk, classify_sql_risk_for_database};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::session::{Session, Target, configured};

const CONFIRM: &str = "confirmDangerousSqlExecution";
const BLOCK_DDL: &str = "blockDdlExecution";

#[derive(Deserialize)]
pub(crate) struct Script {
    #[serde(flatten)]
    target: Target,
    sql: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Unlock {
    connection_id: String,
    seconds: u64,
}

/// The questions to ask, in this order. One about production makes the last one needless.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Questions {
    /// The user's settings do not let these statements run at all.
    blocked: Vec<String>,
    /// Writes have to be unlocked first.
    read_only: bool,
    production: bool,
    dangerous: bool,
}

fn questions(connection: &ConnectionConfig, database: &str, sql: &str, settings: &Value, unlocked: bool) -> Questions {
    let database_type = connection.db_type;
    let confirms = settings[CONFIRM].as_bool().unwrap_or(true);
    let mutation = !matches!(classify_sql_risk_for_database(sql, database_type), Ok(SqlRisk::ReadOnly));
    Questions {
        blocked: if confirms && settings[BLOCK_DDL] == true { ddl(sql, database_type) } else { Vec::new() },
        // DuckDB cannot unlock such a connection; it refuses the write itself.
        read_only: mutation && connection.read_only && !unlocked && database_type != DatabaseType::DuckDb,
        production: mutation && targets_production_database(connection, database, sql),
        dangerous: confirms && is_dangerous(sql, database_type),
    }
}

/// The keywords of the statements that change the schema, each once.
fn ddl(sql: &str, database_type: DatabaseType) -> Vec<String> {
    let mut found = Vec::new();
    for statement in split_sql_statements_for_database(sql, database_type) {
        if classify_sql_risk_for_database(&statement, database_type) == Ok(SqlRisk::Ddl) {
            let word = first_word(&strip_sql_comments(&statement));
            if !found.contains(&word) {
                found.push(word);
            }
        }
    }
    found
}

/// Whether the web client asks about sql: about every UPDATE and DELETE, also one of a
/// single row. `is_dangerous_sql_for_database` is the laxer rule for agents.
fn is_dangerous(sql: &str, database_type: DatabaseType) -> bool {
    if let Some(risk) = classify_search_engine_query_risk(sql, database_type) {
        return risk == SearchEngineQueryRisk::Dangerous;
    }
    let changes = |statement: &str| {
        matches!(
            first_word(statement).as_str(),
            "DROP" | "DELETE" | "TRUNCATE" | "ALTER" | "UPDATE" | "MERGE" | "REPLACE"
        )
    };
    // The web client's split also looks into the body of a function. It takes a comment
    // mark in a string for a comment, so the statements as they run are checked too.
    strip_sql_comments(sql).split(';').any(changes)
        || split_sql_statements_for_database(sql, database_type)
            .iter()
            .any(|statement| changes(&strip_sql_comments(statement)))
}

fn first_word(sql: &str) -> String {
    sql.trim_start().chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect::<String>().to_uppercase()
}

impl Session {
    pub(crate) fn questions(&self, script: Script) -> Result<Questions, String> {
        self.run(move |state| async move {
            let Target { connection_id, database, .. } = script.target;
            let connection = configured(&state, &connection_id).await?;
            let settings = state.storage.load_editor_settings().await?.unwrap_or_default();
            let unlocked = state.write_unlock_windows.is_active(&connection_id).await;
            Ok(questions(&connection, &database, &script.sql, &settings, unlocked))
        })
    }

    pub(crate) fn unlock_writes(&self, request: Unlock) -> Result<u64, String> {
        self.run(move |state| async move {
            unlock_connection_writes_core(&state, &request.connection_id, request.seconds).await
        })
    }

    /// Stop asking about dangerous SQL, on every connection. As in the web client's
    /// settings, statements that change the schema are not blocked without it either.
    pub(crate) fn stop_asking(&self) -> Result<(), String> {
        self.run(|state| async move {
            let mut settings = state.storage.load_editor_settings().await?.unwrap_or_default();
            if !settings.is_object() {
                settings = json!({});
            }
            settings[CONFIRM] = false.into();
            settings[BLOCK_DDL] = false.into();
            state.storage.save_editor_settings(&settings).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(changes: Value) -> ConnectionConfig {
        let mut config = json!({
            "id": "a", "name": "a", "db_type": "postgres", "host": "h", "port": 1, "username": "u", "password": "",
        });
        config.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        serde_json::from_value(config).unwrap()
    }

    fn asked(changes: Value, sql: &str) -> Questions {
        questions(&connection(changes), "shop", sql, &Value::Null, false)
    }

    #[test]
    fn every_update_and_delete_is_dangerous() {
        for (sql, dangerous) in [
            ("SELECT 1", false),
            ("INSERT INTO t VALUES (1)", false),
            ("CREATE TABLE t (id int)", false),
            ("SELECT 'x' AS \"update\"", false),
            ("-- DROP TABLE t\nSELECT 1 /* ; DELETE FROM t */", false),
            ("SELECT updated FROM t", false),
            ("UPDATE t SET a = 1 WHERE id = 1", true),
            ("/* a */ delete from t", true),
            ("SELECT 1;\n-- b\nDROP TABLE t;", true),
            ("SELECT '--'; TRUNCATE t", true),
        ] {
            assert_eq!(asked(json!({}), sql).dangerous, dangerous, "{sql}");
        }
    }

    #[test]
    fn only_writes_are_asked_about_in_production() {
        for (changes, sql, production) in [
            (json!({"is_production": true}), "SELECT 1", false),
            (json!({"is_production": true}), "INSERT INTO t VALUES (1)", true),
            (json!({"is_production": true}), "WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone", true),
            (json!({"production_databases": ["shop"]}), "CREATE TABLE t (id int)", true),
            (json!({"production_databases": ["other"]}), "INSERT INTO t VALUES (1)", false),
            (json!({}), "INSERT INTO t VALUES (1)", false),
        ] {
            assert_eq!(asked(changes, sql).production, production, "{sql}");
        }
    }

    #[test]
    fn a_read_only_connection_asks_to_unlock_writes() {
        let read_only = json!({"read_only": true});
        assert!(!asked(read_only.clone(), "SELECT 1").read_only);
        assert!(asked(read_only.clone(), "INSERT INTO t VALUES (1)").read_only);
        let unlocked = questions(&connection(read_only), "shop", "INSERT INTO t VALUES (1)", &Value::Null, true);
        assert!(!unlocked.read_only);
        assert!(!asked(json!({"read_only": true, "db_type": "duckdb"}), "INSERT INTO t VALUES (1)").read_only);
    }

    #[test]
    fn the_settings_turn_questions_off_and_block_schema_changes() {
        let sql = "CREATE TABLE t (id int); DROP TABLE t; create index i on t (id); DELETE FROM t";
        let with =
            |settings: Value| questions(&connection(json!({"is_production": true})), "shop", sql, &settings, false);
        assert!(with(json!({})).blocked.is_empty());
        assert_eq!(with(json!({BLOCK_DDL: true})).blocked, ["CREATE", "DROP"]);
        let off = with(json!({CONFIRM: false, BLOCK_DDL: true}));
        assert_eq!(off, Questions { production: true, ..Questions::default() });
    }
}
