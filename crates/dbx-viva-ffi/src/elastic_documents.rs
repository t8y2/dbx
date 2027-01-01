//! Reading the documents of an index and writing changes to them. js/elastic.ts has the rules.
//! The documents of the servers in stores.rs go the same way.

use dbx_core::connection::AppState;
use dbx_core::db::document_result::DocumentQueryResult;
use dbx_core::db::dynamodb_driver::DynamoDbTableDescription;
use dbx_core::document_ops::{self, DocumentDeleteId};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::production_safety::is_production_database;
use dbx_core::query::{close_query_session, connection_readonly_name};
use dbx_core::schema::get_columns_core;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::elastic::PLACE;
use crate::mongo_documents::{Query, SaveReply, Source, unreadable};
use crate::mongo_script;
use crate::session::{Session, Target, configured};
use crate::stores::Store;

/// Which documents of an index are read.
#[derive(Deserialize)]
pub(crate) struct Conditions {
    name: String,
    /// As they are typed.
    filter: String,
    sort: String,
    /// Without it only the text is searched for.
    filters: bool,
    #[serde(default)]
    text: String,
    /// What the builder makes of its rules.
    #[serde(default)]
    rules: String,
    /// Of a table of DynamoDB, in place of the table itself.
    #[serde(default)]
    index: String,
}

impl Conditions {
    fn query(&self, store: Store, limit: usize, skip: usize) -> Result<Query, String> {
        mongo_script::call(
            "elasticQuery",
            &json!({
                "collection": self.name, "filter": self.filter, "filters": self.filters, "sort": self.sort,
                "text": self.text, "rules": self.rules, "limit": limit, "skip": skip, "kind": store.kind(), "index": self.index,
            }),
        )
        .map_err(unreadable)
    }

    /// Documents from a cursor on, or the first ones, with the cursor of those after them.
    pub(crate) async fn read(
        &self,
        state: &AppState,
        id: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<(Source, Option<String>), String> {
        let store = Store::at(state, id).await?;
        let limit = limit.min(store.most());
        let query = self.query(store, limit, 0)?;
        let found = find(state, store, id, &self.name, &query, limit, cursor).await?;
        let next = found.next_cursor.clone();
        Ok((raw(found, store), next))
    }
}

async fn find(
    state: &AppState,
    store: Store,
    id: &str,
    index: &str,
    query: &Query,
    limit: usize,
    cursor: Option<&str>,
) -> Result<DocumentQueryResult, String> {
    let (filter, sort) = (query.filter.as_deref(), query.sort.as_deref());
    store.find(state, id, PLACE, index, filter, sort, limit, cursor).await
}

/// The documents as texts: their numbers can have more digits than the script reads.
fn raw(found: DocumentQueryResult, store: Store) -> Source {
    let texts = match found.raw_documents {
        Some(raw) if raw.len() == found.documents.len() => raw,
        _ => found.documents.iter().map(Value::to_string).collect(),
    };
    Source::of(store.kind(), texts)
}

/// Let go of what the server keeps for a cursor. It does so itself after a while.
pub(crate) async fn release(state: &AppState, id: &str, cursor: &str) {
    let _ = close_query_session(state, id, PLACE, cursor, None, None).await;
}

/// The way to a page: a server only tells where the next one begins.
pub(crate) struct Walk {
    /// Where to begin, if not at the first page, and how many pages are before that.
    pub(crate) cursor: Option<String>,
    pub(crate) before: usize,
    /// The pages to read over.
    pub(crate) steps: usize,
}

/// A page with where each one after the beginning begins, the last being the one after it.
pub(crate) struct Walked<T> {
    pub(crate) page: T,
    pub(crate) cursors: Vec<String>,
    /// The way began at the first page after all.
    pub(crate) restarted: bool,
}

impl Walk {
    /// Go to the page. The last one there is stands for those after it. A cursor is forgotten
    /// by the server after a while; then the way begins at the first page.
    pub(crate) async fn to<T, F: Future<Output = Step<T>>>(
        self,
        read: impl Fn(Option<String>) -> F,
    ) -> Result<Walked<T>, String> {
        let begin = self.cursor.clone();
        match walk(&read, begin.clone(), self.steps).await {
            Ok((page, cursors)) => Ok(Walked { page, cursors, restarted: false }),
            Err(error) if begin.is_none() => Err(error),
            Err(_) => {
                let (page, cursors) = walk(&read, None, self.before + self.steps).await?;
                Ok(Walked { page, cursors, restarted: true })
            }
        }
    }
}

/// A page, and where the one after it begins.
type Step<T> = Result<(T, Option<String>), String>;

async fn walk<T, F: Future<Output = Step<T>>>(
    read: &impl Fn(Option<String>) -> F,
    mut from: Option<String>,
    steps: usize,
) -> Result<(T, Vec<String>), String> {
    let mut cursors = Vec::new();
    for left in (0..=steps).rev() {
        let (page, next) = read(from).await?;
        cursors.extend(next.clone());
        if left == 0 || next.is_none() {
            return Ok((page, cursors));
        }
        from = next;
    }
    unreachable!("the last step returns")
}

#[derive(Deserialize)]
pub(crate) struct PageRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    conditions: Conditions,
    limit: usize,
    /// Where to read from: a page is only found from the one before it.
    cursor: Option<String>,
    /// How many pages are before that.
    before: usize,
    /// The pages to read over.
    steps: usize,
    /// Tell of the fields of the index as well.
    fields: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    #[serde(flatten)]
    query: Query,
    /// See `elasticPage` in js/elastic.ts.
    #[serde(flatten)]
    grid: serde_json::Map<String, Value>,
    source: Source,
    total: u64,
    exact: bool,
    milliseconds: f64,
    /// Where each page after the cursor begins, the last being that after this one.
    cursors: Vec<String>,
    restarted: bool,
    mapping: Option<Vec<Field>>,
    /// The keys and the indexes of a table of DynamoDB.
    table: Option<DynamoDbTableDescription>,
}

