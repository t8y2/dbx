//! Commands of Redis in the editor: one on each line. What they return becomes rows, as
//! redisQueryResult.ts makes them.

use std::time::Instant;

use dbx_core::db::QueryResult;
use dbx_core::db::redis_driver::RedisCommandSafety;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::mongo_ops::mongo_show_collections_query_result;
use dbx_core::production_safety::is_production_database;
use serde_json::{Value, json};

use crate::query::{QueryRequest, QueryRun, StatementRun};
use crate::redis::{execute, guarded, name_and_safety};
use crate::safety::Questions;
use crate::session::Session;
use crate::statements::StatementRange;

/// Where the commands are. Redis has no comments, but the web client takes lines that
/// start as one for notes.
pub(crate) fn ranges(text: &str) -> Vec<StatementRange> {
    let mut found = Vec::new();
    let mut from = 0;
    for line in text.split_inclusive('\n') {
        let written = line.trim();
        let command = written.trim_end_matches(|c: char| c == ';' || c.is_whitespace());
        if !command.is_empty() && !written.starts_with('#') && !written.starts_with("--") {
            let start = from + (line.len() - line.trim_start().len());
            let end = start + command.len();
            let delimited = if command.len() < written.len() { start + written.len() } else { end };
            found.push(StatementRange { start, end, delimited });
        }
        from += line.len();
    }
    found
}

fn commands(text: &str) -> Vec<&str> {
    ranges(text).iter().map(|range| &text[range.start..range.end]).collect()
}

/// What to ask before commands run. One that is blocked is an error, as nothing can be
/// agreed to.
pub(crate) fn questions(
    connection: &ConnectionConfig,
    database: &str,
    text: &str,
    again: bool,
    guards: bool,
) -> Result<Questions, String> {
    let mut questions = Questions::default();
    for command in commands(text) {
        // What cannot be read does not run either, and says so then.
        let Ok((name, safety)) = name_and_safety(command) else { continue };
        if safety == RedisCommandSafety::Allowed {
            continue;
        }
        if guards && safety == RedisCommandSafety::Blocked {
            return Err(format!(
                "Command {name} is blocked for safety. Disable the shield icon in the toolbar to allow."
            ));
        }
        questions.read_only = true;
        questions.dangerous |= guards && (again || safety == RedisCommandSafety::Confirm);
    }
    // A SELECT before a command can lead to another database.
    questions.production =
        questions.read_only && databases(database, text).any(|database| is_production_database(connection, &database));
    Ok(questions)
}

/// The databases that commands can run on: the one of the tab and those they select.
fn databases(database: &str, text: &str) -> impl Iterator<Item = String> {
    std::iter::once(database.to_string())
        .chain(commands(text).into_iter().filter_map(selected).map(|db| db.to_string()))
}

fn selected(command: &str) -> Option<u32> {
    let mut words = command.split_whitespace();
    let select = words.next()?.eq_ignore_ascii_case("select");
    let database = words.next()?.trim_matches(['"', '\'']).parse().ok()?;
    (select && words.next().is_none()).then_some(database)
}

/// A value as the text of a cell, with what is no text as JSON. The web client puts JSON on
/// several lines, of which a cell here would show the first; the view of a cell does that.
fn cell(value: &Value) -> Value {
    match value {
        Value::String(text) => text.clone().into(),
        value => value.to_string().into(),
    }
}

/// The columns and rows of what a command returned.
fn table(command: &str, value: &Value) -> (Vec<String>, Vec<Vec<Value>>) {
    let columns = |names: [&str; 2]| names.map(String::from).to_vec();
    let Value::Array(items) = value else {
        return (vec!["result".into()], vec![vec![cell(value)]]);
    };
    let words: Vec<_> = command.split_whitespace().map(str::to_ascii_uppercase).collect();
    let pairs = match words.first().map(String::as_str) {
        Some("HGETALL") => Some(["field", "value"]),
        Some(
            "ZRANGE" | "ZREVRANGE" | "ZRANGEBYSCORE" | "ZREVRANGEBYSCORE" | "ZRANDMEMBER" | "ZDIFF" | "ZINTER"
            | "ZUNION",
        ) if words.iter().any(|word| word == "WITHSCORES") => Some(["member", "score"]),
        _ => None,
    };
    if let Some(names) = pairs {
        return (columns(names), items.chunks_exact(2).map(|pair| pair.iter().map(cell).collect()).collect());
    }
    // A cluster answers INFO for each of its nodes.
    let named = |item: &Value| item.as_array().is_some_and(|pair| pair.len() == 2 && pair.iter().all(Value::is_string));
    if !items.is_empty() && items.iter().all(named) {
        return (columns(["(index)", "value"]), items.iter().filter_map(Value::as_array).cloned().collect());
    }
    let rows = items.iter().enumerate().map(|(i, item)| vec![json!(i + 1), cell(item)]).collect();
    (columns(["(index)", "value"]), rows)
}

impl Session {
    pub(crate) fn is_redis(&self, connection_id: &str) -> Result<bool, String> {
        Ok(self.connection(connection_id)?.db_type == DatabaseType::Redis)
    }

