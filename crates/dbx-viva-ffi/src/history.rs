//! The history of what ran, in the storage the other DBX clients share.

use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, SecondsFormat, Utc};
use dbx_core::connection::AppState;
use dbx_core::data_grid_sql::{DataGridSavePreparation, DataGridSaveStatementOptions};
use dbx_core::history::{HistoryConnectionOption, HistoryEntry, HistorySearchRequest, HistorySearchResult};
use dbx_core::sql_error_position::strip_marker;
use regex::{Captures, Regex};
use serde::Deserialize;
use uuid::Uuid;

use crate::query::{QueryRequest, QueryRun};
use crate::redis_editor;
use crate::session::{Session, Target};

#[derive(Deserialize)]
pub(crate) struct UserQuery {
    #[serde(flatten)]
    query: QueryRequest,
    /// Set for what the user asked to run, which is remembered.
    #[serde(default)]
    history: Option<Recording>,
}

#[derive(Deserialize)]
pub(crate) struct Recording {
    /// The object a statement of the interface is about.
    #[serde(default)]
    target: String,
}

#[derive(Deserialize)]
pub(crate) struct EntryRequest {
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct SourceRequest {
    source: String,
}

impl Session {
    /// Run a query, and record it as useSqlExecution.ts does.
    pub(crate) fn user_query(&self, request: UserQuery) -> Result<QueryRun, String> {
        let Some(recording) = request.history else { return self.query(request.query) };
        let (target, sql) = (request.query.target.clone(), request.query.sql.clone());
        let started = Instant::now();
        let result = self.query(request.query);
        let elapsed = started.elapsed().as_millis();
        let error = match &result {
            Ok(run) => run.statements.iter().find_map(|run| run.error.clone()),
            Err(error) => Some(error.clone()),
        };
        let results: Vec<_> =
            result.iter().flat_map(|run| &run.statements).filter_map(|run| run.query.as_ref()).collect();
        let sql = if self.is_redis(&target.connection_id)? { redis_editor::without_passwords(&sql) } else { sql };
        let entry = HistoryEntry {
            execution_time_ms: match results.as_slice() {
                [] => elapsed,
                results => results.iter().map(|result| result.execution_time_ms).sum(),
            },
            affected_rows: results.first().filter(|_| error.is_none()).map(|result| result.affected_rows as i64),
            activity_kind: activity_kind(&sql).into(),
            operation: operation(&sql),
            target: recording.target,
            success: error.is_none(),
            error,
            ..new_entry(&target, sql)
        };
        self.run(move |state| async move {
            record(&state, entry).await;
            Ok(())
        })?;
        result
    }

    pub(crate) fn search_history(&self, request: HistorySearchRequest) -> Result<HistorySearchResult, String> {
        self.run(move |state| async move { state.storage.search_history_entries(request).await })
    }

    pub(crate) fn history_connections(&self) -> Result<Vec<HistoryConnectionOption>, String> {
        self.run(|state| async move { state.storage.load_history_connection_options().await })
    }

    pub(crate) fn delete_history(&self, entry: EntryRequest) -> Result<(), String> {
        self.run(move |state| async move { state.storage.delete_history_entry(&entry.id).await })
    }

    pub(crate) fn clear_history(&self, request: SourceRequest) -> Result<(), String> {
        self.run(move |state| async move { state.storage.clear_history_by_source(&request.source).await })
    }
}

/// A save of a result grid that is about to run, recorded as useDataGridEditor.ts does.
pub(crate) struct SaveRecord {
    entry: HistoryEntry,
    details: serde_json::Value,
    rollback: Vec<String>,
    started: Instant,
}

impl SaveRecord {
    pub(crate) fn new(
        target: &Target,
        changes: &DataGridSaveStatementOptions,
        prepared: &DataGridSavePreparation,
    ) -> Self {
        let table = &changes.table_meta;
        let schema = table.schema.as_deref().filter(|schema| !schema.is_empty());
        let (inserted, updated, deleted) =
            (changes.new_rows.len(), changes.dirty_rows.len(), changes.deleted_rows.len());
        let operation = match (inserted > 0, updated > 0, deleted > 0) {
            (true, false, false) => "INSERT",
            (false, true, false) => "UPDATE",
            (false, false, true) => "DELETE",
            _ => "DATA CHANGE",
        };
        Self {
            entry: HistoryEntry {
                activity_kind: "data_change".into(),
                operation: operation.into(),
                target: schema.into_iter().chain([table.table_name.as_str()]).collect::<Vec<_>>().join("."),
                ..new_entry(target, prepared.statements.join("\n"))
            },
            details: serde_json::json!({
                "schema": schema,
                "table": table.table_name,
                "inserted_rows": inserted,
                "updated_rows": updated,
                "deleted_rows": deleted,
                "statement_count": prepared.statements.len(),
            }),
            rollback: prepared.rollback_statements.clone(),
            started: Instant::now(),
        }
    }

