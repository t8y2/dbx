//! The diagnostics of the web client's SQL editor: tables and columns the server does not
//! have, names two columns of a result share and what the parser makes no sense of. They
//! run as the web client's own code, bundled in js/web-diagnostics.js. What they ask about
//! the server is answered here and kept until the application says the schema changed.

use std::collections::HashMap;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, LazyLock, Mutex};

use dbx_core::connection::AppState;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::schema::{completion_assistant_search_core, get_columns_core, list_tables_core};
use dbx_core::types::{CompletionAssistantMatchMode, CompletionAssistantObjectKind, CompletionAssistantRequest};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};

use crate::hosted::{Asked, Hosted, read};
use crate::session::{Session, Target, configured};

const SOURCE: &str = include_str!("../js/web-diagnostics.js");
const STACK: usize = 6 << 20;
/// How many tables a name is looked for among, as the web client asks.
const MAX_TABLES: usize = 200;

/// What was read of the server for the diagnostics of a connection, and at which change of
/// the schema.
#[derive(Default)]
struct Known {
    revision: u64,
    answers: HashMap<String, Value>,
}

static KNOWN: LazyLock<Mutex<HashMap<String, Known>>> = LazyLock::new(Default::default);

/// One check, for the thread the script is loaded on.
struct Check {
    request: String,
    state: Arc<AppState>,
    connection_id: String,
    revision: u64,
    runtime: tokio::runtime::Handle,
    reply: Sender<Result<String, String>>,
}

/// The script stays loaded on a thread of its own: loading it takes many times as long as
/// a check of a few statements. Checks run one after the other.
static ENGINE: LazyLock<Sender<Check>> = LazyLock::new(|| {
    let (checks, waiting) = channel::<Check>();
    let run = move || {
        let mut loaded = None;
        for check in waiting {
            let script = loaded.take().map_or_else(|| Hosted::load(SOURCE, "webDiagnostics", STACK), Ok);
            let reply = script.and_then(|script| {
                let reply = check.runtime.block_on(script.complete(check.request, async |asked| {
                    answer(&check.state, &check.connection_id, check.revision, asked).await
                }))?;
                // One that failed may have questions left, so it is not kept.
                loaded = Some(script);
                Ok(reply)
            });
            let _ = check.reply.send(reply); // nobody waits when the session is closing
        }
    };
    // The stack is more than what the script may use of it.
    if let Err(error) = std::thread::Builder::new().name("sql diagnostics".into()).stack_size(8 << 20).spawn(run) {
        eprintln!("The SQL diagnostics do not start: {error}");
    }
    checks
});

#[derive(Deserialize)]
pub(crate) struct Diagnose {
    #[serde(flatten)]
    target: Target,
    /// Counts the changes of the schema that the application knows of.
    #[serde(default)]
    revision: u64,
    /// The text, the caret, what is in view and the settings, which the script reads.
    #[serde(flatten)]
    request: Map<String, Value>,
}

impl Session {
    pub(crate) fn diagnose(&self, diagnose: Diagnose) -> Result<Box<RawValue>, String> {
        let Diagnose { target, revision, mut request } = diagnose;
        let connection_id = target.connection_id.clone();
        let mut connection: ConnectionConfig = self.wait(configured(&self.state, &connection_id))?;
        // The script needs its type, name and options. It does not need its passwords.
        connection.password.clear();
        connection.transport_layers.clear();
        request.insert("connection".into(), serde_json::to_value(connection).map_err(|error| error.to_string())?);
        request.insert("database".into(), target.database.into());
        request.insert("schema".into(), target.schema.into());
        let (reply, waiting) = channel();
        let check = Check {
            request: Value::from(request).to_string(),
            state: Arc::clone(&self.state),
            connection_id,
            revision,
            runtime: self.runtime.handle().clone(),
            reply,
        };
        let stopped = || "The script has stopped".to_string();
        ENGINE.send(check).map_err(|_| stopped())?;
        let reply = waiting.recv().map_err(|_| stopped())??;
        read(reply)
    }
}

async fn answer(state: &AppState, connection_id: &str, revision: u64, asked: &Asked) -> Result<Value, String> {
    match asked.method.as_str() {
        // The parser needs no server.
        "analyzeSqlEditor" => {
            serde_json::to_value(dbx_core::sql_syntax::analyze_sql_editor(asked.text(0), dialect(asked)))
                .map_err(|error| error.to_string())
        }
        "analyzeSqlReferences" => {
            let references = dbx_core::sql_analysis::analyze_sql_references(asked.text(0), dialect(asked))?;
            serde_json::to_value(references).map_err(|error| error.to_string())
        }
        method => {
            let key = format!("{method}{}", Value::from(asked.args.clone()));
            {
                let mut known = KNOWN.lock().unwrap();
                let known = known.entry(connection_id.to_string()).or_default();
                if known.revision != revision {
                    *known = Known { revision, ..Known::default() };
                }
                if let Some(answer) = known.answers.get(&key) {
                    return Ok(answer.clone());
                }
            }
            let answer = match method {
                "tables" => tables(state, connection_id, asked).await?,
                "columns" => {
                    let columns =
                        get_columns_core(state, connection_id, asked.text(0), asked.text(1), asked.text(2)).await?;
                    columns
                        .into_iter()
                        .map(
                            |column| json!({"name": column.name, "table": asked.text(2), "dataType": column.data_type}),
                        )
                        .collect()
                }
                _ => return Err(format!("Unknown question: {method}")),
            };
            // No columns is more often a schema that was not found yet than a table of none.
            if (method != "columns" || answer.as_array().is_some_and(|columns| !columns.is_empty()))
                && let Some(known) = KNOWN.lock().unwrap().get_mut(connection_id)
            {
                known.answers.insert(key, answer.clone());
            }
            Ok(answer)
        }
    }
}