    /// Runs the commands one after the other. They go on after one that fails.
    pub(crate) fn redis_query(&self, request: QueryRequest) -> Result<QueryRun, String> {
        let QueryRequest { target, sql, offset, sort, .. } = request;
        let commands = commands(&sql);
        if commands.is_empty() {
            return Err("Enter a Redis command".into());
        }
        let writes =
            |command: &str| name_and_safety(command).is_ok_and(|(_, safety)| safety != RedisCommandSafety::Allowed);
        if (offset > 0 || sort.is_some()) && commands.iter().any(|command| writes(command)) {
            return Err("This command changes data. It does not run again for another page.".into());
        }
        let first = target.database.parse().unwrap_or(0);
        let mut database: u32 = first;
        let mut statements = Vec::with_capacity(commands.len());
        for command in commands {
            let started = Instant::now();
            let (id, text) = (target.connection_id.clone(), command.to_string());
            let answer = self.run(move |state| async move {
                let guards = guarded(&state).await?;
                execute(&state, &id, database, &text, !guards).await
            });
            let mut statement = StatementRun {
                sql: command.into(),
                executed_sql: command.into(),
                count_sql: None,
                writes: writes(command),
                query: None,
                error: None,
                error_stage: None,
                mongo: None,
                elastic: None,
                graph: None,
            };
            match answer {
                Ok(answer) => {
                    if answer.value == "OK" {
                        database = selected(command).unwrap_or(database);
                    }
                    let (columns, rows) = table(command, &answer.value);
                    statement.query = Some(QueryResult {
                        affected_rows: if answer.value.is_array() { rows.len() as u64 } else { 0 },
                        execution_time_ms: started.elapsed().as_millis(),
                        columns,
                        rows,
                        ..mongo_show_collections_query_result(Vec::new(), 1) // which leaves all else empty
                    });
                }
                Err(error) => statement.error = Some(error),
            }
            statements.push(statement);
        }
        Ok(QueryRun { statements, database: (database != first).then(|| database.to_string()), ..Default::default() })
    }
}

/// A script as it may be remembered: without the lines that can have a password in them.
pub(crate) fn without_passwords(text: &str) -> String {
    let mut shown = String::with_capacity(text.len());
    let mut from = 0;
    for range in ranges(text) {
        shown.push_str(&text[from..range.start]);
        shown.push_str(&crate::redis::shown(&text[range.start..range.end]));
        from = range.end;
    }
    shown + &text[from..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_line_is_a_command() {
        let text = "get a\n  # a note\n\n-- another\n  set b \"c;d\" ; \r\ndel e";
        assert_eq!(commands(text), ["get a", "set b \"c;d\"", "del e"]);
        let found = ranges(text);
        assert_eq!(&text[found[1].start..found[1].delimited], "set b \"c;d\" ;");
        assert_eq!(found[2].delimited, text.len());
        assert!(ranges(" \n# a").is_empty());
    }

    #[test]
    fn commands_are_asked_about() {
        let connection = |changes: Value| -> ConnectionConfig {
            let mut config = json!({ "id": "a", "name": "a", "db_type": "redis", "host": "h", "port": 1, "username": "", "password": "" });
            config.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
            serde_json::from_value(config).unwrap()
        };
        let asked = |changes: Value, text: &str, guards| {
            questions(&connection(changes), "0", text, false, guards)
                .map(|q| (q.read_only, q.production, q.dangerous))
                .ok()
        };
        let production = json!({ "production_databases": ["2"] });
        assert_eq!(asked(json!({}), "get a\nttl a", true), Some((false, false, false)));
        assert_eq!(asked(json!({}), "set a 1", true), Some((true, false, false)));
        assert_eq!(asked(json!({}), "get a\ndel a", true), Some((true, false, true)));
        assert_eq!(asked(json!({}), "del a", false), Some((true, false, false)));
        assert_eq!(asked(json!({}), "get a\nflushall", true), None);
        assert_eq!(asked(json!({}), "flushall", false), Some((true, false, false)));
        assert_eq!(asked(production.clone(), "set a 1", true), Some((true, false, false)));
        assert_eq!(asked(production.clone(), "select 2\nset a 1", true), None); // SELECT is not on the core's list
        assert_eq!(asked(production, "select 2\nset a 1", false), Some((true, true, false)));
        assert_eq!(asked(json!({ "is_production": true }), "get a", true), Some((false, false, false)));
        assert_eq!(asked(json!({ "is_production": true }), "set a 1", false), Some((true, true, false)));
    }

    #[test]
    fn values_become_rows() {
        let rows = |command, value: Value| {
            let (columns, rows) = table(command, &value);
            (columns.join(","), serde_json::to_string(&rows).unwrap())
        };
        let is = |columns: &str, rows: &str| (columns.to_string(), rows.to_string());
        assert_eq!(rows("get a", json!("x")), is("result", r#"[["x"]]"#));
        assert_eq!(rows("get a", Value::Null), is("result", r#"[["null"]]"#));
        assert_eq!(rows("get a", json!("{\"b\":1.50}")), is("result", r#"[["{\"b\":1.50}"]]"#));
        assert_eq!(rows("incr a", json!(3)), is("result", r#"[["3"]]"#));
        assert_eq!(rows("hgetall a", json!(["f", "1", "g", "2"])), is("field,value", r#"[["f","1"],["g","2"]]"#));
        assert_eq!(rows("zrange a 0 -1 withscores", json!(["m", "1.5"])), is("member,score", r#"[["m","1.5"]]"#));
        assert_eq!(rows("zrange a 0 -1", json!(["m", "n"])), is("(index),value", r#"[[1,"m"],[2,"n"]]"#));
        assert_eq!(rows("keys *", json!([])), is("(index),value", "[]"));
        assert_eq!(rows("info", json!([["n:1", "# A"]])), is("(index),value", r##"[["n:1","# A"]]"##));
    }

    #[test]
    fn passwords_are_not_remembered() {
        assert_eq!(without_passwords("get a;\n  auth user pw ;\nset b 1"), "get a;\n  AUTH *** ;\nset b 1");
    }
}
