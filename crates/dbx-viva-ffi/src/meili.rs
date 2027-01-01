//! Meilisearch: what its pages ask the server for. They are about documents, settings, keys
//! and tasks of its own, so none of it goes the way of the other document stores.

use dbx_core::connection::AppState;
use dbx_core::db::meilisearch_driver::{
    MeilisearchCreateIndexInput, MeilisearchKeyCreateInput, MeilisearchKeyUpdateInput, MeilisearchTaskSelector,
};
use dbx_core::document_ops as ops;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::Session;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    connection_id: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Action {
    Search(Box<Search>),
    /// Stored documents, which are not limited as what a search finds is.
    Documents {
        index: String,
        filter: Option<String>,
        sort: Option<String>,
        limit: u64,
        offset: u64,
    },
    Document {
        index: String,
        id: String,
    },
    Replace {
        index: String,
        id: String,
        text: String,
    },
    Delete {
        index: String,
        id: String,
    },
    Insert {
        index: String,
        documents: Vec<String>,
    },
    Settings {
        index: String,
    },
    SaveSettings {
        index: String,
        settings: Value,
    },
    Overview {
        index: String,
    },
    CreateIndex(MeilisearchCreateIndexInput),
    DeleteIndex {
        index: String,
    },
    DeleteDocuments {
        index: String,
    },
    Indexes,
    System,
    Keys {
        offset: u64,
        limit: u64,
    },
    Key {
        uid: String,
    },
    CreateKey(MeilisearchKeyCreateInput),
    UpdateKey {
        uid: String,
        #[serde(flatten)]
        changes: MeilisearchKeyUpdateInput,
    },
    DeleteKey {
        uid: String,
    },
    Tasks {
        selector: MeilisearchTaskSelector,
        from: Option<u64>,
        limit: u64,
    },
    Task {
        uid: u64,
        /// The index it has to be of.
        index: Option<String>,
    },
    CancelTasks {
        selector: MeilisearchTaskSelector,
    },
    DeleteTasks {
        selector: MeilisearchTaskSelector,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Search {
    index: String,
    text: Option<String>,
    filter: Option<String>,
    sort: Option<String>,
    limit: u64,
    offset: u64,
    embedder: Option<String>,
    semantic_ratio: Option<f64>,
    scores: bool,
    least_score: Option<f64>,
}

/// The database the web client says the indexes are in.
pub(crate) const PLACE: &str = "default";

fn reply(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

async fn act(state: &AppState, id: &str, action: Action) -> Result<Value, String> {
    match action {
        Action::Search(s) => {
            let found = ops::meilisearch_search_documents_core(
                state,
                id,
                &s.index,
                s.text.as_deref(),
                s.filter.as_deref(),
                s.sort.as_deref(),
                s.limit,
                s.offset,
                s.embedder.as_deref(),
                s.semantic_ratio,
                s.scores,
                s.least_score,
            );
            reply(found.await?)
        }
        Action::Documents { index, filter, sort, limit, offset } => {
            let (filter, sort) = (filter.as_deref(), sort.as_deref());
            reply(ops::meilisearch_fetch_document_page_core(state, id, &index, filter, sort, limit, offset).await?)
        }
        Action::Document { index, id: document } => {
            reply(ops::meilisearch_get_document_core(state, id, &index, &document).await?)
        }
        Action::Replace { index, id: document, text } => {
            reply(ops::update_document_core(state, id, PLACE, &index, &document, &text, None).await?)
        }
        Action::Delete { index, id: document } => {
            reply(ops::delete_document_core(state, id, PLACE, &index, &document, None).await?)
        }
        Action::Insert { index, documents } => {
            reply(ops::save_meilisearch_document_batch_core(state, id, &index, &[], &[], &documents).await?)
        }
        Action::Settings { index } => ops::meilisearch_get_index_settings_core(state, id, &index).await,
        Action::SaveSettings { index, settings } => {
            reply(ops::meilisearch_update_index_settings_core(state, id, &index, &settings).await?)
        }
        Action::Overview { index } => reply(ops::meilisearch_get_index_overview_core(state, id, &index).await?),
        Action::CreateIndex(index) => reply(ops::meilisearch_create_index_core(state, id, &index).await?),
        Action::DeleteIndex { index } => reply(ops::meilisearch_delete_index_core(state, id, &index).await?),
        Action::DeleteDocuments { index } => {
            reply(ops::meilisearch_delete_all_documents_core(state, id, &index).await?)
        }
        Action::Indexes => {
            let found = ops::list_collections_core(state, id, PLACE).await?;
            reply(found.into_iter().map(|index| index.name).collect::<Vec<_>>())
        }
        Action::System => reply(ops::meilisearch_get_system_overview_core(state, id).await?),
        Action::Keys { offset, limit } => reply(ops::meilisearch_list_keys_core(state, id, offset, limit).await?),
        Action::Key { uid } => reply(ops::meilisearch_get_key_core(state, id, &uid).await?),
        Action::CreateKey(key) => reply(ops::meilisearch_create_key_core(state, id, &key).await?),
        Action::UpdateKey { uid, changes } => reply(ops::meilisearch_update_key_core(state, id, &uid, &changes).await?),
        Action::DeleteKey { uid } => reply(ops::meilisearch_delete_key_core(state, id, &uid).await?),
        Action::Tasks { selector, from, limit } => {
            reply(ops::meilisearch_get_tasks_core(state, id, &selector, from, limit).await?)
        }
        Action::Task { uid, index } => reply(ops::meilisearch_get_task_core(state, id, uid, index.as_deref()).await?),
        Action::CancelTasks { selector } => reply(ops::meilisearch_cancel_tasks_core(state, id, &selector).await?),
        Action::DeleteTasks { selector } => reply(ops::meilisearch_delete_tasks_core(state, id, &selector).await?),
    }
}

impl Session {
    pub(crate) fn meili(&self, request: Request) -> Result<Value, String> {
        let Request { connection_id, action } = request;
        self.run(move |state| async move { act(&state, &connection_id, action).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requests_are_told_apart_by_their_action() {
        let read = |request| serde_json::from_value::<Request>(request).map(|request| request.action);
        assert!(matches!(read(json!({"connectionId": "m", "action": "indexes"})), Ok(Action::Indexes)));
        let search = read(
            json!({"connectionId": "m", "action": "search", "index": "a", "limit": 20, "offset": 0, "scores": true}),
        );
        assert!(matches!(search, Ok(Action::Search(search)) if search.scores && search.text.is_none()));
        let key = read(json!({"connectionId": "m", "action": "updateKey", "uid": "k", "name": "n"}));
        assert!(matches!(key, Ok(Action::UpdateKey { changes, .. }) if changes.name.as_deref() == Some("n")));
        assert!(read(json!({"connectionId": "m", "action": "delete", "index": "a"})).is_err());
    }
}
