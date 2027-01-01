//! The parts of the web client's SQL editor that dbx-core does not have: the formatter
//! and the parameters of a statement. They run as the web client's own code, bundled in
//! js/web-sql.js, so both clients give the same text.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use dbx_core::models::connection::DatabaseType;
use dbx_core::sql::statement_ranges_for_database;
use regex::Regex;
use rquickjs::{CatchResultExt, CaughtError, Context, Function, Object, Runtime, promise::MaybePromise};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;

use crate::session::{Session, Target};

const SOURCE: &str = include_str!("../js/web-sql.js");

/// How long a call may take. A script of a megabyte, the most that is formatted, takes
/// about ten seconds in parts, and more than this in a layout that needs it as a whole.
const TIMEOUT: Duration = Duration::from_secs(60);

/// What one engine may use. The syntax tree of a megabyte of SQL takes about half of it.
const MEMORY: usize = 1 << 30;

/// From how many bytes on a script is formatted in parts, each at least this long.
const PART: usize = 16 << 10;

/// The calls that can be cancelled, by the number the application gave them.
#[derive(Default)]
pub(crate) struct ScriptTasks(Mutex<HashMap<u64, Arc<AtomicBool>>>);

impl ScriptTasks {
    fn flag(&self, task: u64) -> Arc<AtomicBool> {
        self.0.lock().unwrap().entry(task).or_default().clone()
    }

    fn remove(&self, task: u64) {
        self.0.lock().unwrap().remove(&task);
    }
}

#[derive(Deserialize)]
pub(crate) struct ScriptTask {
    task: u64,
}

/// When a call has to end.
#[derive(Clone)]
struct Limits {
    cancelled: Arc<AtomicBool>,
    until: Instant,
}

/// A request for the script, completed with what it needs to know from here.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScriptRequest {
    #[serde(flatten, skip_serializing)]
    target: Target,
    /// For SQL that is of no connection.
    #[serde(skip_serializing)]
    database_type: Option<DatabaseType>,
    sql: String,
    /// The number to cancel the call by.
    #[serde(skip_serializing)]
    task: u64,
    #[serde(flatten)]
    parameters: serde_json::Map<String, Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Completed {
    #[serde(flatten)]
    request: ScriptRequest,
    database_type: DatabaseType,
}

/// What a call fails with that was cancelled. Nobody waits for it any more.
const CANCELLED: &str = "Cancelled";

impl Completed {
    fn to_json(&self) -> Result<String, String> {
        serde_json::to_string(self).map_err(|error| error.to_string())
    }

    /// The request in JSON with one of its fields set.
    fn with(&self, field: &str, value: Value) -> Result<String, String> {
        let mut request = serde_json::to_value(self).map_err(|error| error.to_string())?;
        request[field] = value;
        Ok(request.to_string())
    }
}

impl Session {
    pub(crate) fn format_sql(&self, request: ScriptRequest) -> Result<Box<RawValue>, String> {
        self.with_limits(request, |request, limits| match format_in_parts(request, limits)? {
            Some(reply) => Ok(reply),
            None => call("format", request.to_json()?, limits),
        })
    }