    pub(crate) async fn finish(self, state: &Arc<AppState>, result: Result<u64, String>) {
        let Self { mut entry, mut details, rollback, started } = self;
        entry.execution_time_ms = started.elapsed().as_millis();
        entry.success = result.is_ok();
        match result {
            Ok(rows) => {
                entry.affected_rows = Some(rows as i64);
                entry.rollback_sql = Some(rollback.join("\n")).filter(|sql| !sql.is_empty());
                details["rollback_statement_count"] = rollback.len().into();
            }
            Err(error) => {
                details["rollback_statement_count"] = 0.into();
                details["error"] = without_secrets(&error).into();
                entry.error = Some(error);
            }
        }
        entry.details_json = Some(details.to_string());
        record(state, entry).await;
    }
}

/// Remember a change of a table's structure as TableStructureEditor.vue does.
pub(crate) async fn record_structure(
    state: &Arc<AppState>,
    target: &Target,
    table: String,
    sql: String,
    started: Instant,
    result: Result<u64, String>,
) {
    let entry = HistoryEntry {
        execution_time_ms: started.elapsed().as_millis(),
        success: result.is_ok(),
        affected_rows: result.as_ref().ok().map(|rows| *rows as i64),
        error: result.err(),
        activity_kind: "schema_change".into(),
        operation: operation(&sql),
        target: table,
        ..new_entry(target, sql)
    };
    record(state, entry).await;
}

/// Whether a Redis command can have a password in it.
pub(crate) fn has_password(name: &str) -> bool {
    matches!(name, "AUTH" | "HELLO" | "ACL" | "CONFIG" | "MIGRATE")
}

/// Remember a command of the Redis console as RedisKeyBrowser.vue does, but none that has a
/// password in it.
pub(crate) async fn record_command<T: serde::Serialize>(
    state: &Arc<AppState>,
    target: &Target,
    name: String,
    command: String,
    started: Instant,
    result: &Result<T, String>,
) {
    const MOST_DETAILS: usize = 256 * 1024;
    let secret = has_password(&name);
    let entry = HistoryEntry {
        execution_time_ms: started.elapsed().as_millis(),
        success: result.is_ok(),
        error: result.as_ref().err().cloned(),
        activity_kind: "redis_command".into(),
        details_json: result
            .as_ref()
            .ok()
            .filter(|_| !secret)
            .and_then(|result| serde_json::to_string(result).ok())
            .filter(|details| details.len() <= MOST_DETAILS),
        ..new_entry(target, if secret { format!("{name} {MASK}") } else { command })
    };
    record(state, HistoryEntry { operation: name, ..entry }).await;
}

/// Record statements that ran for the interface, with the rows they wrote.
pub(crate) async fn record_statement(
    state: &Arc<AppState>,
    target: &Target,
    sql: &str,
    name: &str,
    elapsed: Duration,
    result: &Result<u64, String>,
) {
    let entry = HistoryEntry {
        execution_time_ms: elapsed.as_millis(),
        affected_rows: result.as_ref().ok().map(|rows| *rows as i64),
        activity_kind: activity_kind(sql).into(),
        operation: operation(sql),
        target: name.into(),
        success: result.is_ok(),
        error: result.as_ref().err().cloned(),
        ..new_entry(target, sql.into())
    };
    record(state, entry).await;
}

fn new_entry(target: &Target, sql: String) -> HistoryEntry {
    HistoryEntry {
        id: Uuid::new_v4().to_string(),
        connection_id: target.connection_id.clone(),
        connection_name: String::new(),
        database: target.database.clone(),
        sql,
        // As the web client writes it, because the storage compares the times as text.
        executed_at: DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true),
        execution_time_ms: 0,
        success: true,
        error: None,
        activity_kind: String::new(),
        operation: String::new(),
        target: String::new(),
        affected_rows: None,
        rollback_sql: None,
        details_json: None,
        source: "sql".into(),
        mcp_tool_name: None,
        mcp_request_json: None,
        mcp_response_json: None,
        mcp_session_id: None,
    }
}

/// Store an entry. What it is about has happened, so a history that cannot be written is
/// no error of it.
async fn record(state: &Arc<AppState>, mut entry: HistoryEntry) {
    if let Some(config) = state.configs.read().await.get(&entry.connection_id) {
        entry.connection_name = config.name.clone();
    }
    entry.sql = without_secrets(&entry.sql);
    entry.error = entry.error.map(|error| without_secrets(&strip_marker(&error)));
    // A masked rollback would write the mask into the table.
    entry.rollback_sql = entry.rollback_sql.filter(|sql| without_secrets(sql) == *sql);
    let _ = state.storage.save_history_entry(&entry).await;
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a valid pattern")
}