#[derive(Serialize)]
struct Field {
    name: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
pub(crate) struct CursorRequest {
    #[serde(flatten)]
    target: Target,
    cursor: String,
}

#[derive(Deserialize)]
pub(crate) struct CountRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
    filter: Option<String>,
}

/// Changes to documents, as `SaveRequest` of MongoDB.
#[derive(Deserialize)]
pub(crate) struct SaveRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
    changes: Value,
    kind: ChangeKind,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ChangeKind {
    Grid,
    Insert,
    Replace,
}

#[derive(Default, Deserialize)]
struct Plan {
    operations: Vec<Operation>,
    #[serde(default)]
    statements: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Operation {
    Put {
        id: String,
        document: String,
        routing: Option<String>,
    },
    Insert {
        document: String,
        routing: Option<String>,
    },
    Delete {
        id: String,
        routing: Option<String>,
        /// Of a server before 7.
        #[serde(rename = "type")]
        kind: Option<String>,
    },
}

impl Operation {
    async fn run(self, state: &AppState, id: &str, index: &str) -> Result<(), String> {
        match self {
            Self::Put { id: document_id, document, routing } => {
                document_ops::update_document_core(state, id, PLACE, index, &document_id, &document, routing.as_deref())
                    .await
                    .map(|_| ())
            }
            Self::Insert { document, routing } => {
                document_ops::insert_document_core(state, id, PLACE, index, &document, routing.as_deref())
                    .await
                    .map(|_| ())
            }
            Self::Delete { id: document_id, routing, kind } => document_ops::delete_document_core_with_type(
                state,
                id,
                PLACE,
                index,
                DocumentDeleteId::Text(document_id),
                routing.as_deref(),
                kind.as_deref(),
            )
            .await
            .map(|_| ()),
        }
    }
}

impl Session {
    pub(crate) fn elastic_page(&self, request: PageRequest) -> Result<Page, String> {
        let started = std::time::Instant::now();
        let PageRequest { target, conditions, limit, cursor, before, steps, fields } = request;
        let store = Store::of(self.database_type(&target.connection_id)?).ok_or("This connection has no documents")?;
        let limit = limit.min(store.most());
        let skip = (before + steps) * limit;
        let query = conditions.query(store, limit, if store.walks() { 0 } else { skip })?;
        let (Walked { page: found, cursors, restarted }, query, mapping, table) =
            self.run(move |state| async move {
                let id = &target.connection_id;
                let walk = Walk { cursor, before, steps };
                let (pool, name, asked) = (&state, &conditions.name, &query);
                let found = walk
                    .to(|cursor| async move {
                        let found = find(pool, store, id, name, asked, limit, cursor.as_deref()).await?;
                        let next = found.next_cursor.clone();
                        Ok((found, next))
                    })
                    .await?;
                // The documents are what counts: without the mapping they only have no types.
                let typed = matches!(store, Store::Elastic | Store::Solr);
                let mapping = match fields && typed {
                    true => get_columns_core(&state, id, PLACE, "", &conditions.name).await.ok(),
                    false => None,
                };
                let table = match fields && store == Store::Dynamo {
                    true => Some(document_ops::describe_dynamodb_table_core(&state, id, &conditions.name).await?),
                    false => None,
                };
                Ok((found, query, mapping, table))
            })?;
        let milliseconds = started.elapsed().as_secs_f64() * 1000.0;
        let (mut total, mut exact) = (found.total, found.total_is_exact);
        if store == Store::Dynamo {
            // It only knows what it has read, and whether there is more.
            let reached = cursors.len() - usize::from(found.next_cursor.is_some());
            let first = if restarted { 0 } else { before };
            (total, exact) = (((first + reached) * limit) as u64 + total, found.next_cursor.is_none());
        }
        let source = raw(found, store);
        let grid = mongo_script::call("elasticPage", &source)?;
        let field = |column: dbx_core::db::ColumnInfo| Field { name: column.name, kind: column.data_type };
        let mapping = mapping.map(|columns| columns.into_iter().map(field).collect());
        Ok(Page { query, grid, source, total, exact, milliseconds, cursors, restarted, mapping, table })
    }

