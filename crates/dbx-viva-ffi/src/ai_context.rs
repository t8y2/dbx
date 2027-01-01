//! What a model is told about a database. The web client's own code makes it, bundled in
//! js/web-ai.js, so both clients send the same. That code asks for tables and columns, and
//! they are read here, as many at a time as it asks for.

use std::time::Duration;

use dbx_core::ai::{self, AiCompletionRequest, AiConfig, AiMessage, AiTaskContract};
use dbx_core::connection::AppState;
use dbx_core::docs::annotations::{load_annotations, resolve_notes_path};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::mongo_ops::mongo_list_collections_core;
use dbx_core::schema;
use futures::future::join_all;
use rquickjs::{
    CatchResultExt, CaughtError, Context, Error, FromJs, Function, Object, Promise, Runtime, function::IntoArgs,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::tasks::Task;

pub(crate) const SOURCE: &str = include_str!("../js/web-ai.js");
const MEMORY: usize = 256 << 20;
/// INTENT_CLASSIFY_TIMEOUT_MS of aiIntentRouter.ts.
const ROUTING: Duration = Duration::from_secs(3);

/// A request for a model, as `buildAgentRequest` of ai.ts makes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    pub(crate) messages: Vec<AiMessage>,
    pub(crate) system_prompt: String,
    pub(crate) task_contract: AiTaskContract,
    pub(crate) max_tokens: u32,
    pub(crate) database: String,
    pub(crate) schema: Option<String>,
    pub(crate) database_type: DatabaseType,
    pub(crate) selected_databases: Vec<String>,
}

/// Something the script wants to know.
#[derive(Deserialize)]
struct Asked {
    id: u64,
    method: String,
    args: Vec<Value>,
}

#[derive(Serialize)]
struct Answer {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

struct Script(Context);

impl Script {
    fn load() -> Result<Self, String> {
        let runtime = Runtime::new().map_err(|error| error.to_string())?;
        runtime.set_max_stack_size(1 << 20);
        runtime.set_memory_limit(MEMORY);
        let context = Context::full(&runtime).map_err(|error| error.to_string())?;
        context.with(|ctx| ctx.eval::<(), _>(SOURCE).catch(&ctx).map_err(|error| error.to_string()))?;
        Ok(Self(context))
    }

    fn call<'a, A, R>(&self, function: &str, arguments: A) -> Result<R, String>
    where
        A: for<'js> IntoArgs<'js>,
        R: for<'js> FromJs<'js>,
    {
        self.0.with(|ctx| {
            let run = || {
                let script: Object = ctx.globals().get("webAi")?;
                script.get::<_, Function>(function)?.call(arguments)
            };
            run().catch(&ctx).map_err(|error| error.to_string())
        })
    }

