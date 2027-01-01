//! What the client knows of Elasticsearch, and of Easysearch that has the same API: the
//! indices of a server, what it says of one, and emptying it.

use dbx_core::db::elasticsearch_driver::ElasticsearchDeleteByQueryResult;
use dbx_core::document_ops::{self, ElasticsearchIndexMetadataKind};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::connection_readonly_name;
use serde::Deserialize;
use serde_json::Value;

use crate::session::{Session, Target};
use crate::tree::{ObjectPage, TreeObject, natural_order};

/// A server has no databases. This is what the web client calls the one place there is.
pub(crate) const PLACE: &str = "default";

#[derive(Deserialize)]
pub(crate) struct IndexRequest {
    #[serde(flatten)]
    target: Target,
    name: String,
}

#[derive(Deserialize)]
pub(crate) struct MetadataRequest {
    #[serde(flatten)]
    index: IndexRequest,
    kind: ElasticsearchIndexMetadataKind,
}

pub(crate) fn speaks_elastic(database_type: DatabaseType) -> bool {
    matches!(database_type, DatabaseType::Elasticsearch | DatabaseType::Easysearch)
}

impl Session {
    /// The indices of a server with their aliases. Those of a pattern are one when the
    /// connection groups them.
    pub(crate) fn elastic_indices(&self, target: Target) -> Result<ObjectPage, String> {
        let found = self.run(move |state| async move {
            document_ops::list_collections_core(&state, &target.connection_id, PLACE).await
        })?;
        let mut indices: Vec<_> = found.into_iter().map(|index| TreeObject::index(index.name, index.aliases)).collect();
        indices.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(ObjectPage::all(indices))
    }

    pub(crate) fn elastic_metadata(&self, request: MetadataRequest) -> Result<Value, String> {
        self.run(move |state| async move {
            let MetadataRequest { index: IndexRequest { target, name }, kind } = request;
            document_ops::elasticsearch_get_index_metadata_core(&state, &target.connection_id, &name, kind).await
        })
    }

    /// Delete all documents of an index, or of all indices a pattern is for.
    pub(crate) fn clear_elastic(&self, request: IndexRequest) -> Result<ElasticsearchDeleteByQueryResult, String> {
        self.run(move |state| async move {
            let id = &request.target.connection_id;
            if let Some(name) = connection_readonly_name(&state, id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            document_ops::elasticsearch_delete_all_documents_core(&state, id, &request.name).await
        })
    }
}
