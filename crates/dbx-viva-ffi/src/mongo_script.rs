//! What only the web client knows of MongoDB: how it shows a document in a grid, what it
//! makes of what is typed there, and how it reads and completes a query. It runs as the
//! web client's own code, bundled in js/mongo.js.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::LazyLock;
use std::sync::mpsc::{Sender, channel};
use std::time::{Duration, Instant};

use rquickjs::{CatchResultExt, CaughtError, Context, Function, Object, Runtime};
use serde::Serialize;
use serde::de::DeserializeOwned;

const SOURCE: &str = include_str!("../js/mongo.js");
const TIMEOUT: Duration = Duration::from_secs(30);
const MEMORY: usize = 1 << 30;

/// A call of a function of a script, for the thread its engine is on.
pub(crate) struct Call {
    function: &'static str,
    request: String,
    reply: Sender<Result<String, String>>,
}

static ENGINE: LazyLock<Sender<Call>> = LazyLock::new(|| start("mongo script", SOURCE, "mongo"));

/// Start an engine on a thread of its own: it keeps the script, which takes longer to load
/// than a completion may. global is the name the bundle declares.
pub(crate) fn start(name: &'static str, source: &'static str, global: &'static str) -> Sender<Call> {
    let (calls, waiting) = channel::<Call>();
    let run = move || {
        let until = Rc::new(Cell::new(Instant::now() + TIMEOUT));
        let engine = Engine::new(source, global, until.clone());
        for call in waiting {
            until.set(Instant::now() + TIMEOUT);
            let reply =
                engine.as_ref().map_err(Clone::clone).and_then(|engine| engine.call(call.function, call.request));
            let _ = call.reply.send(reply); // nobody waits when the session is closing
        }
    };
    // A document can be nested deeper than a stack of the usual size may allow.
    let started = std::thread::Builder::new().name(name.into()).stack_size(8 << 20).spawn(run);
    if let Err(error) = started {
        eprintln!("The {name} does not start: {error}");
    }
    calls
}

/// Call a function of a script, with its parameter and its reply as JSON.
pub(crate) fn ask(engine: &Sender<Call>, function: &'static str, request: String) -> Result<String, String> {
    let (reply, waiting) = channel();
    let stopped = |_| "The script has stopped".to_string();
    engine.send(Call { function, request, reply }).map_err(|_| stopped(()))?;
    waiting.recv().map_err(|_| stopped(()))?
}

struct Engine {
    /// The name the script declares its functions in.
    script: &'static str,
    context: Context,
    _runtime: Runtime,
}

impl Engine {
    fn new(source: &str, script: &'static str, until: Rc<Cell<Instant>>) -> Result<Self, String> {
        let runtime = Runtime::new().map_err(|error| error.to_string())?;
        runtime.set_max_stack_size(6 << 20);
        runtime.set_memory_limit(MEMORY);
        runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= until.get())));
        let context = Context::full(&runtime).map_err(|error| error.to_string())?;
        context.with(|ctx| {
            // The bundle declares its name with var, which only shows outside of a module.
            ctx.eval::<(), _>(source).catch(&ctx).map_err(|error| error.to_string())
        })?;
        Ok(Self { script, context, _runtime: runtime })
    }

    fn call(&self, function: &str, request: String) -> Result<String, String> {
        self.context.with(|ctx| {
            let run = || {
                let script: Object = ctx.globals().get(self.script)?;
                let function: Function = script.get(function)?;
                let request: rquickjs::Value = ctx.json_parse(request)?;
                let reply: rquickjs::Value = function.call((request,))?;
                ctx.json_stringify(reply)?.map_or_else(|| Ok("null".to_string()), |text| text.to_string())
            };
            run().catch(&ctx).map_err(|error| match error {
                CaughtError::Exception(thrown) => thrown.message().unwrap_or_default(),
                error => error.to_string(),
            })
        })
    }
}