    /// The request, or None while the script waits for answers.
    fn prepared(&self) -> Result<Option<String>, String> {
        self.0.with(|ctx| {
            let run = || {
                let script: Object = ctx.globals().get("webAi")?;
                match script.get::<_, Function>("prepared")?.call::<_, Promise>(())?.finish() {
                    Err(Error::WouldBlock) => Ok(None),
                    request => request.map(Some),
                }
            };
            run().catch(&ctx).map_err(|error| match error {
                CaughtError::Exception(thrown) => thrown.message().unwrap_or_default(),
                error => error.to_string(),
            })
        })
    }
}

pub(crate) async fn prepare(
    state: &AppState,
    task: &Task,
    config: &AiConfig,
    connection: &ConnectionConfig,
    mut wanted: Map<String, Value>,
) -> Result<Request, String> {
    // The script needs its type, name and options. It does not need its passwords.
    let mut known = connection.clone();
    known.password.clear();
    known.transport_layers.clear();
    wanted.insert("connection".into(), serde_json::to_value(known).map_err(|error| error.to_string())?);
    wanted.insert("timeZone".into(), time_zone().into());
    let wanted = Value::from(wanted).to_string();

    let script = Script::load()?;
    script.call::<_, ()>("prepare", (wanted,))?;
    loop {
        if let Some(request) = script.prepared()? {
            return read(request);
        }
        let asked: Vec<Asked> = read(script.call("questions", ())?)?;
        let answers = join_all(asked.into_iter().map(|asked| answer(state, task, config, connection, asked))).await;
        script.call::<_, ()>("answer", (serde_json::to_string(&answers).map_err(|error| error.to_string())?,))?;
    }
}

/// What a reply asks the user to agree to: a statement, or nothing but to go on.
#[derive(Deserialize, Serialize)]
pub(crate) struct Proposal {
    sql: String,
}

pub(crate) fn proposal(content: String, kind: Option<String>) -> Result<Option<Proposal>, String> {
    read(Script::load()?.call("proposal", (content, kind))?)
}

/// The document of a plugin's page, with what keeps it apart and the script it talks to DBX with.
pub(crate) fn plugin_page(wanted: Value) -> Result<String, String> {
    Script::load()?.call("pluginPage", (wanted.to_string(),))
}

pub(crate) fn exported(chat: Value) -> Result<Value, String> {
    read(Script::load()?.call("exportChat", (chat.to_string(),))?)
}

/// The entries of another program that can be imported, as `importable` of js/web-ai.ts says.
pub(crate) fn importable<T: for<'a> Deserialize<'a>>(found: Value) -> Result<T, String> {
    read(Script::load()?.call("importable", (found.to_string(),))?)
}

/// The name of the time zone. The variable comes first, as for browsers.
fn time_zone() -> String {
    let chosen = std::env::var("TZ").ok().filter(|zone| zone.contains('/') && !zone.starts_with([':', '/']));
    chosen.or_else(|| iana_time_zone::get_timezone().ok()).unwrap_or_else(|| "UTC".into())
}

fn read<T: for<'a> Deserialize<'a>>(json: String) -> Result<T, String> {
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

async fn answer(
    state: &AppState,
    task: &Task,
    config: &AiConfig,
    connection: &ConnectionConfig,
    asked: Asked,
) -> Answer {
    let result = match asked.method.as_str() {
        "complete" => {
            task.tell(&json!({"type": "routing"}));
            complete(config, asked.args).await.map(Value::from)
        }
        "routed" => {
            task.tell(&json!({"type": "routed", "action": asked.args.first()}));
            Ok(Value::Null)
        }
        _ => find(state, connection, &asked).await,
    };
    let (value, error) = match result {
        Ok(value) => (Some(value), None),
        Err(error) => (None, Some(error)),
    };
    Answer { id: asked.id, value, error }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Completion {
    system_prompt: String,
    messages: Vec<AiMessage>,
    max_tokens: u32,
}

/// A short question to the model itself, with the settings that the script does not have.
async fn complete(config: &AiConfig, mut arguments: Vec<Value>) -> Result<String, String> {
    let asked = arguments.pop().unwrap_or_default();
    let asked: Completion = serde_json::from_value(asked).map_err(|error| error.to_string())?;
    let request = AiCompletionRequest {
        config: config.clone(),
        system_prompt: asked.system_prompt,
        messages: asked.messages,
        task_contract: None,
        max_tokens: Some(asked.max_tokens),
        prompt_cache_key: None,
    };
    tokio::time::timeout(ROUTING, ai::complete(&request)).await.map_err(|error| error.to_string())?
}

async fn find(state: &AppState, connection: &ConnectionConfig, asked: &Asked) -> Result<Value, String> {
    // Every question begins with the connection, which is the one of the chat.
    let text = |index: usize| asked.args.get(index).and_then(Value::as_str).unwrap_or_default();
    let (id, database, schema, table) = (connection.id.as_str(), text(1), text(2), text(3));
    let found = match asked.method.as_str() {
        "tables" => {
            let filter = Some(table).filter(|filter| !filter.is_empty());
            let limit = asked.args.get(4).and_then(Value::as_u64).map(|limit| limit as usize);
            serde_json::to_value(
                schema::list_tables_core(state, id, database, schema, filter, limit, None, None, None).await?,
            )
        }
        "schemas" => serde_json::to_value(schema::list_schemas_core(state, id, database).await?),
        "columns" => serde_json::to_value(schema::get_columns_core(state, id, database, schema, table).await?),
        "indexes" => serde_json::to_value(schema::list_indexes_core(state, id, database, schema, table).await?),
        "foreignKeys" => {
            serde_json::to_value(schema::list_foreign_keys_core(state, id, database, schema, table).await?)
        }
        "collections" => {
            let database = if database.is_empty() { "default" } else { database };
            serde_json::to_value(mongo_list_collections_core(state, id, database).await?)
        }
        "annotations" => {
            let path = resolve_notes_path(id, connection.docs_notes_path.as_deref(), state.storage.data_dir());
            serde_json::to_value(load_annotations(&path)?)
        }
        other => return Err(format!("Unknown question: {other}")),
    };
    found.map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{exported, importable, proposal};

    #[test]
    fn a_reply_is_asked_about_when_it_names_one_statement() {
        let asked = |text: &str, kind: Option<&str>| {
            proposal(text.into(), kind.map(Into::into)).unwrap().map(|proposal| proposal.sql)
        };
        let write = "```sql\nDELETE FROM a\n```";
        assert_eq!(asked(&format!("{write}\n\nShould I execute this SQL?"), None).as_deref(), Some("DELETE FROM a"));
        assert_eq!(
            asked(&format!("{write}\n\n执行一次？"), Some("writeSqlConfirmation")).as_deref(),
            Some("DELETE FROM a")
        );
        assert_eq!(asked(&format!("{write}\n{write}\nShould I execute this SQL?"), None), None);
        assert_eq!(asked("Should I query the remaining rows?", None).as_deref(), Some(""));
        assert_eq!(asked("There are 19 rows.", None), None);
    }

    #[test]
    fn what_is_there_already_is_not_imported_again() {
        let config = |id: &str, name: &str, model: &str| json!({"id": id, "name": name, "provider": "openai", "apiKey": "k", "endpoint": "e", "model": model, "models": [{"name": "m"}]});
        let found = json!({
            "existing": [config("1", "Mine", "m")], "source": "Magpie",
            "imported": [config("2", "Mine", "m"), config("3", "Mine", "other"), config("4", "New", "m")],
        });
        let drafts: serde_json::Value = importable(found).unwrap();
        let told = |index: usize| {
            (drafts[index]["selectable"].as_bool().unwrap(), drafts[index]["defaultModel"].as_str().unwrap())
        };
        assert_eq!((told(0), told(1), told(2)), ((false, "m"), (true, ""), (true, "m")));
        assert_eq!(drafts[1]["config"]["name"], "Mine (Magpie)");
        assert_eq!(drafts[2]["models"], json!(["m"]));
    }

    #[test]
    fn a_chat_becomes_a_document() {
        let chat = |format: &str| {
            json!({
                "connectionName": "Shop", "dateLabel": "today", "format": format,
                "labels": {"analysisLabel": "Analysis", "userLabel": "User", "assistantLabel": "AI", "failedLabel": "Failed"},
                "messages": [{"role": "user", "content": "why?"}, {"role": "assistant", "content": "**so** <script>x</script>"}],
            })
        };
        let text = exported(chat("markdown")).unwrap();
        assert!(text["content"].as_str().unwrap().contains("## AI\n\n**so** <script>"), "{text}");
        assert!(text["defaultFileName"].as_str().unwrap().ends_with(".md"));
        let page = exported(chat("html")).unwrap();
        let page = page["content"].as_str().unwrap();
        assert!(page.contains("<strong>so</strong>") && !page.contains("<script>"), "{page}");
        let mut reply = chat("markdown");
        reply["reply"] = "only this".into();
        let reply = exported(reply).unwrap();
        assert!(reply["content"].as_str().unwrap().ends_with("only this"), "{reply}");
    }
}