/// The statements of a script without its comments, as historyActivityKind.ts finds them.
fn statements(sql: &str) -> Vec<String> {
    static COMMENTS: LazyLock<Regex> = LazyLock::new(|| regex(r"(?m)/\*(?s:.*?)\*/|--.*$|#.*$"));
    let code = COMMENTS.replace_all(sql, " ");
    code.split(';').map(str::trim).filter(|statement| !statement.is_empty()).map(String::from).collect()
}

fn activity_kind(sql: &str) -> &'static str {
    static SCHEMA: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^(CREATE|ALTER|DROP|RENAME)\b"));
    static WRITE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^(INSERT|UPDATE|DELETE|MERGE|REPLACE|TRUNCATE)\b"));
    let statements = statements(sql);
    if statements.iter().any(|statement| SCHEMA.is_match(statement)) {
        "schema_change"
    } else if statements.iter().any(|statement| WRITE.is_match(statement)) {
        "data_change"
    } else {
        "query"
    }
}

fn operation(sql: &str) -> String {
    let statements = statements(sql);
    let word: String =
        statements.first().into_iter().flat_map(|sql| sql.chars()).take_while(char::is_ascii_alphabetic).collect();
    if word.is_empty() { "SQL".into() } else { word.to_ascii_uppercase() }
}

/// The names `dbx_core::sql_diagnostics` takes for those of secrets.
const SECRET: &str = r"[\w-]*(?:password|passwd|passphrase|secret|token|api_?key|access_?key|private_?key|credential|authorization|bearer)[\w-]*|pwd";
/// A string of SQL. A backslash may escape its quote or not, by the database.
const STRING: &str = r"'(?:\\.|''|[^'])*'|\$\w*\$.*?\$\w*\$";
pub(crate) const MASK: &str = "***";

