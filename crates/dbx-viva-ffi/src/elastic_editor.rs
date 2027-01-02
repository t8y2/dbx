//! Requests to Elasticsearch in the editor: where they are in a text, what to ask before they
//! run, what they return, and what completes them. Such an editor takes SQL as well. The web
//! client's own code, in js/elastic-editor.ts, finds the requests. CouchDB and Solr take them
//! too.

use dbx_core::connection::AppState;
use dbx_core::db::QueryResult;
use dbx_core::document_ops::{self, ElasticsearchIndexMetadataKind};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{
    QueryExecutionMode, QueryExecutionOptions, execute_sql_statement_with_options,
    execute_sql_statement_with_options_typed,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::elastic::PLACE;
use crate::elastic_documents::{Walk, release};
use crate::mongo_script;
use crate::mongo_shell::{Suggest, byte_places};
use crate::query::{QueryRequest, QueryRun, StatementRun, page_plan, query_error};
use crate::safety::request_writes;
use crate::session::{Session, Target};
use crate::statements::StatementRange;
use crate::stores::Store;

/// A request of a text, by its places in bytes.
pub(crate) struct Request {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) dangerous: bool,
}

/// The requests of a text; none when it is SQL, or the server takes no requests.
pub(crate) fn requests(text: &str, database_type: DatabaseType) -> Result<Vec<Request>, String> {
    #[derive(Deserialize)]
    struct Found {
        from: usize,
        to: usize,
        dangerous: bool,
    }
    let Some(store) = Store::of(database_type).filter(|store| *store != Store::Dynamo) else { return Ok(Vec::new()) };
    let found: Vec<Found> = mongo_script::call("elasticRequests", &json!({ "text": text, "kind": store.kind() }))?;
    let places = byte_places(text, found.iter().flat_map(|found| [found.from, found.to]));
    let request =
        |(ends, found): (&[usize], &Found)| Request { start: ends[0], end: ends[1], dangerous: found.dangerous };
    Ok(places.chunks_exact(2).zip(&found).map(request).collect())
}

/// Where the requests of a text are, or nothing when it is SQL.
pub(crate) fn ranges(text: &str, database_type: DatabaseType) -> Result<Option<Vec<StatementRange>>, String> {
    let range = |request: Request| StatementRange { start: request.start, end: request.end, delimited: request.end };
    let found: Vec<_> = requests(text, database_type)?.into_iter().map(range).collect();
    Ok((!found.is_empty()).then_some(found))
}

/// What a page of a result has for reading the other ones.
#[derive(Serialize)]
pub(crate) struct ElasticRun {
    /// Where each page after the one that was asked from begins; see `Walk`.
    pub(crate) cursors: Vec<String>,
    /// The pages before the cursor were read again, because the server had forgotten it.
    pub(crate) restarted: bool,
    /// How many rows there are on all pages, when the server tells.
    pub(crate) total: Option<u64>,
    pub(crate) exact: bool,
    /// They are items of DynamoDB: no page is found before the ones up to it were read, but all
    /// rows can be read at once.
    pub(crate) items: bool,
}

/// The status of an answer that is no success.
fn refused(result: &QueryResult) -> bool {
    let status = result.columns.iter().position(|column| column.eq_ignore_ascii_case("status"));
    let status = status.and_then(|column| result.rows.first()?.get(column)?.as_u64());
    status.is_some_and(|status| status >= 400)
}

impl Session {
    /// Run requests one after the other, up to one that fails.
    pub(crate) fn elastic_requests(&self, request: QueryRequest, requests: &[Request]) -> Result<QueryRun, String> {
        let QueryRequest { target, sql, .. } = request;
        let database_type = self.database_type(&target.connection_id)?;
        let mut statements = Vec::with_capacity(requests.len());
        let mut stopped = false;
        for request in requests {
            let text = &sql[request.start..request.end];
            let ran = if stopped { None } else { Some(self.send(&target, text)) };
            stopped = stopped || ran.as_ref().is_some_and(|ran| ran.as_ref().map_or(true, refused));
            let (query, error) = match ran.transpose() {
                Ok(query) => (query, None),
                Err(error) => (None, Some(error)),
            };
            statements.push(StatementRun {
                sql: if requests.len() == 1 { sql.clone() } else { text.into() },
                executed_sql: text.into(),
                count_sql: None,
                writes: request_writes(text, database_type),
                query,
                error,
                error_stage: None,
                mongo: None,
                elastic: None,
                graph: None,
            });
        }
        Ok(QueryRun { statements, ..Default::default() })
    }