fn dialect(asked: &Asked) -> Option<&str> {
    asked.args.get(1).and_then(Value::as_str)
}

/// The tables with a name, asked as database, schema, name and whether there are schemas.
async fn tables(state: &AppState, connection_id: &str, asked: &Asked) -> Result<Value, String> {
    let (database, name) = (asked.text(0), asked.text(2));
    let schema = asked.args.get(1).and_then(Value::as_str);
    let schemas = asked.args.get(3).and_then(Value::as_bool).unwrap_or_default();
    // Without a schema the server knows where it looks for a name.
    if schema.is_none() && schemas {
        let request = CompletionAssistantRequest {
            connection_id: connection_id.to_string(),
            database: database.to_string(),
            schema: None,
            object_kinds: vec![CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View],
            mask: name.to_string(),
            case_sensitive: false,
            global_search: false,
            max_results: Some(MAX_TABLES),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: None,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Prefix),
        };
        let response = completion_assistant_search_core(state, request).await?;
        // A list that is cut short cannot tell that a table is missing.
        if response.incomplete {
            return Err("Completion metadata is incomplete".to_string());
        }
        let found = response.candidates.into_iter().map(|table| json!({"name": table.name, "schema": table.schema}));
        return Ok(found.collect());
    }
    let schema = schema.unwrap_or_default();
    let tables =
        list_tables_core(state, connection_id, database, schema, Some(name), Some(MAX_TABLES), None, None, None)
            .await?;
    let schema = (!schema.is_empty()).then_some(schema);
    Ok(tables.into_iter().map(|table| json!({"name": table.name, "schema": schema})).collect())
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;

    /// web-diagnostics.js begins with what it was made from.
    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header = SOURCE.lines().map_while(|line| line.strip_prefix("// "));
        let mut header = header.skip_while(|line| !line.starts_with("sha256 "));
        let hash = header.next().expect("the script has no header");
        let mut found = Sha256::new();
        for file in header {
            found.update(std::fs::read(root.join(file)).unwrap_or_default());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(hash, found, "The web client's code has changed: run crates/dbx-viva-ffi/js/build-diagnostics.mjs");
    }

    /// The script with a server that has the table users of the columns id and name.
    fn diagnose(sql: &str, mode: &str) -> Value {
        let connection = json!({"id": "c", "name": "c", "db_type": "postgres", "host": "", "port": 0,
            "username": "", "password": ""});
        let end = sql.encode_utf16().count();
        let request = json!({"connection": connection, "database": "d", "sql": sql, "cursor": 0,
            "from": 0, "to": end, "mode": mode});
        let script = Hosted::load(SOURCE, "webDiagnostics", STACK).unwrap();
        let reply =
            tokio::runtime::Runtime::new().unwrap().block_on(script.complete(request.to_string(), async |asked| {
                match asked.method.as_str() {
                    "tables" if asked.text(2) == "users" => Ok(json!([{"name": "users", "schema": "public"}])),
                    "tables" => Ok(json!([])),
                    "columns" => Ok(json!([{"name": "id"}, {"name": "name"}])),
                    _ => {
                        let state_free = asked.method.as_str();
                        match state_free {
                            "analyzeSqlEditor" => Ok(serde_json::to_value(dbx_core::sql_syntax::analyze_sql_editor(
                                asked.text(0),
                                dialect(asked),
                            ))
                            .unwrap()),
                            _ => dbx_core::sql_analysis::analyze_sql_references(asked.text(0), dialect(asked))
                                .map(|references| serde_json::to_value(references).unwrap()),
                        }
                    }
                }
            }));
        read(reply.unwrap()).unwrap()
    }

    fn said(reply: &Value) -> Vec<(u64, u64, String)> {
        reply["problems"]
            .as_array()
            .unwrap()
            .iter()
            .map(|problem| {
                let at = |name: &str| problem[name].as_u64().unwrap();
                (at("from"), at("to"), problem["message"].as_str().unwrap().to_string())
            })
            .collect()
    }

    #[test]
    fn what_the_server_does_not_have_is_named() {
        let reply = diagnose("select id, nope from users;\nselect 1 from missing;", "enabled");
        assert_eq!(
            said(&reply),
            [(11, 15, "Unknown column nope".to_string()), (42, 49, "Unknown table missing".to_string())]
        );
        assert_eq!(reply["unknown"], json!([{"from": 11, "to": 15}, {"from": 42, "to": 49}]));
        assert_eq!(said(&diagnose("select id, name from users", "enabled")), []);
    }

    #[test]
    fn without_asking_the_server_only_columns_of_one_name_are_named() {
        let reply = diagnose("select id, id, nope from missing", "auto");
        assert_eq!(said(&reply), [(11, 13, "id".to_string())]);
        assert_eq!(reply["problems"][0]["duplicate"], true);
        assert_eq!(reply["unknown"], json!([]));
    }
}