/// Call a function of the script in an engine that nothing else uses: it runs code of the
/// user, which may change what it finds there or never end.
pub(crate) fn call_alone<T: DeserializeOwned>(function: &'static str, request: &impl Serialize) -> Result<T, String> {
    call_alone_in(SOURCE, "mongo", function, request)
}

/// The same for another script.
pub(crate) fn call_alone_in<T: DeserializeOwned>(
    source: &'static str,
    script: &'static str,
    function: &'static str,
    request: &impl Serialize,
) -> Result<T, String> {
    const TIMEOUT: Duration = Duration::from_secs(5); // as the web client's MONGO_SCRIPT_TIMEOUT_MS
    let request = serde_json::to_string(request).map_err(|error| error.to_string())?;
    let run = move || {
        let until = Instant::now() + TIMEOUT;
        let reply = Engine::new(source, script, Rc::new(Cell::new(until)))?.call(function, request);
        if Instant::now() >= until { Err("The script did not finish within 5 s.".into()) } else { reply }
    };
    let thread = std::thread::Builder::new().stack_size(8 << 20).spawn(run).map_err(|error| error.to_string())?;
    let reply = thread.join().map_err(|_| "The script has crashed".to_string())??;
    serde_json::from_str(&reply).map_err(|error| error.to_string())
}

