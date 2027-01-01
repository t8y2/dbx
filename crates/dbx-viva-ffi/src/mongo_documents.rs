//! Reading the documents of a collection and writing changes to them.

use dbx_core::db::document_result::DocumentQueryResult;
use dbx_core::document_ops::{self, DocumentDeleteId};
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::mongo_ops;
use dbx_core::production_safety::is_production_database;
use dbx_core::query::connection_readonly_name;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::mongo_script;
use crate::session::{Session, Target, configured};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PageRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    conditions: Conditions,
    skip: u64,
    limit: i64,
}

/// Which documents of a collection are read.
#[derive(Deserialize)]
pub(crate) struct Conditions {
    pub(crate) name: String,
    /// As they are typed.
    filter: String,
    sort: String,
    /// Without it all documents are read, whatever the filter says.
    filters: bool,
    #[serde(default)]
    structured: Value,
}

impl Conditions {
    pub(crate) fn query(&self, skip: u64, limit: i64) -> Result<Query, String> {
        mongo_script::call(
            "query",
            &json!({
                "collection": self.name, "filter": self.filter, "filters": self.filters, "structured": self.structured,
                "sort": self.sort, "skip": skip, "limit": limit,
            }),
        )
        .map_err(unreadable)
    }
}

/// A query as the core takes it, and as the shell writes it.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Query {
    pub(crate) filter: Option<String>,
    pub(crate) sort: Option<String>,
    preview: String,
    sorted_by: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    #[serde(flatten)]
    query: Query,
    /// The grid of the documents; see `page` in js/mongo.ts.
    #[serde(flatten)]
    grid: serde_json::Map<String, Value>,
    /// The documents, to be handed back for what is made of them.
    source: Source,
    total: u64,
    exact: bool,
    milliseconds: f64,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Source {
    documents: Vec<Value>,
    /// The same with every BSON type written out, when the server's driver does that.
    typed: Option<Vec<Value>>,
    /// The server they are texts of, when it is not MongoDB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
}

impl Source {
    /// The texts of documents of another server.
    pub(crate) fn of(kind: &str, texts: Vec<String>) -> Self {
        Self { documents: texts.into_iter().map(Value::String).collect(), typed: None, kind: Some(kind.into()) }
    }

    pub(crate) fn new(documents: Vec<Value>, typed: Option<Vec<Value>>) -> Self {
        Self { typed: typed.filter(|typed| typed.len() == documents.len()), documents, kind: None }
    }

    /// Whether the documents are texts, which those of Elasticsearch are.
    pub(crate) fn is_text(&self) -> bool {
        self.documents.first().is_some_and(Value::is_string)
    }

    pub(crate) fn len(&self) -> usize {
        self.documents.len()
    }
}

impl From<DocumentQueryResult> for Source {
    fn from(found: DocumentQueryResult) -> Self {
        Self::new(found.documents, found.extended_documents)
    }
}

#[derive(Deserialize)]
pub(crate) struct CountRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
    filter: Option<String>,
}

