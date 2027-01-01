//! Code of the web client that asks its backend for things while it runs. Here the questions
//! wait in js/host.ts until Rust has answered them, as many at a time as there are.

use futures::future::join_all;
use rquickjs::{
    CatchResultExt, CaughtError, Context, Error, FromJs, Function, Object, Promise, Runtime, function::IntoArgs,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const MEMORY: usize = 256 << 20;

/// Something the script wants to know.
#[derive(Deserialize)]
pub(crate) struct Asked {
    id: u64,
    pub(crate) method: String,
    pub(crate) args: Vec<Value>,
}

impl Asked {
    /// An argument that is a text, or an empty one.
    pub(crate) fn text(&self, index: usize) -> &str {
        self.args.get(index).and_then(Value::as_str).unwrap_or_default()
    }
}

#[derive(Serialize)]
struct Answer {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// What went wrong in the script, without where.
fn said(error: CaughtError) -> String {
    match error {
        CaughtError::Exception(thrown) => thrown.message().unwrap_or_default(),
        error => error.to_string(),
    }
}

/// A script with the name of what it exports.
pub(crate) struct Hosted {
    context: Context,
    name: &'static str,
}

impl Hosted {
    /// `stack` is what the script may use of the stack of the thread that runs it.
    pub(crate) fn load(source: &str, name: &'static str, stack: usize) -> Result<Self, String> {
        let runtime = Runtime::new().map_err(|error| error.to_string())?;
        runtime.set_max_stack_size(stack);
        runtime.set_memory_limit(MEMORY);
        let context = Context::full(&runtime).map_err(|error| error.to_string())?;
        context.with(|ctx| ctx.eval::<(), _>(source).catch(&ctx).map_err(|error| error.to_string()))?;
        Ok(Self { context, name })
    }

    pub(crate) fn call<'a, A, R>(&self, function: &str, arguments: A) -> Result<R, String>
    where
        A: for<'js> IntoArgs<'js>,
        R: for<'js> FromJs<'js>,
    {
        self.context.with(|ctx| {
            let run = || {
                let script: Object = ctx.globals().get(self.name)?;
                script.get::<_, Function>(function)?.call(arguments)
            };
            run().catch(&ctx).map_err(said)
        })
    }

    /// Hand a request to `prepare` and answer questions until `prepared` has the reply.
    pub(crate) async fn complete(
        &self,
        request: String,
        answer: impl AsyncFn(&Asked) -> Result<Value, String>,
    ) -> Result<String, String> {
        self.call::<_, ()>("prepare", (request,))?;
        loop {
            if let Some(reply) = self.prepared()? {
                return Ok(reply);
            }
            let asked: Vec<Asked> = read(self.call("questions", ())?)?;
            let answers = asked.iter().map(async |asked| {
                let (value, error) = match answer(asked).await {
                    Ok(value) => (Some(value), None),
                    Err(error) => (None, Some(error)),
                };
                Answer { id: asked.id, value, error }
            });
            let answers = serde_json::to_string(&join_all(answers).await).map_err(|error| error.to_string())?;
            self.call::<_, ()>("answer", (answers,))?;
        }
    }

    /// The reply, or None while the script waits for answers.
    fn prepared(&self) -> Result<Option<String>, String> {
        self.context.with(|ctx| {
            let run = || {
                let script: Object = ctx.globals().get(self.name)?;
                match script.get::<_, Function>("prepared")?.call::<_, Promise>(())?.finish() {
                    Err(Error::WouldBlock) => Ok(None),
                    reply => reply.map(Some),
                }
            };
            run().catch(&ctx).map_err(said)
        })
    }
}

pub(crate) fn read<T: for<'a> Deserialize<'a>>(json: String) -> Result<T, String> {
    serde_json::from_str(&json).map_err(|error| error.to_string())
}
