//! The administration of a Solr server: what its pages ask for and show, which js/solr.ts
//! knows, and the commands for its cores.

use dbx_core::connection::AppState;
use dbx_core::query::{QueryExecutionOptions, execute_sql_statement_with_options};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::mongo_script;
use crate::session::{Session, Target};

#[derive(Deserialize)]
pub(crate) struct ViewRequest {
    #[serde(flatten)]
    target: Target,
    /// The view and what it is asked with; see `solrPaths`.
    #[serde(flatten)]
    view: Map<String, Value>,
}

#[derive(Serialize)]
pub(crate) struct View {
    status: u64,
    milliseconds: u128,
    /// The first answer, laid out when it is JSON.
    body: String,
    #[serde(flatten)]
    shown: Map<String, Value>,
}

#[derive(Deserialize)]
pub(crate) struct CommandRequest {
    #[serde(flatten)]
    target: Target,
    path: String,
}

struct Answer {
    status: u64,
    milliseconds: u128,
    body: String,
}

async fn get(state: &AppState, target: &Target, path: &str) -> Result<Answer, String> {
    let options = QueryExecutionOptions::default();
    let (id, text) = (&target.connection_id, format!("GET {path}"));
    let result = execute_sql_statement_with_options(state, id, "", &text, None, None, options).await?;
    let cell = |column: usize| result.rows.first().and_then(|row| row.get(column));
    Ok(Answer {
        status: cell(0).and_then(Value::as_u64).filter(|_| result.columns.len() == 2).unwrap_or(200),
        milliseconds: result.execution_time_ms,
        body: match &result.elasticsearch_raw_body {
            Some(body) => body.clone(),
            None => cell(1).and_then(Value::as_str).unwrap_or_default().to_string(),
        },
    })
}

impl Answer {
    /// Why the server refused the request.
    fn problem(&self) -> Option<String> {
        if self.status < 400 {
            return None;
        }
        let body: Value = serde_json::from_str(&self.body).unwrap_or_default();
        let start: String = self.body.chars().take(500).collect();
        Some(format!("Solr error ({}): {}", self.status, body["error"]["msg"].as_str().unwrap_or(&start)))
    }
}

impl Session {
    pub(crate) fn solr_view(&self, request: ViewRequest) -> Result<View, String> {
        let paths: Vec<String> = mongo_script::call("solrPaths", &request.view)?;
        let ViewRequest { target, mut view } = request;
        let answers = self
            .run(move |state| async move { Ok(join_all(paths.iter().map(|path| get(&state, &target, path))).await) })?;
        let mut answers = answers.into_iter();
        // What a view has besides the first answer can be missing.
        let first = answers.next().ok_or("This view asks for nothing")??;
        let rest = answers.map(|answer| answer.ok().map(|answer| answer.body));
        view.insert("answers".into(), json!([Some(first.body.clone())].into_iter().chain(rest).collect::<Vec<_>>()));
        let shown = mongo_script::call("solrShown", &view)?;
        Ok(View { status: first.status, milliseconds: first.milliseconds, body: first.body, shown })
    }

    pub(crate) fn solr_command(&self, request: CommandRequest) -> Result<(), String> {
        let answer = self.run(move |state| async move { get(&state, &request.target, &request.path).await })?;
        answer.problem().map_or(Ok(()), Err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(function: &'static str, request: Value) -> Value {
        mongo_script::call(function, &request).unwrap()
    }

    #[test]
    fn a_form_becomes_a_request() {
        let form = |changes: Value| {
            let off = json!({"enabled": false, "fields": [], "queries": []});
            let mut form = json!({
                "handler": "select", "q": "", "qop": "", "fq": ["a:1 b", " "], "sort": "", "start": "0", "rows": "10", "fl": "", "df": "",
                "useParams": [], "wt": "json", "indent": true, "debugQuery": false, "defType": "", "hl": off, "facet": off, "spatial": off,
                "spellcheck": off, "rawParams": [{"key": "x", "value": "(é)"}], "jsonQuery": "",
            });
            form.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
            call("solrRequest", json!({"core": "my core", "form": form}))
        };
        assert_eq!(
            form(json!({}))["text"],
            "GET /my%20core/select?q=*%3A*&fq=a%3A1+b&start=0&rows=10&wt=json&indent=on&x=%28%C3%A9%29"
        );
        let dsl = form(json!({"jsonQuery": "{\"query\": "}));
        assert_eq!(dsl["text"], "POST /my%20core/select\n{\"query\":");
        assert_ne!(dsl["problem"], "");
    }

    #[test]
    fn a_view_is_read_from_what_was_answered() {
        let paths = call("solrPaths", json!({"view": "overview", "core": "a/b"}));
        assert_eq!(paths.as_array().unwrap().len(), 5);
        assert_eq!(paths[0], "/a%2Fb/admin/luke?show=index");
        let index = r#"{"index":{"numDocs":3,"directory":"org.X:org.Y"}}"#;
        let shown =
            call("solrShown", json!({"view": "overview", "core": "a", "answers": [index, null, null, null, null]}));
        assert_eq!((&shown["stats"]["numDocs"], &shown["stats"]["directoryImpl"]), (&json!(3), &json!("org.X")));
        assert_eq!(shown["replication"], Value::Null);
    }

    #[test]
    fn an_analysis_comes_with_names_and_tokens_in_turn() {
        let answer = r#"{"analysis":{"field_names":{"t":{"index":["a.Strip","Ab","b.Lower",[{"text":"ab"},{"text":"c"}]],"query":[["b.Lower",[{"text":"q"}]]]}}}}"#;
        let shown = call("solrShown", json!({"view": "analyse", "core": "a", "field": "t", "answers": [answer]}));
        assert_eq!(
            shown["analysis"],
            json!({
                "index": [{"name": "a.Strip", "tokens": ["Ab"]}, {"name": "b.Lower", "tokens": ["ab", "c"]}],
                "query": [{"name": "b.Lower", "tokens": ["q"]}],
            })
        );
    }

    #[test]
    fn a_refused_command_tells_why() {
        let answer = |status, body: &str| Answer { status, milliseconds: 0, body: body.into() };
        assert_eq!(answer(200, "{}").problem(), None);
        assert_eq!(answer(400, r#"{"error":{"msg":"no"}}"#).problem().unwrap(), "Solr error (400): no");
        assert_eq!(answer(500, "<html>").problem().unwrap(), "Solr error (500): <html>");
    }
}