    /// The SQL to run for what the user chose, and the values it needs.
    pub(crate) fn prepare_sql(&self, request: ScriptRequest) -> Result<Box<RawValue>, String> {
        if !may_have_parameters(&request.sql) {
            return RawValue::from_string(r#"{"parameters":[]}"#.into()).map_err(|error| error.to_string());
        }
        self.with_limits(request, |request, limits| call("prepare", request.to_json()?, limits))
    }

    pub(crate) fn sql_parameters(&self, request: ScriptRequest) -> Result<Box<RawValue>, String> {
        self.with_limits(request, |request, limits| call("parameters", request.to_json()?, limits))
    }

    /// The SQL that is assembled from strings in program code, or in a mapper of MyBatis.
    pub(crate) fn restore_sql(&self, request: ScriptRequest) -> Result<Box<RawValue>, String> {
        self.with_limits(request, |request, limits| call("restore", request.to_json()?, limits))
    }

    /// Stop a call, or keep it from starting. The call then fails with [`CANCELLED`].
    pub(crate) fn cancel_script(&self, request: ScriptTask) -> Result<(), String> {
        self.scripts.flag(request.task).store(true, Ordering::Relaxed);
        Ok(())
    }

    fn with_limits(
        &self,
        request: ScriptRequest,
        operation: impl FnOnce(&Completed, &Limits) -> Result<Box<RawValue>, String>,
    ) -> Result<Box<RawValue>, String> {
        let task = request.task;
        let limits = Limits { cancelled: self.scripts.flag(task), until: Instant::now() + TIMEOUT };
        let reply = request
            .database_type
            .map_or_else(|| self.database_type(&request.target.connection_id), Ok)
            .and_then(|database_type| operation(&Completed { request, database_type }, &limits));
        self.scripts.remove(task);
        reply
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    /// None when the script has to be formatted as a whole.
    text: Option<String>,
    #[serde(default)]
    blank_lines: usize,
}

/// Format a long script in several engines at once, or not when that could give another
/// text than the web client's, which formats it as a whole.
fn format_in_parts(request: &Completed, limits: &Limits) -> Result<Option<Box<RawValue>>, String> {
    let sql = &request.request.sql;
    let engines = std::thread::available_parallelism().map_or(1, |count| count.get()).min(8);
    let parts = parts(sql, request.database_type, engines);
    if parts.len() < 2 {
        return Ok(None);
    }
    let formatted = std::thread::scope(|scope| {
        let calls: Vec<_> = parts
            .into_iter()
            .map(|part| scope.spawn(move || call("formatPart", request.with("sql", part.into())?, limits)))
            .collect();
        let replies = calls.into_iter().map(|call| call.join().unwrap_or_else(|_| Err("The formatter stopped".into())));
        replies.collect::<Result<Vec<_>, _>>()
    })?;
    let mut text = String::with_capacity(sql.len() * 5 / 4);
    for (i, reply) in formatted.iter().enumerate() {
        let part: Part = serde_json::from_str(reply.get()).map_err(|error| error.to_string())?;
        let Some(formatted) = part.text else { return Ok(None) };
        if i > 0 {
            text.extend(std::iter::repeat_n('\n', part.blank_lines + 1));
        }
        text.push_str(&formatted);
    }
    call("select", request.with("text", text.into())?, limits).map(Some)
}

/// The script in up to `most` parts of whole statements, or in one when it is short or has
/// what the formatter looks at across statements.
fn parts(sql: &str, database_type: DatabaseType, most: usize) -> Vec<&str> {
    static ACROSS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(begin|procedure|function|trigger|package|declare|delimiter|go|sql-formatter-disable)\b")
            .unwrap()
    });
    let count = (sql.len() / PART).min(most);
    if count < 2 || !sql.trim_start().starts_with(|c: char| c.is_ascii_alphabetic()) || ACROSS.is_match(sql) {
        return vec![sql];
    }
    let mut parts = Vec::new();
    let (mut start, size) = (0, sql.len() / count);
    for statement in statement_ranges_for_database(sql, database_type) {
        if statement.start.saturating_sub(start) < size {
            continue;
        }
        // Only between a semicolon at the end of a line and a statement that opens a later
        // one: a comment in between goes with either of them. Where a line comment begins,
        // the formatter does not agree with dbx-core for every database.
        let before = sql[start..statement.start].trim_end();
        let between = &sql[start + before.len()..statement.start];
        let line = before.rsplit('\n').next().unwrap_or_default();
        let comment = ["#", "--", "//"].iter().any(|mark| line.contains(mark));
        let opens = sql[statement.start..].starts_with(|c: char| c.is_ascii_alphabetic());
        if before.ends_with(';') && !comment && between.contains('\n') && opens {
            parts.push(before);
            start = statement.start;
        }
    }
    parts.push(&sql[start..]);
    parts
}

/// Whether SQL has a character that a parameter can start with. The script takes seconds
/// for a long script, and every run asks.
fn may_have_parameters(sql: &str) -> bool {
    let named = |c: char| c.is_alphabetic() || c == '_';
    let mut before = ' ';
    let mut rest = sql.chars().peekable();
    while let Some(c) = rest.next() {
        let next = rest.peek().copied().unwrap_or(' ');
        let starts = match c {
            '?' => true,
            ':' => before != ':' && named(next),
            '$' => next == '{' || named(next),
            '#' => next == '{',
            '@' | '&' => named(next) || next == c,
            '<' => named(next), // a tag of MyBatis
            _ => false,
        };
        if starts {
            return true;
        }
        before = c;
    }
    false
}

