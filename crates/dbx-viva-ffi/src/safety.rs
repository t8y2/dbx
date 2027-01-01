//! What the user has to agree to before SQL from the editor runs.
//!
//! It follows `continueExecute` in useSqlExecution.ts, with the classification of
//! dbx-core. dbx-core itself only refuses writes on a read-only connection.

use std::sync::LazyLock;

use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::production_safety::{is_production_database, targets_production_database};
use dbx_core::query::unlock_connection_writes_core;
use dbx_core::query_execution_sql::{SearchEngineQueryRisk, classify_search_engine_query_risk, strip_sql_comments};
use dbx_core::sql::split_sql_statements_for_database;
use dbx_core::sql_risk::{SqlRisk, classify_sql_risk_for_database};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::elastic::speaks_elastic;
use crate::elastic_editor;
use crate::mongo_shell;
use crate::redis;
use crate::redis_editor;
use crate::session::{Session, Target, configured};

const CONFIRM: &str = "confirmDangerousSqlExecution";
const BLOCK_DDL: &str = "blockDdlExecution";

#[derive(Deserialize)]
pub(crate) struct Script {
    #[serde(flatten)]
    target: Target,
    sql: String,
    /// The SQL ran before. Then every write is asked about, also one that adds rows.
    #[serde(default)]
    again: bool,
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
    pub(crate) blocked: Vec<String>,
    /// Writes have to be unlocked first.
    pub(crate) read_only: bool,
    pub(crate) production: bool,
    pub(crate) dangerous: bool,
}

/// The end of a SELECT that locks the rows it reads.
static LOCKING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bfor\s+(no\s+key\s+update|key\s+share|update|share)(\s+of\s+[\w.,\s]+?)?(\s+nowait|\s+skip\s+locked)?[\s;]*$").unwrap()
});

/// EXPLAIN with its options, up to the statement it explains.
static EXPLAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*explain\b(\s*\([^)]*\)|\s+(analy[sz]e|verbose|extended|format\s*=\s*\w+)\b)*").unwrap()
});
static ANALYZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\banaly[sz]e\b").unwrap());

/// Whether running a statement once more could change something once more. A lock of the
/// rows it reads, which dbx-core takes for a write, does not count.
pub(crate) fn writes(sql: &str, database_type: DatabaseType) -> bool {
    let code = strip_sql_comments(sql);
    // dbx-core knows EXPLAIN ANALYZE DELETE, but not EXPLAIN (ANALYZE) DELETE.
    if let Some(options) = EXPLAIN.find(&code) {
        return ANALYZE.is_match(options.as_str()) && writes(&code[options.end()..], database_type);
    }
    let changes = |sql: &str| !matches!(classify_sql_risk_for_database(sql, database_type), Ok(SqlRisk::ReadOnly));
    changes(sql) && changes(&LOCKING.replace(sql.trim_end(), ""))
}

fn questions(connection: &ConnectionConfig, database: &str, sql: &str, settings: &Value, unlocked: bool) -> Questions {
    let database_type = connection.db_type;
    let confirms = settings[CONFIRM].as_bool().unwrap_or(true);
    let mutation = !matches!(classify_sql_risk_for_database(sql, database_type), Ok(SqlRisk::ReadOnly))
        || split_sql_statements_for_database(sql, database_type).iter().any(|sql| writes(sql, database_type));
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

/// Whether to ask about sql: as the web client about every UPDATE and DELETE, also one of
/// a single row. `is_dangerous_sql_for_database` is the laxer rule for agents. The web
/// client looks at the first word only and lets EXPLAIN ANALYZE DELETE and a DELETE in
/// a WITH clause pass; they change data as well and are asked about here.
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
        || split_sql_statements_for_database(sql, database_type).iter().any(|statement| {
            let code = strip_sql_comments(statement);
            changes(&code)
                || matches!(first_word(&code).as_str(), "WITH" | "EXPLAIN") && writes(statement, database_type)
        })
}

pub(crate) fn first_word(sql: &str) -> String {
    sql.trim_start().chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect::<String>().to_uppercase()
}