    fn send(&self, target: &Target, text: &str) -> Result<QueryResult, String> {
        let (target, text) = (target.clone(), text.to_string());
        self.run(move |state| async move {
            let (id, options) = (&target.connection_id, QueryExecutionOptions::default());
            execute_sql_statement_with_options(&state, id, &target.database, &text, None, None, options).await
        })
    }

    /// Read a page of what a SELECT finds. The server only goes from one page to the next.
    pub(crate) fn elastic_select(&self, request: QueryRequest, size: usize) -> Result<QueryRun, String> {
        let QueryRequest { target, sql, offset, sort, cursor, steps, .. } = request;
        let database_type = self.database_type(&target.connection_id)?;
        let sorted = sort.map(|sort| sort.apply(&sql, database_type)).transpose()?;
        let plan = page_plan(&sql, sorted, database_type, size, 0);
        if let Some(error) = plan.pagination_error {
            return Err(error);
        }
        let paged = plan.sql_to_execute != sql;
        let executed = plan.sql_to_execute.clone();
        let walk = Walk { cursor, before: (offset / size).saturating_sub(steps), steps };
        let found = self.run(move |state| async move {
            let (state, target, sql) = (&state, &target, &executed);
            walk.to(|cursor| async move {
                let result = select(state, target, sql, size, cursor.as_deref()).await?;
                let next = result.session_id.clone().filter(|_| result.has_more);
                if let (None, None, Some(only)) = (&cursor, &next, &result.session_id) {
                    release(state, &target.connection_id, only).await; // there is one page
                }
                Ok((result, next))
            })
            .await
        });
        let statement = |query, error, elastic| StatementRun {
            sql: sql.clone(),
            executed_sql: plan.sql_to_execute,
            count_sql: paged.then(|| sql.clone()),
            writes: false,
            query,
            error,
            error_stage: None,
            mongo: None,
            elastic,
            graph: None,
        };
        let statement = match found {
            Err(error) => statement(None, Some(error), None),
            Ok(found) => {
                let rows = found.page.rows.len() as u64;
                let total = Some(found.page.affected_rows).filter(|&total| total > rows);
                let elastic = ElasticRun {
                    cursors: found.cursors,
                    restarted: found.restarted,
                    total,
                    exact: total.is_some(),
                    items: false,
                };
                statement(Some(found.page), None, Some(elastic))
            }
        };
        Ok(QueryRun { statements: vec![statement], ..Default::default() })
    }

    /// What can be typed at a place in a text; see `elasticOffer` in js/elastic-editor.ts.
    pub(crate) fn suggest_elastic(&self, request: Suggest) -> Result<Value, String> {
        #[derive(Deserialize)]
        struct Wants {
            indices: bool,
            index: Option<String>,
        }
        let Suggest { target, mut place } = request;
        let Some(wants) = mongo_script::call::<Option<Wants>>("elasticWants", &place)? else { return Ok(Value::Null) };
        // Without a server there is still the language to complete.
        let indices = wants.indices.then(|| self.elastic_names(&target.connection_id, None).ok());
        let mapping = wants.index.map(|index| self.elastic_names(&target.connection_id, Some(index)).ok());
        place["known"] = json!({ "indices": indices.flatten(), "mapping": mapping.flatten() });
        mongo_script::call("elasticOffer", &place)
    }

