//! What a model is told about a database. The web client's own code makes it, bundled in
//! js/web-ai.js, so both clients send the same. That code asks for tables and columns, and
//! they are read here, as many at a time as it asks for.

use dbx_core::ai::{AiMessage, AiTaskContract};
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
use serde_json::{Map, Value};

pub(crate) const SOURCE: &str = include_str!("../js/web-ai.js");
const MEMORY: usize = 256 << 20;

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

    let runtime = Runtime::new().map_err(|error| error.to_string())?;
    runtime.set_max_stack_size(1 << 20);
    runtime.set_memory_limit(MEMORY);
    let context = Context::full(&runtime).map_err(|error| error.to_string())?;
    context.with(|ctx| ctx.eval::<(), _>(SOURCE).catch(&ctx).map_err(|error| error.to_string()))?;
    let script = Script(context);
    script.call::<_, ()>("prepare", (wanted,))?;
    loop {
        if let Some(request) = script.prepared()? {
            return read(request);
        }
        let asked: Vec<Asked> = read(script.call("questions", ())?)?;
        let answers = join_all(asked.into_iter().map(|asked| answer(state, connection, asked))).await;
        script.call::<_, ()>("answer", (serde_json::to_string(&answers).map_err(|error| error.to_string())?,))?;
    }
}

/// The name of the time zone. The variable comes first, as for browsers.
fn time_zone() -> String {
    let chosen = std::env::var("TZ").ok().filter(|zone| zone.contains('/') && !zone.starts_with([':', '/']));
    chosen.or_else(|| iana_time_zone::get_timezone().ok()).unwrap_or_else(|| "UTC".into())
}

fn read<T: for<'a> Deserialize<'a>>(json: String) -> Result<T, String> {
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

async fn answer(state: &AppState, connection: &ConnectionConfig, asked: Asked) -> Answer {
    let result = find(state, connection, &asked).await;
    let (value, error) = match result {
        Ok(value) => (Some(value), None),
        Err(error) => (None, Some(error)),
    };
    Answer { id: asked.id, value, error }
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