/// `text` without the passwords and connection strings that SQL can have in it. dbx-core
/// stores an entry as it is given, and what it redacts for its log has no values left to run
/// again, so this masks only the secrets.
fn without_secrets(text: &str) -> String {
    // scheme://user:password@host
    static ADDRESS: LazyLock<Regex> = LazyLock::new(|| regex(r"(://[^/\s:@?#']*):[^@\s']+@"));
    // PASSWORD 'x', password = 'x', "password" := crypt('x'
    static VALUE: LazyLock<Regex> = LazyLock::new(|| {
        regex(&format!(
            r#"(?is)\b((?:{SECRET})["`\]]?\s*(?:(?:=|:=|:|<>|!=|\bAS\b|\bTO\b|\bLIKE\b)\s*)?(?:[\w.]*\s*\(\s*)*[EN]?)(?:{STRING})"#
        ))
    });
    static QUOTED_VALUE: LazyLock<Regex> =
        LazyLock::new(|| regex(&format!(r#"(?is)\b((?:{SECRET})["`\]]?\s*(?:=|:=)\s*)"(?:\\.|""|[^"])*""#)));
    // IDENTIFIED BY 'x', SET PASSWORD FOR 'user' = 'x'; to the end of the statement
    static CLAUSE: LazyLock<Regex> =
        LazyLock::new(|| regex(&format!(r"(?is)(\bIDENTIFIED\b|(?:^|;)\s*SET\s+PASSWORD\b)((?:{STRING}|[^;'])*)")));
    static BARE_IDENTIFIED: LazyLock<Regex> =
        LazyLock::new(|| regex(r#"(?i)\b(IDENTIFIED\s+BY\s+(?:VALUES\s+)?)(?:"[^"]*"|[^\s;'"]+)"#));
    // INSERT INTO users (name, password) VALUES ('bob', 'x')
    static INSERT: LazyLock<Regex> = LazyLock::new(|| {
        regex(&format!(r"(?is)\b(INTO\s+[^\s(]+\s*\([^)]*\b(?:{SECRET})\b[^)]*\))((?:{STRING}|[^;'])*)"))
    });
    static STRINGS: LazyLock<Regex> = LazyLock::new(|| regex(&format!("(?s){STRING}")));
    // password=x and "password": "x" inside a string
    static PROPERTY: LazyLock<Regex> =
        LazyLock::new(|| regex(&format!(r#"(?i)\b((?:{SECRET})"?\s*[=:]\s*"?)[^\s"';,&}}$]+"#)));

    let hidden = format!("'{MASK}'");
    let mask_strings = |found: &Captures| format!("{}{}", &found[1], STRINGS.replace_all(&found[2], hidden.as_str()));
    let text = ADDRESS.replace_all(text, format!("$1:{MASK}@"));
    let text = CLAUSE.replace_all(&text, mask_strings);
    let text = BARE_IDENTIFIED.replace_all(&text, format!("${{1}}{MASK}"));
    let text = INSERT.replace_all(&text, mask_strings);
    let text = VALUE.replace_all(&text, format!("${{1}}'{MASK}'"));
    let text = QUOTED_VALUE.replace_all(&text, format!("${{1}}\"{MASK}\""));
    STRINGS
        .replace_all(&text, |found: &Captures| PROPERTY.replace_all(&found[0], format!("${{1}}{MASK}")).into_owned())
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_masked() {
        for (sql, stored) in [
            (
                "CREATE USER bob WITH PASSWORD 'hunter2' VALID UNTIL '2027-01-01'",
                "CREATE USER bob WITH PASSWORD '***' VALID UNTIL '2027-01-01'",
            ),
            ("ALTER LOGIN bob WITH PASSWORD = N'hunter2'", "ALTER LOGIN bob WITH PASSWORD = N'***'"),
            ("ALTER ROLE bob PASSWORD $$hunter2$$", "ALTER ROLE bob PASSWORD '***'"),
            ("ALTER ROLE bob PASSWORD E'hun\\'ter2'", "ALTER ROLE bob PASSWORD E'***'"),
            ("ALTER USER bob IDENTIFIED BY hunter2; SELECT 'a'", "ALTER USER bob IDENTIFIED BY ***; SELECT 'a'"),
            (
                "CREATE USER 'bob'@'%' IDENTIFIED WITH plugin BY 'hun;ter2'",
                "CREATE USER 'bob'@'%' IDENTIFIED WITH plugin BY '***'",
            ),
            ("SET PASSWORD FOR bob = 'hunter2'", "SET PASSWORD FOR bob = '***'"),
            (
                "CREATE USER MAPPING FOR bob SERVER s OPTIONS (user 'bob', password 'hunter2')",
                "CREATE USER MAPPING FOR bob SERVER s OPTIONS (user 'bob', password '***')",
            ),
            (
                "SELECT dblink('host=db user=bob password=hunter2', 'SELECT 1')",
                "SELECT dblink('host=db user=bob password=***', 'SELECT 1')",
            ),
            (
                "CREATE SUBSCRIPTION s CONNECTION 'postgres://bob:hunter2@db/x' PUBLICATION p",
                "CREATE SUBSCRIPTION s CONNECTION 'postgres://bob:***@db/x' PUBLICATION p",
            ),
            (
                "UPDATE users SET password = crypt('hunter2', gen_salt('bf')) WHERE id = 1",
                "UPDATE users SET password = crypt('***', gen_salt('bf')) WHERE id = 1",
            ),
            (
                "INSERT INTO users (name, password) VALUES ('bob', 'hunter2'); SELECT 'a'",
                "INSERT INTO users (name, password) VALUES ('***', '***'); SELECT 'a'",
            ),
            ("UPDATE users SET \"password\" = \"hunter2\"", "UPDATE users SET \"password\" = \"***\""),
            (r#"SELECT '{"apiKey": "hunter2"}'::json"#, r#"SELECT '{"apiKey": "***"}'::json"#),
        ] {
            assert_eq!(without_secrets(sql), stored);
        }
    }

    #[test]
    fn other_sql_is_stored_as_it_is() {
        for sql in [
            "SELECT * FROM users u JOIN sessions s ON u.token = s.token WHERE name = 'bob'",
            "SELECT password, 'x' FROM users WHERE password IS NOT NULL",
            "SELECT 'http://host:8080/a' AS url, '12:30' AS time",
            "INSERT INTO users (name) VALUES ('it''s')",
            "UPDATE users SET password = $1 WHERE id = 2",
        ] {
            assert_eq!(without_secrets(sql), sql);
        }
    }

    #[test]
    fn a_script_is_what_its_strongest_statement_is() {
        assert_eq!(activity_kind("-- DROP TABLE a\nSELECT 1; # x\nWITH a AS (SELECT 1) SELECT * FROM a"), "query");
        assert_eq!(activity_kind("SELECT 1; update a set b = 1"), "data_change");
        assert_eq!(activity_kind("DELETE FROM a; /* x */ create table b (c int)"), "schema_change");
        assert_eq!(operation("/* x */ explain SELECT 1"), "EXPLAIN");
        assert_eq!(operation("(SELECT 1)"), "SQL");
    }
}