    pub(crate) fn release_elastic(&self, request: CursorRequest) -> Result<(), String> {
        self.run(move |state| async move {
            release(&state, &request.target.connection_id, &request.cursor).await;
            Ok(())
        })
    }

    pub(crate) fn elastic_count(&self, request: CountRequest) -> Result<u64, String> {
        self.run(move |state| async move {
            let CountRequest { target, name, filter } = request;
            let id = &target.connection_id;
            Store::at(&state, id).await?.count(&state, id, &name, filter.as_deref()).await
        })
    }

    pub(crate) fn plan_elastic(&self, request: SaveRequest) -> Result<SaveReply, String> {
        self.run(move |state| async move { Ok(SaveReply::planned(plan(&state, request).await?.1.statements, false)) })
    }

    /// Write changes one after the other, as the web client does, and as `save_mongo`.
    pub(crate) fn save_elastic(&self, request: SaveRequest) -> Result<SaveReply, String> {
        self.run(move |state| async move {
            let (request, Plan { operations, statements }) = plan(&state, request).await?;
            let id = &request.target.connection_id;
            let connection: ConnectionConfig = configured(&state, id).await?;
            if connection_readonly_name(&state, id).await.is_some() {
                return Err("This connection is read-only.".into());
            }
            if !request.confirmed && is_production_database(&connection, PLACE) {
                return Ok(SaveReply::planned(statements, true));
            }
            let count = operations.len();
            for (done, operation) in operations.into_iter().enumerate() {
                operation.run(&state, id, &request.name).await.map_err(|error| match done {
                    0 => error,
                    _ => format!("{done} of {count} changes were saved before this one failed: {error}"),
                })?;
            }
            Ok(SaveReply::planned(statements, false))
        })
    }
}

async fn plan(state: &AppState, mut request: SaveRequest) -> Result<(SaveRequest, Plan), String> {
    let id = &request.target.connection_id;
    let store = Store::at(state, id).await?;
    if store != Store::Elastic {
        store.tell(state, id, &request.name, &mut request.changes).await?;
    }
    let operations = |function| {
        mongo_script::call(function, &request.changes).map(|operations| Plan { operations, statements: Vec::new() })
    };
    let plan = match (request.kind, store) {
        (ChangeKind::Grid, Store::Elastic) => mongo_script::call("elasticPlan", &request.changes),
        (ChangeKind::Insert, Store::Elastic) => operations("elasticInsertion"),
        (ChangeKind::Replace, Store::Elastic) => operations("elasticReplacement"),
        (ChangeKind::Grid, _) => mongo_script::call("storePlan", &request.changes),
        (ChangeKind::Insert, _) => operations("storeInsertion"),
        (ChangeKind::Replace, _) => operations("storeReplacement"),
    }?;
    Ok((request, plan))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(function: &'static str, request: Value) -> Value {
        mongo_script::call(function, &request).unwrap()
    }

    #[tokio::test]
    async fn a_page_is_found_from_the_one_before_it() {
        // Three pages, where the server has forgotten a cursor that is old.
        let read = |cursor: Option<String>| async move {
            let page = match cursor.as_deref() {
                Some("old") => return Err("expired".to_string()),
                cursor => cursor.map_or(0, |cursor| cursor.parse::<usize>().unwrap()),
            };
            Ok((page, (page < 2).then(|| (page + 1).to_string())))
        };
        for (cursor, before, steps, page, cursors, restarted) in [
            (None, 0, 0, 0, vec!["1"], false),
            (None, 0, 2, 2, vec!["1", "2"], false),
            (Some("1"), 1, 0, 1, vec!["2"], false),
            (Some("1"), 1, 7, 2, vec!["2"], false),
            (Some("old"), 1, 1, 2, vec!["1", "2"], true),
        ] {
            let walk = Walk { cursor: cursor.map(str::to_string), before, steps };
            let found = walk.to(read).await.unwrap();
            assert_eq!(
                (found.page, found.cursors, found.restarted),
                (page, cursors.iter().map(|c| c.to_string()).collect(), restarted)
            );
        }
    }

    #[test]
    fn large_numbers_keep_their_digits() {
        let document = r#"{"_id":"1","n":9007199254740993,"o":{"m":12345678901234567890},"gone":null}"#;
        let page = call("elasticPage", json!({ "documents": [document] }));
        assert_eq!(page["columns"], json!(["_id", "n", "o", "gone"]));
        assert_eq!(
            page["rows"][0],
            json!(["1", "9007199254740993", {"text": r#"{"m":12345678901234567890}"#, "json": true}, null])
        );
        let plan = call(
            "elasticPlan",
            json!({
                "collection": "i", "columns": ["_id", "n", "o", "gone"], "documents": [document], "deleted": [], "added": [],
                "cells": [{"row": 0, "column": 3, "value": "x"}, {"row": 0, "column": 0, "value": "2"}],
            }),
        );
        assert_eq!(
            plan["operations"],
            json!([{"action": "put", "id": "1", "document": r#"{"n":9007199254740993,"o":{"m":12345678901234567890},"gone":"x"}"#}])
        );
    }

    #[test]
    fn changes_name_the_routing_of_a_document() {
        let columns = json!(["_id", "_routing", "a"]);
        let documents = json!([r#"{"_id":"a/b","_routing":"t 1","a":1}"#]);
        let plan = call(
            "elasticPlan",
            json!({
                "collection": "i", "columns": columns, "documents": documents, "deleted": [0],
                "cells": [{"row": 0, "column": 2, "value": null}],
                "added": [{"values": ["", "r", "[1]"]}, {"values": ["5", null, {"$null": true}]}],
            }),
        );
        assert_eq!(
            plan["operations"],
            json!([
                {"action": "put", "id": "a/b", "document": "{}", "routing": "t 1"},
                {"action": "delete", "id": "a/b", "routing": "t 1"},
                {"action": "insert", "document": "{\"a\":[1]}", "routing": "r"},
                {"action": "put", "id": "5", "document": "{}"},
            ])
        );
        assert_eq!(plan["statements"][1], "DELETE /i/_doc/a%2Fb?routing=t%201");
    }

    #[test]
    fn a_document_moves_when_its_identity_changes() {
        let documents = json!([r#"{"_id":"1","_routing":"r","a":1}"#]);
        let replace = |text: &str| call("elasticReplacement", json!({ "documents": documents, "text": text }));
        assert_eq!(
            replace(r#"{"_id":"1","a":2}"#),
            json!([{"action": "put", "id": "1", "document": "{\"a\":2}", "routing": "r"}])
        );
        assert_eq!(
            replace(r#"{"_id":"1","_routing":"","a":2}"#),
            json!([{"action": "put", "id": "1", "document": "{\"a\":2}"}, {"action": "delete", "id": "1", "routing": "r"}])
        );
        let failed = mongo_script::call::<Value>(
            "elasticReplacement",
            &json!({"documents": documents, "text": "{\"_id\":\" \"}"}),
        );
        assert!(failed.unwrap_err().contains("_id is required"));
    }

    #[test]
    fn the_query_has_the_filter_the_rules_and_the_text() {
        let rules = call(
            "elasticRules",
            json!({"rules": [
                {"id": "1", "fieldName": "city", "elasticsearchClause": "must_not", "elasticsearchQueryType": "term", "rawValue": "Lyon"},
                {"id": "2", "fieldName": "n", "elasticsearchClause": "filter", "elasticsearchQueryType": "range_gte", "rawValue": ""},
            ]}),
        );
        assert_eq!(rules["count"], 1);
        let query = call(
            "elasticQuery",
            json!({"collection": "i", "filter": "{a: 1}", "filters": true, "sort": "{a: -1}", "text": "x*", "rules": rules["rules"], "limit": 5}),
        );
        assert_eq!(
            serde_json::from_str::<Value>(query["filter"].as_str().unwrap()).unwrap(),
            json!({"$and": [
                {"$and": [{"a": 1}, {"$esQuery": {"bool": {"must_not": [{"term": {"city": "Lyon"}}]}}}]},
                {"$esQuery": {"query_string": {"query": "x*", "lenient": true}}},
            ]})
        );
        assert_eq!(query["sortedBy"], json!({"column": "a", "descending": true}));
        assert!(query["preview"].as_str().unwrap().starts_with("POST /i/_search\n{"));
    }
}
