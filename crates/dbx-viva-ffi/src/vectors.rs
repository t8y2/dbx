//! The databases that search vectors, which are Qdrant, Milvus, Weaviate and ChromaDB: their
//! collections, and what can be changed about those of Milvus. Requests run as queries do.

use dbx_core::db::vector_driver::CollectionInfo;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::query::connection_readonly_name;
use dbx_core::schema;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target};
use crate::tree::{ObjectPage, TreeObject, natural_order};

#[derive(Deserialize)]
pub(crate) struct CollectionRequest {
    #[serde(flatten)]
    target: Target,
    /// The ID of the collection, which is its name but for ChromaDB.
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct ChangeRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Change {
    DropDatabase,
    DropCollection { name: String },
    RenameCollection { name: String, new_name: String },
}

#[derive(Serialize)]
pub(crate) struct CollectionFacts {
    #[serde(flatten)]
    collection: CollectionInfo,
    /// What the connection of ChromaDB has for a user, which is a part of its paths.
    tenant: String,
}

pub(crate) fn keeps_vectors(database_type: DatabaseType) -> bool {
    matches!(
        database_type,
        DatabaseType::Qdrant | DatabaseType::Milvus | DatabaseType::Weaviate | DatabaseType::ChromaDb
    )
}

/// The database the collections right below a connection are in. Those of Milvus are below
/// their databases.
pub(crate) fn vector_place(config: &ConnectionConfig) -> Option<String> {
    if !keeps_vectors(config.db_type) || config.db_type == DatabaseType::Milvus {
        return None;
    }
    let usual = if config.db_type == DatabaseType::ChromaDb { "default_database" } else { "default" };
    Some(config.database.clone().filter(|name| !name.is_empty()).unwrap_or_else(|| usual.into()))
}

impl Session {
    pub(crate) fn vector_collections(&self, target: Target) -> Result<ObjectPage, String> {
        let found = self.run(move |state| async move {
            schema::list_vector_collections_core(&state, &target.connection_id, &target.database).await
        })?;
        let mut collections: Vec<_> =
            found.into_iter().map(|collection| TreeObject::vectors(collection.name, collection.id)).collect();
        collections.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(ObjectPage::all(collections))
    }

    pub(crate) fn vector_collection(&self, request: CollectionRequest) -> Result<CollectionFacts, String> {
        let tenant = self.connection(&request.target.connection_id)?.username;
        self.run(move |state| async move {
            let CollectionRequest { target, id } = request;
            let (connection, database) = (&target.connection_id, &target.database);
            let collection = match schema::get_vector_collection_detail_core(&state, connection, database, &id).await {
                Ok(collection) => collection,
                // ChromaDB only finds a collection by its name. What the list has about it is what
                // the web client shows, which keeps it in the sidebar.
                Err(error) => schema::list_vector_collections_core(&state, connection, database)
                    .await?
                    .into_iter()
                    .find(|collection| collection.id == id)
                    .ok_or(error)?,
            };
            Ok(CollectionFacts { collection, tenant })
        })
    }

    pub(crate) fn change_vectors(&self, request: ChangeRequest) -> Result<(), String> {
        self.run(move |state| async move {
            let (id, database) = (&request.target.connection_id, &request.target.database);
            if let Some(name) = connection_readonly_name(&state, id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            match &request.change {
                Change::DropDatabase => schema::drop_vector_database_core(&state, id, database).await,
                Change::DropCollection { name } => {
                    schema::drop_vector_collection_core(&state, id, database, name).await
                }
                Change::RenameCollection { name, new_name } => {
                    schema::rename_vector_collection_core(&state, id, database, name, new_name).await
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_milvus_has_databases() {
        let place = |kind: &str, database: Option<&str>| {
            let config: ConnectionConfig = serde_json::from_value(serde_json::json!({
                "id": "1", "name": "", "db_type": kind, "host": "", "port": 1, "username": "", "password": "", "database": database,
            }))
            .unwrap();
            vector_place(&config)
        };
        assert_eq!(place("milvus", Some("lab")), None);
        assert_eq!(place("postgres", None), None);
        assert_eq!(place("qdrant", None).as_deref(), Some("default"));
        assert_eq!(place("chromadb", Some("")).as_deref(), Some("default_database"));
        assert_eq!(place("chromadb", Some("mine")).as_deref(), Some("mine"));
    }
}