    /// The names of the indices and aliases, or the mapping of one index.
    fn elastic_names(&self, id: &str, index: Option<String>) -> Result<Value, String> {
        let key =
            [id, PLACE, if index.is_some() { "mapping" } else { "indices" }, index.as_deref().unwrap_or_default()];
        let key = key.map(str::to_string);
        if let Some(names) = self.mongo_names.get(&key) {
            return Ok(names);
        }
        let id = id.to_string();
        let names = self.run(move |state| async move {
            match index {
                Some(index) => {
                    let kind = ElasticsearchIndexMetadataKind::Mapping;
                    document_ops::elasticsearch_get_index_metadata_core(&state, &id, &index, kind).await
                }
                None => {
                    let found = document_ops::list_collections_core(&state, &id, PLACE).await?;
                    let mut names: Vec<_> =
                        found.into_iter().flat_map(|index| [index.name].into_iter().chain(index.aliases)).collect();
                    names.sort();
                    names.dedup();
                    Ok(json!(names))
                }
            }
        })?;
        self.mongo_names.keep(key, &names);
        Ok(names)
    }
}

async fn select(
    state: &AppState,
    target: &Target,
    sql: &str,
    size: usize,
    cursor: Option<&str>,
) -> Result<QueryResult, String> {
    let options = QueryExecutionOptions {
        max_rows: Some(size),
        fetch_size: Some(size),
        result_session_id: cursor.map(str::to_string),
        ..Default::default()
    };
    let (id, database) = (&target.connection_id, &target.database);
    execute_sql_statement_with_options_typed(state, id, database, sql, None, None, options).await.map_err(query_error)
}

/// All rows of a search or a SELECT, for a file that is laid out as a whole.
pub(crate) async fn read_all(state: &AppState, target: &Target, sql: &str) -> Result<Vec<Vec<Value>>, String> {
    const SIZE: usize = 1000;
    let search = dbx_core::db::elasticsearch_driver::supports_rest_search_export(sql);
    let text = match search {
        true => sql.to_string(),
        false => page_plan(sql, None, DatabaseType::Elasticsearch, SIZE, 0).sql_to_execute,
    };
    let (mut rows, mut cursor) = (Vec::new(), None::<String>);
    let result = loop {
        let options = QueryExecutionOptions {
            page_size: Some(SIZE),
            result_session_id: cursor.clone(),
            execution_mode: match search {
                true => QueryExecutionMode::ElasticsearchRestExport { offset: rows.len() },
                false => QueryExecutionMode::default(),
            },
            ..Default::default()
        };
        let (id, database) = (&target.connection_id, &target.database);
        match execute_sql_statement_with_options(state, id, database, &text, None, None, options).await {
            Ok(page) => {
                rows.extend(page.rows);
                cursor = page.session_id.or(cursor);
                if !page.has_more {
                    break Ok(rows);
                }
            }
            Err(error) => break Err(error),
        }
    };
    if let Some(cursor) = cursor {
        release(state, &target.connection_id, &cursor).await;
    }
    result
}

/// What is wrong with the JSON of the requests, as the problems of the MongoDB shell.
pub(crate) fn problems(request: Value) -> Result<Vec<Value>, String> {
    let text = request["text"].as_str().unwrap_or_default();
    let bodies: Vec<(usize, usize)> = mongo_script::call("elasticBodies", &request)?;
    let places = byte_places(text, bodies.iter().flat_map(|&(from, to)| [from, to]));
    let wrong = places.chunks_exact(2).zip(&bodies).filter_map(|(ends, &(from, to))| {
        let body = &text[ends[0]..ends[1]];
        let error = serde_json::from_str::<serde::de::IgnoredAny>(body).err()?;
        let line: usize = body.split_inclusive('\n').take(error.line().saturating_sub(1)).map(str::len).sum();
        let at = body.floor_char_boundary(line + error.column().saturating_sub(1));
        let at = (from + body[..at].encode_utf16().count()).min(to.saturating_sub(1));
        let message = error.to_string();
        let message = message.split_once(" at line").map_or(&*message, |(message, _)| message);
        Some(json!({ "from": at, "to": at + 1, "message": format!("Invalid JSON: {message}"), "error": true }))
    });
    Ok(wrong.collect())
}