/// Call a function of the script.
pub(crate) fn call<T: DeserializeOwned>(function: &'static str, request: &impl Serialize) -> Result<T, String> {
    let request = serde_json::to_string(request).map_err(|error| error.to_string())?;
    serde_json::from_str(&ask(&ENGINE, function, request)?).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};

    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header: Vec<_> = SOURCE.lines().map_while(|line| line.strip_prefix("// ")).collect();
        let [_, hash, sources @ ..] = header.as_slice() else { panic!("the script has no header") };
        let mut found = Sha256::new();
        for source in sources {
            found.update(std::fs::read(root.join(source)).unwrap());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(
            *hash, found,
            "The web client's MongoDB code has changed: run crates/dbx-viva-ffi/js/build-mongo.mjs"
        );
    }

    #[test]
    fn conditions_are_read_as_in_the_web_client() {
        let query = |filter: &str, sort: &str| -> Result<Value, String> {
            let request = json!({"collection": "a b", "filter": filter, "filters": true, "structured": null, "sort": sort, "skip": 100, "limit": 50});
            call("query", &request)
        };
        let read = query("{ _id: ObjectId('65f0c0ffee00000000000001'), n: {$gt: 1} }", "{ at: -1 }").unwrap();
        assert_eq!(read["filter"], r#"{"_id":{"$oid":"65f0c0ffee00000000000001"},"n":{"$gt":1}}"#);
        assert_eq!(read["sortedBy"], json!({"column": "at", "descending": true}));
        assert_eq!(
            read["preview"],
            r#"db.getCollection("a b").find({"_id":ObjectId("65f0c0ffee00000000000001"),"n":{"$gt":1}}).sort({"at":-1}).skip(100).limit(50)"#
        );
        assert_eq!(query("{}", "").unwrap().get("filter"), None);
        assert!(query("{ a: ", "").is_err());
    }

    #[test]
    fn changes_keep_the_types_of_the_document() {
        let documents = json!([{"_id": {"$oid": "65f0c0ffee00000000000001"}, "n": 1, "big": 2, "price": "1.50", "gone": 1, "nested": {"a": 1}}]);
        let typed = json!([{"_id": {"$oid": "65f0c0ffee00000000000001"}, "n": {"$numberInt": "1"}, "big": {"$numberLong": "2"},
            "price": {"$numberDecimal": "1.50"}, "gone": {"$numberInt": "1"}, "nested": {"a": {"$numberInt": "1"}}}]);
        let columns = json!(["_id", "n", "big", "price", "gone", "nested"]);
        let cell = |column: i32, value: Value| json!({"row": 0, "column": column, "value": value});
        let request = json!({"collection": "t", "columns": columns, "documents": documents, "typed": typed,
            "cells": [cell(1, json!(7)), cell(2, json!("9007199254740993")), cell(3, json!("2.750")), cell(4, Value::Null)],
            "deleted": [0], "added": [{"values": ["", 1, null, {"$null": true}, "", "{\"a\": 2}"]}]});
        let plan: Value = call("plan", &request).unwrap();
        let update: Value = serde_json::from_str(plan["operations"][0]["document"].as_str().unwrap()).unwrap();
        assert_eq!(
            update,
            json!({"$set": {"n": {"$numberInt": "7"}, "big": {"$numberLong": "9007199254740993"}, "price": {"$numberDecimal": "2.750"}}, "$unset": {"gone": ""}})
        );
        assert_eq!(plan["operations"][1]["delete"], r#"{"$oid":"65f0c0ffee00000000000001"}"#);
        assert_eq!(plan["statements"][1], r#"db.t.deleteOne({_id: ObjectId("65f0c0ffee00000000000001")})"#);
        assert_eq!(plan["operations"][2]["insert"], r#"{"n":1,"price":null,"gone":"","nested":{"a":2}}"#);
    }

    #[test]
    fn what_was_not_edited_keeps_its_type() {
        let page = json!({"documents": [{"_id": {"k": 1}, "o": {"n": 1, "at": "ISODate(\"2026-01-01T00:00:00Z\")", "l": [1, 2]}}],
            "typed": [{"_id": {"k": {"$numberInt": "1"}}, "o": {"n": {"$numberInt": "1"}, "at": {"$date": {"$numberLong": "1767225600000"}}, "l": [{"$numberInt": "1"}, {"$numberDouble": "2.0"}]}}]});
        let typed = json!({"n": {"$numberInt": "5"}, "at": {"$date": {"$numberLong": "1767225600000"}}, "l": [{"$numberInt": "1"}, {"$numberDouble": "2.5"}, 7]});
        let edited = json!({"n": 5, "at": "ISODate(\"2026-01-01T00:00:00Z\")", "l": [1, 2.5, 7]});
        let mut request = page.clone();
        for (name, value) in [
            ("collection", json!("t")),
            ("columns", json!(["_id", "o"])),
            ("deleted", json!([0])),
            ("added", json!([])),
            ("cells", json!([{"row": 0, "column": 1, "value": edited.to_string()}])),
        ] {
            request[name] = value;
        }
        let plan: Value = call("plan", &request).unwrap();
        let read = |text: &Value| -> Value { serde_json::from_str(text.as_str().unwrap()).unwrap() };
        assert_eq!(read(&plan["operations"][0]["document"])["$set"]["o"], typed);
        assert_eq!(read(&plan["operations"][1]["match"]), json!({"_id": {"$eq": {"k": {"$numberInt": "1"}}}}));

        let mut request = page;
        request["text"] = json!({"_id": {"k": 1}, "o": edited}).to_string().into();
        let operations: Value = call("replacement", &request).unwrap();
        assert_eq!(read(&operations[0]["document"]), json!({"o": typed}));
        request["text"] = r#"{"_id": 2}"#.into();
        let operations: Value = call("replacement", &request).unwrap();
        assert_eq!((operations.as_array().unwrap().len(), &operations[0]["insert"]), (2, &json!(r#"{"_id":2}"#)));
    }

    #[test]
    fn a_choice_comes_with_the_text_it_leaves() {
        let request = json!({"text": "{cu}", "cursor": 3, "end": 3, "kind": "filter", "asked": false,
            "fields": [{"name": "customer", "type": "object"}, {"name": "customer.city", "type": "string"}]});
        let reply: Value = call("complete", &request).unwrap();
        assert_eq!(reply["items"][0]["text"], "{customer: }");
        assert_eq!(reply["items"][1]["text"], "{\"customer.city\": }");
        assert_eq!(reply["items"][0]["from"], 11);
    }

    #[test]
    fn rules_and_the_text_they_make_belong_together() {
        let source = json!({
            "documents": [{ "_id": 1, "n": 5, "at": "2026-01-01T00:00:00Z", "o": { "k": "v" }, "items": [{ "sku": "a" }] }],
            "typed": [{ "_id": { "$numberInt": "1" }, "at": { "$date": { "$numberLong": "1767225600000" } } }],
        });
        let fields: Vec<Value> = call("filterFields", &source).unwrap();
        let paths: Vec<_> = fields.iter().map(|field| field["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["_id", "n", "at", "o", "o.k", "items", "items.sku"]);
        let rule = |field: &str, mode: &str, value: &str, conjunction: &str| json!({ "id": field, "fieldName": field, "mode": mode, "rawValue": value, "rawEndValue": "", "conjunction": conjunction, "valueType": "auto" });
        let filter = |typed: &str, rules: Value| {
            let request = json!({ "typed": typed, "rules": rules, "source": source });
            call::<Value>("filterOf", &request).unwrap()
        };
        let both = filter("{}", json!([rule("n", "greater-than", "3", "AND"), rule("o.k", "equals", "v", "OR")]));
        assert_eq!(both["filter"], r#"{"$or":[{"n":{"$gt":3}},{"o.k":"v"}]}"#);
        let rules: Value = call("filterRules", &json!({ "filter": both["filter"] })).unwrap();
        assert_eq!((rules[0]["mode"].as_str(), rules[1]["conjunction"].as_str()), (Some("greater-than"), Some("OR")));
        assert_eq!(filter("{}", rules)["filter"], both["filter"]);
        assert_eq!(
            filter("{n: 1}", json!([rule("o.k", "equals", "v", "AND")]))["filter"],
            r#"{"$and":[{"n":1},{"o.k":"v"}]}"#
        );
        assert!(filter("{}", json!([rule("n", "equals", "", "AND")]))["problem"].is_string());
        assert_eq!(call::<Value>("filterRules", &json!({ "filter": "{$where: '1'}" })).unwrap(), Value::Null);
        let order: Value = call("sortRules", &json!({ "sort": "{n: -1, at: 1}" })).unwrap();
        assert_eq!(call::<String>("sortOf", &json!({ "rules": order })).unwrap(), r#"{"n":-1,"at":1}"#);
    }

    #[test]
    fn a_document_is_edited_by_its_fields() {
        let text = r#"{"_id":{"$oid":"65f0c0ffee00000000000001"},"n":12345678901234567,"s":"a\nb","list":[1,{"x":null}],"on":true}"#;
        let fields: Value = call("documentFields", &json!({ "text": text, "kind": "elasticsearch" })).unwrap();
        let part = |at: &str| fields.pointer(at).unwrap().clone();
        assert_eq!(
            (part("/0/fixed"), part("/1/text"), part("/2/text")),
            (json!(true), json!("12345678901234567"), json!(r#""a\nb""#))
        );
        assert_eq!((part("/3/kind"), part("/3/fields/1/fields/0/text")), (json!("array"), json!("null")));
        let back: String = call("fieldsDocument", &json!({ "fields": fields, "kind": "elasticsearch" })).unwrap();
        let same = |text: &str| serde_json::from_str::<Value>(text).unwrap();
        assert_eq!(same(&back), same(text));
        let twice = json!([{"name": "a", "kind": "value", "text": "1", "fixed": false, "fields": []}, {"name": "a ", "kind": "value", "text": "2", "fixed": false, "fields": []}]);
        let error = call::<String>("fieldsDocument", &json!({ "fields": twice, "kind": "mongodb" })).unwrap_err();
        assert!(error.contains("Duplicate field name: a"), "{error}");
    }

    #[test]
    fn documents_are_checked_before_they_are_added() {
        let check = |text: &str| call::<Value>("checkDocuments", &json!({ "text": text })).unwrap();
        assert_eq!(check("[{}, {}]"), json!({ "count": 2, "list": true }));
        assert_eq!(check("{\n  \"a\": ]\n}")["error"]["line"], 2);
        assert_eq!(check("[]")["error"]["kind"], "empty-array");
    }
}