impl Session {
    pub(crate) fn questions(&self, script: Script) -> Result<Questions, String> {
        self.run(move |state| async move {
            let Target { connection_id, database, .. } = script.target;
            let connection = configured(&state, &connection_id).await?;
            let settings = state.storage.load_editor_settings().await?.unwrap_or_default();
            let unlocked = state.write_unlock_windows.is_active(&connection_id).await;
            if connection.db_type == DatabaseType::MongoDb {
                let confirms = settings[CONFIRM].as_bool().unwrap_or(true);
                let blocks = confirms && settings[BLOCK_DDL] == true;
                let mut questions =
                    mongo_shell::questions(&connection, &database, &script.sql, script.again, confirms, blocks);
                questions.read_only &= connection.read_only && !unlocked;
                return Ok(questions);
            }
            if connection.db_type == DatabaseType::Redis {
                let guards = redis::guarded(&state).await?;
                let mut questions = redis_editor::questions(&connection, &database, &script.sql, script.again, guards)?;
                questions.read_only &= connection.read_only && !unlocked;
                return Ok(questions);
            }
            if speaks_elastic(connection.db_type) {
                let requests = elastic_editor::requests(&script.sql)?;
                if !requests.is_empty() {
                    let write = requests.iter().any(|r| writes(&script.sql[r.start..r.end], connection.db_type));
                    let dangerous = requests.iter().any(|request| request.dangerous) || script.again && write;
                    return Ok(Questions {
                        read_only: write && connection.read_only && !unlocked,
                        production: write && is_production_database(&connection, &database),
                        dangerous: dangerous && settings[CONFIRM].as_bool().unwrap_or(true),
                        ..Questions::default()
                    });
                }
            }
            let mut questions = questions(&connection, &database, &script.sql, &settings, unlocked);
            if script.again && settings[CONFIRM].as_bool().unwrap_or(true) {
                questions.dangerous |= writes(&script.sql, connection.db_type);
            }
            Ok(questions)
        })
    }

    /// The questions about an operation that writes to a database without SQL of the user.
    pub(crate) fn write_questions(&self, target: Target) -> Result<Questions, String> {
        self.run(move |state| async move {
            let connection = configured(&state, &target.connection_id).await?;
            Ok(Questions {
                read_only: connection.read_only
                    && connection.db_type != DatabaseType::DuckDb
                    && !state.write_unlock_windows.is_active(&target.connection_id).await,
                production: is_production_database(&connection, &target.database),
                ..Questions::default()
            })
        })
    }

    pub(crate) fn unlock_writes(&self, request: Unlock) -> Result<u64, String> {
        self.run(move |state| async move {
            unlock_connection_writes_core(&state, &request.connection_id, request.seconds).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
            ("EXPLAIN DELETE FROM t", false),
            ("EXPLAIN (ANALYZE) DELETE FROM t", true),
            ("WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone", true),
        ] {
            assert_eq!(asked(json!({}), sql).dangerous, dangerous, "{sql}");
        }
    }

    #[test]
    fn a_statement_that_writes_is_not_repeated() {
        for (sql, expected) in [
            ("SELECT * FROM t", false),
            ("WITH a AS (SELECT 1) SELECT * FROM a", false),
            ("SELECT * FROM t WHERE a = 'for update'", false),
            ("SELECT * FROM t FOR UPDATE OF t SKIP LOCKED;", false),
            ("EXPLAIN DELETE FROM t", false),
            ("EXPLAIN ANALYZE DELETE FROM t", true),
            ("/* a */ EXPLAIN (ANALYZE, FORMAT JSON) DELETE FROM t", true),
            ("EXPLAIN (FORMAT JSON) DELETE FROM t", false),
            ("EXPLAIN (ANALYZE) SELECT * FROM t", false),
            ("DELETE FROM t RETURNING *", true),
            ("DELETE FROM t RETURNING * -- for update", true),
            ("INSERT INTO t VALUES (1) RETURNING *", true),
            ("WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone", true),
            ("SELECT nextval('s')", true),
        ] {
            assert_eq!(writes(sql, DatabaseType::Postgres), expected, "{sql}");
        }
    }

    #[test]
    fn only_writes_are_asked_about_in_production() {
        for (changes, sql, production) in [
            (json!({"is_production": true}), "SELECT 1", false),
            (json!({"is_production": true}), "INSERT INTO t VALUES (1)", true),
            (json!({"is_production": true}), "WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone", true),
            (json!({"is_production": true}), "SELECT 1; EXPLAIN (ANALYZE) DELETE FROM t", true),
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