/// A request or SQL laid out. None is for the formatter of SQL.
pub(crate) fn layout(request: &Value) -> Result<Option<Value>, String> {
    mongo_script::call("elasticLayout", request)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str =
        "# 你好 🙂\nGET /a/_search\n{\"size\": 1}\n\nDELETE /a/_doc/1\n\n// c\nPOST _bulk\n{\"index\":{}}\n{\"a\":}\n";

    #[test]
    fn requests_are_found_in_a_text() {
        let found = requests(TEXT, DatabaseType::Elasticsearch).unwrap();
        let texts: Vec<_> =
            found.iter().map(|request| (&TEXT[request.start..request.end], request.dangerous)).collect();
        assert_eq!(
            texts,
            [
                ("GET /a/_search\n{\"size\": 1}", false),
                ("DELETE /a/_doc/1", true),
                ("POST _bulk\n{\"index\":{}}\n{\"a\":}", true),
            ]
        );
        assert!(ranges("SELECT * FROM a; SELECT 1", DatabaseType::Elasticsearch).unwrap().is_none());
        assert!(ranges("", DatabaseType::Elasticsearch).unwrap().is_none());
    }

    #[test]
    fn what_is_dangerous_follows_the_web_client() {
        for (text, expected) in [
            ("GET /a", false),
            ("POST /a/_search", false),
            ("POST /a/_doc\n{}", false),
            ("PUT /a/_doc/1\n{}", true),
            ("DELETE /_pit\n{}", false),
            ("POST /a/_delete_by_query?refresh\n{}", true),
            ("POST _reindex\n{}", true),
            ("GET /a\nDELETE /a", true),
        ] {
            assert_eq!(
                requests(text, DatabaseType::Elasticsearch).unwrap().iter().any(|request| request.dangerous),
                expected,
                "{text}"
            );
        }
    }

    #[test]
    fn couchdb_takes_requests_too() {
        let text = "POST /a/_find\n{\"selector\": \"x;y\"}\n\nPOST /a\n{}\nGET /a";
        let found = requests(text, DatabaseType::CouchDb).unwrap();
        assert_eq!(found.iter().map(|request| request.dangerous).collect::<Vec<_>>(), [false, true, false]);
        assert!(requests(text, DatabaseType::DynamoDb).unwrap().is_empty());
    }

    #[test]
    fn the_place_of_wrong_json_is_told() {
        let found = problems(json!({ "text": TEXT })).unwrap();
        let units: Vec<u16> = TEXT.encode_utf16().collect();
        let at = found[0]["from"].as_u64().unwrap() as usize;
        assert_eq!((found.len(), String::from_utf16_lossy(&units[at..])), (1, "}\n".into()));
        assert!(problems(json!({ "text": "GET /a\n{\"b\": [1, 2]}" })).unwrap().is_empty());
        assert_eq!(problems(json!({ "text": "GET /a\n{\"b\": " })).unwrap().len(), 1);
    }

    #[test]
    fn requests_are_laid_out() {
        let request = json!({ "sql": "get a/_search {\"size\":1}", "anchor": 24, "head": 24 });
        assert_eq!(layout(&request).unwrap().unwrap()["text"], "GET /a/_search\n{\n  \"size\": 1\n}");
        assert!(layout(&json!({ "sql": "SELECT 1", "anchor": 0, "head": 0 })).unwrap().is_none());
        let wrong = json!({ "sql": "GET /a\n{", "anchor": 0, "head": 0 });
        assert_eq!(layout(&wrong).unwrap().unwrap()["unsupported"], true);
    }

    #[test]
    fn a_place_is_completed() {
        let offered = |text: &str, known: Value| {
            let place = json!({ "text": text, "cursor": text.len(), "asked": false, "known": known });
            let offer: Value = mongo_script::call("elasticOffer", &place).unwrap();
            offer["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["label"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(offered("GE", Value::Null), ["GET"]);
        assert!(
            offered("GET /or", json!({ "indices": ["orders", "types"] })).iter().any(|label| label.contains("orders"))
        );
        assert!(
            !offered("GET /or", json!({ "indices": ["orders", "types"] })).iter().any(|label| label.contains("types"))
        );
    }
}