/// Call a function of the script in an engine of its own.
fn call(function: &str, request: String, limits: &Limits) -> Result<Box<RawValue>, String> {
    let stopped = || -> Option<String> {
        if limits.cancelled.load(Ordering::Relaxed) {
            return Some(CANCELLED.into());
        }
        let seconds = TIMEOUT.as_secs();
        (Instant::now() >= limits.until)
            .then(|| format!("The SQL took longer than {seconds} seconds and was given up."))
    };
    let engine = || {
        let runtime = Runtime::new().map_err(|error| error.to_string())?;
        runtime.set_max_stack_size(6 << 20);
        runtime.set_memory_limit(MEMORY);
        let limits = limits.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            limits.cancelled.load(Ordering::Relaxed) || Instant::now() >= limits.until
        })));
        let context = Context::full(&runtime).map_err(|error| error.to_string())?;
        context.with(|ctx| {
            let run = || {
                ctx.eval::<(), _>(SOURCE)?;
                let script: Object = ctx.globals().get("webSql")?;
                let function: Function = script.get(function)?;
                function.call::<_, MaybePromise>((request,))?.finish::<String>()
            };
            run().catch(&ctx).map_err(|error| match error {
                CaughtError::Exception(thrown) => thrown.message().unwrap_or_default(),
                error => error.to_string(),
            })
        })
    };
    // The formatter calls itself for nested SQL, deeper than the caller's stack may allow.
    let reply = std::thread::scope(|scope| {
        let thread = std::thread::Builder::new().stack_size(8 << 20).spawn_scoped(scope, engine);
        thread.map_err(|error| error.to_string())?.join().map_err(|_| "The SQL formatter stopped".to_string())?
    });
    let reply = reply.map_err(|error| {
        let memory = error == "out of memory";
        stopped().unwrap_or(if memory { "The SQL is too large for the memory it may use.".into() } else { error })
    })?;
    RawValue::from_string(reply).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    fn limits(time: Duration) -> Limits {
        Limits { cancelled: Arc::default(), until: Instant::now() + time }
    }

    fn called(function: &str, request: Value) -> Result<Value, String> {
        call(function, request.to_string(), &limits(TIMEOUT)).map(|reply| serde_json::from_str(reply.get()).unwrap())
    }

    #[test]
    fn sql_is_formatted_as_in_the_web_client() {
        let sql = "select a,'中文' from t where a=1 and b in (select 1)";
        let reply = called("format", json!({"sql": sql, "databaseType": "postgres", "anchor": 9, "head": 9})).unwrap();
        assert_eq!(reply["text"], "SELECT a,\n       '中文'\nFROM t\nWHERE a = 1 AND b IN (SELECT 1)");
        assert_eq!(reply["fallback"], false);
        let batches = json!({"sql": "select 1\nGO 2\nselect 2", "databaseType": "sqlserver", "anchor": 0, "head": 0});
        assert_eq!(called("format", batches).unwrap()["text"], "SELECT 1\nGO 2\nSELECT 2");
        let failure = called("format", json!({"sql": "select ((", "databaseType": "postgres", "anchor": 0, "head": 0}));
        assert_eq!(failure.unwrap()["failure"]["kind"], "unexpected-eof");
        let request = json!({"sql": "SELECT  1", "databaseType": "mysql", "anchor": 0, "head": 0, "settings": {"sqlFormatter": {"keywordCase": "lower"}}});
        assert_eq!(called("format", request).unwrap()["text"], "select 1");
    }

    #[test]
    fn sql_is_taken_out_of_program_code_and_mappers() {
        for (source, sql) in [
            ("\"select a \" +\n\"from t\";", "select a from t"),
            ("select a from t <if test=\"b != null\">where b <![CDATA[<=]]> 1</if>", "select a from t  where b <= 1 "),
            ("select 1", "select 1"),
        ] {
            assert_eq!(called("restore", json!({"sql": source, "databaseType": "mysql"})).unwrap(), sql);
        }
    }

    #[test]
    fn declared_names_are_filled_in_before_parameters() {
        let script = "@set who = 'a';\nselect ${who}, :id";
        let request = json!({"sql": "select ${who}, :id", "script": script, "databaseType": "postgres"});
        let reply = called("prepare", request).unwrap();
        assert_eq!(reply["source"], "select 'a', :id");
        assert_eq!(reply["parameters"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn only_sql_that_may_have_parameters_goes_to_the_script() {
        for (sql, may) in [
            ("SELECT a::int, '10:30', b[1:2] FROM t WHERE a < 1 AND b <> 2 -- $1", false),
            ("SELECT 1 WHERE a = ?", true),
            ("SELECT 1 WHERE a = :名称", true),
            ("SELECT '${a}'", true),
            ("SELECT #{a}", true),
            ("SELECT @a", true),
            ("SELECT &&a", true),
            ("SELECT 1 <where>a</where>", true),
        ] {
            assert_eq!(may_have_parameters(sql), may, "{sql}");
        }
    }

    #[test]
    fn parameters_are_found_and_filled_in() {
        let request = json!({
            "sql": "select ':no', a::int from t where a = :id and b = ? and c like '${name}%'",
            "databaseType": "postgres",
            "values": {"id": {"kind": "number", "value": "5"}, "name": {"kind": "string", "value": "O'Hara"}},
        });
        let reply = called("parameters", request).unwrap();
        let keys: Vec<_> =
            reply["parameters"].as_array().unwrap().iter().map(|item| item["key"].as_str().unwrap()).collect();
        assert_eq!(keys, ["id", "?1", "name"]);
        assert_eq!(reply["sql"], "select ':no', a::int from t where a = 5 and b = '' and c like 'O''Hara%'");
        assert_eq!(
            called("parameters", json!({"sql": "select 1", "databaseType": "mysql"})).unwrap()["parameters"],
            json!([])
        );
    }

    #[test]
    fn a_call_ends_at_its_deadline_and_when_it_is_cancelled() {
        let long =
            json!({"sql": "SELECT a, b FROM t;\n".repeat(20_000), "databaseType": "postgres", "anchor": 0, "head": 0});
        let failure = call("format", long.to_string(), &limits(Duration::from_millis(50))).unwrap_err();
        assert!(failure.contains("took longer than"), "{failure}");

        let limits = limits(TIMEOUT);
        let cancelled = limits.cancelled.clone();
        let started = Instant::now();
        let failure = std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                cancelled.store(true, Ordering::Relaxed);
            });
            call("format", long.to_string(), &limits).unwrap_err()
        });
        assert_eq!(failure, CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_long_script_is_the_same_in_parts() {
        let statements = [
            "select a, b from t where a = 1 and b in (select 1)",
            "-- of the next\nupdate t set a = '; x' where b = 2",
            "insert into t (a, b) values (1, 2), (3, 4)",
            "create table u (id int primary key, name text not null)",
        ];
        let sql: String = (0..1200).map(|i| format!("{};\n", statements[i % 4])).collect();
        let parts = parts(&sql, DatabaseType::Postgres, 4);
        assert!(parts.len() > 1);
        assert!(parts.iter().all(|part| part.ends_with(';') || part.ends_with(";\n")));
        assert_eq!(parts.concat().replace('\n', ""), sql.replace('\n', ""));

        let request: ScriptRequest = serde_json::from_value(
            json!({"connectionId": "a", "task": 1, "sql": sql, "anchor": 30_000, "head": 30_010}),
        )
        .unwrap();
        let request = Completed { request, database_type: DatabaseType::Postgres };
        let limits = limits(TIMEOUT);
        let together = format_in_parts(&request, &limits).unwrap().expect("the script has parts");
        let whole = call("format", request.to_json().unwrap(), &limits).unwrap();
        let read = |reply: Box<RawValue>| serde_json::from_str::<Value>(reply.get()).unwrap();
        assert_eq!(read(together), read(whole));
    }

    #[test]
    fn a_script_with_a_routine_or_an_error_stays_whole() {
        let filler = "SELECT a, b FROM t;\n".repeat(4000);
        assert_eq!(parts(&format!("{filler}CREATE FUNCTION f() RETURNS int;"), DatabaseType::Postgres, 4).len(), 1);
        assert_eq!(parts("SELECT 1;\nSELECT 2;", DatabaseType::Postgres, 4).len(), 1);
        let request: ScriptRequest = serde_json::from_value(
            json!({"connectionId": "a", "task": 1, "sql": format!("{filler}SELECT ((;"), "anchor": 0, "head": 0}),
        )
        .unwrap();
        let request = Completed { request, database_type: DatabaseType::Postgres };
        assert!(format_in_parts(&request, &limits(TIMEOUT)).unwrap().is_none());
    }

    /// web-sql.js, web-ai.js, web-tables.js and web-docs.js begin with what they were made from.
    #[test]
    fn the_scripts_are_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        for script in [SOURCE, crate::ai_context::SOURCE, crate::tables::SOURCE, crate::docs::SOURCE] {
            let header = script.lines().map_while(|line| line.strip_prefix("// "));
            let mut header = header.skip_while(|line| !line.starts_with("sha256 "));
            let hash = header.next().expect("the script has no header");
            let mut found = Sha256::new();
            for file in header {
                found.update(std::fs::read(root.join(file)).unwrap_or_default());
            }
            let found = format!("sha256 {:x}", found.finalize());
            assert_eq!(hash, found, "The web client's code has changed: run crates/dbx-viva-ffi/js/build.mjs");
        }

        let formatter = SOURCE.lines().find_map(|line| line.strip_prefix("// sql-formatter ")).unwrap();
        let package = std::fs::read_to_string(root.join("package.json")).unwrap();
        let version = format!("sql-formatter\": \"{formatter}");
        assert!(
            package.contains(&version),
            "The web client has another sql-formatter: run crates/dbx-viva-ffi/js/build.mjs"
        );
    }
}