/// Changes to documents: those of a grid, or a text in place of documents.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
    /// What `plan`, `insertion` or `replacement` of the script takes.
    changes: Value,
    #[serde(default)]
    kind: ChangeKind,
    /// The user has agreed to write to a production database.
    #[serde(default)]
    confirmed: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ChangeKind {
    #[default]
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
#[serde(untagged)]
enum Operation {
    Update {
        update: String,
        document: String,
    },
    /// A document whose ID is only found by a condition, to be deleted without a `document`.
    Match {
        #[serde(rename = "match")]
        filter: String,
        document: Option<String>,
    },
    Delete {
        delete: DocumentDeleteId,
    },
    Insert {
        insert: String,
        /// The document has its types written out.
        #[serde(default)]
        typed: bool,
    },
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReply {
    statements: Vec<String>,
    /// Nothing ran: the database is a production one and the user has to agree.
    needs_confirmation: bool,
}

/// What a filter that failed to be read is told as, over what the script says.
pub(crate) fn unreadable(error: String) -> String {
    if error.is_empty() { "The query cannot be read".into() } else { error }
}

impl SaveReply {
    pub(crate) fn planned(statements: Vec<String>, needs_confirmation: bool) -> Self {
        Self { statements, needs_confirmation }
    }
}

impl Session {
    pub(crate) fn mongo_page(&self, request: PageRequest) -> Result<Page, String> {
        let started = std::time::Instant::now();
        let query = request.conditions.query(request.skip, request.limit)?;
        let (filter, sort) = (query.filter.clone(), query.sort.clone());
        let found = self.run(move |state| async move {
            let Target { connection_id: id, database, .. } = request.target;
            let (filter, sort) = (filter.as_deref(), sort.as_deref());
            document_ops::find_documents_core(
                &state,
                &id,
                &database,
                &request.conditions.name,
                request.skip,
                request.limit,
                filter,
                None,
                sort,
                None,
                None,
                false,
            )
            .await
        })?;
        let milliseconds = started.elapsed().as_secs_f64() * 1000.0;
        let (total, exact) = (found.total, found.total_is_exact);
        let source = Source::from(found);
        let grid = mongo_script::call("page", &source)?;
        Ok(Page { query, grid, source, total, exact, milliseconds })
    }

    pub(crate) fn mongo_count(&self, request: CountRequest) -> Result<u64, String> {
        self.run(move |state| async move {
            let CountRequest { target, name, filter } = request;
            let (id, database) = (&target.connection_id, &target.database);
            mongo_ops::mongo_count_documents_core(&state, id, database, &name, filter.as_deref(), Some("accurate"))
                .await
        })
    }

    /// The commands a save would send.
    pub(crate) fn plan_mongo(&self, request: SaveRequest) -> Result<SaveReply, String> {
        Ok(SaveReply { statements: plan(&request)?.statements, needs_confirmation: false })
    }

    /// Write changes one after the other, as the web client does. What was written before a
    /// change that fails stays, which the error tells.
    pub(crate) fn save_mongo(&self, request: SaveRequest) -> Result<SaveReply, String> {
        let Plan { operations, statements } = plan(&request)?;
        self.run(move |state| async move {
            let Target { connection_id: id, database, .. } = &request.target;
            let connection: ConnectionConfig = configured(&state, id).await?;
            if connection_readonly_name(&state, id).await.is_some() {
                return Err("This connection is read-only.".into());
            }
            if !request.confirmed && is_production_database(&connection, database) {
                return Ok(SaveReply { statements, needs_confirmation: true });
            }
            let count = operations.len();
            for (done, operation) in operations.into_iter().enumerate() {
                let name = &request.name;
                let written = match operation {
                    Operation::Update { update, document } => {
                        document_ops::update_document_core(&state, id, database, name, &update, &document, None)
                            .await
                            .map(|_| ())
                    }
                    Operation::Match { filter, document: Some(document) } if document.starts_with("{\"$") => {
                        mongo_ops::mongo_update_documents_core(
                            &state, id, database, name, &filter, &document, false, None,
                        )
                        .await
                        .map(|_| ())
                    }
                    Operation::Match { filter, document: Some(document) } => {
                        mongo_ops::mongo_replace_document_core(&state, id, database, name, &filter, &document, None)
                            .await
                            .map(|_| ())
                    }
                    Operation::Match { filter, document: None } => {
                        mongo_ops::mongo_delete_documents_core(&state, id, database, name, &filter, false)
                            .await
                            .map(|_| ())
                    }
                    Operation::Delete { delete } => {
                        document_ops::delete_document_core_with_type(&state, id, database, name, delete, None, None)
                            .await
                            .map(|_| ())
                    }
                    Operation::Insert { insert, typed: true } => {
                        document_ops::insert_document_preserving_bson_types_core(
                            &state, id, database, name, &insert, None,
                        )
                        .await
                        .map(|_| ())
                    }
                    Operation::Insert { insert, .. } => {
                        document_ops::insert_document_core(&state, id, database, name, &insert, None).await.map(|_| ())
                    }
                };
                written.map_err(|error| match done {
                    0 => error,
                    _ => format!("{done} of {count} changes were saved before this one failed: {error}"),
                })?;
            }
            Ok(SaveReply { statements, needs_confirmation: false })
        })
    }
}

fn plan(request: &SaveRequest) -> Result<Plan, String> {
    let operations = |function| {
        mongo_script::call(function, &request.changes).map(|operations| Plan { operations, statements: Vec::new() })
    };
    match request.kind {
        ChangeKind::Grid => mongo_script::call("plan", &request.changes),
        ChangeKind::Insert => operations("insertion"),
        ChangeKind::Replace => operations("replacement"),
    }
}
