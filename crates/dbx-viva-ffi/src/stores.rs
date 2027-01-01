//! The servers that keep documents like Elasticsearch does, each with its own way to read
//! and to write them: DynamoDB, CouchDB and Solr. elastic_documents.rs asks here what is
//! different, and js/stores.ts has the rules of their changes.

use dbx_core::connection::AppState;
use dbx_core::db::document_result::DocumentQueryResult;
use dbx_core::db::dynamodb_driver::DynamoDbTableDescription;
use dbx_core::document_ops::{count_document_store_documents_core, describe_dynamodb_table_core, find_documents_core};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use serde_json::{Value, json};

use crate::meili;
use crate::session::{Session, Target, configured};
use crate::tree::{ObjectPage, TreeObject, natural_order};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Store {
    Elastic,
    Dynamo,
    Couch,
    Solr,
}

/// How many documents of CouchDB are read at once to count those a selector finds.
const COUNTED: usize = 1000;

impl Store {
    pub(crate) fn of(database_type: DatabaseType) -> Option<Self> {
        Some(match database_type {
            DatabaseType::Elasticsearch | DatabaseType::Easysearch => Self::Elastic,
            DatabaseType::DynamoDb => Self::Dynamo,
            DatabaseType::CouchDb => Self::Couch,
            DatabaseType::Solr => Self::Solr,
            _ => return None,
        })
    }

    pub(crate) async fn at(state: &AppState, id: &str) -> Result<Self, String> {
        Self::of(configured(state, id).await?.db_type).ok_or_else(|| "This connection has no such documents".into())
    }

    /// Its name in the scripts.
    pub(crate) fn kind(self) -> &'static str {
        match self {
            Self::Elastic => "elasticsearch",
            Self::Dynamo => "dynamodb",
            Self::Couch => "couchdb",
            Self::Solr => "solr",
        }
    }

    /// The most documents it returns at once, unless it was set up for more.
    pub(crate) fn most(self) -> usize {
        match self {
            Self::Dynamo => 1000,
            _ => 10_000,
        }
    }

    /// Whether a page is only found from the one before it. The others take the number of
    /// documents before it, which stands for the cursor here.
    pub(crate) fn walks(self) -> bool {
        matches!(self, Self::Elastic | Self::Dynamo)
    }

    /// Documents from a cursor on, or the first ones, with the cursor of those after them.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn find(
        self,
        state: &AppState,
        id: &str,
        place: &str,
        name: &str,
        filter: Option<&str>,
        sort: Option<&str>,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<DocumentQueryResult, String> {
        let skip = match (self.walks(), cursor) {
            (false, Some(cursor)) => cursor.parse().map_err(|_| "This page cannot be found")?,
            _ => 0,
        };
        let from = cursor.filter(|_| self.walks());
        let kept = self == Self::Elastic; // its server keeps what the cursor is of
        let mut found =
            find_documents_core(state, id, place, name, skip, limit as i64, filter, None, sort, None, from, kept)
                .await?;
        if !self.walks() {
            let read = found.documents.len();
            found.next_cursor = (read >= limit).then(|| (skip + read as u64).to_string());
        }
        Ok(found)
    }

    /// Count the documents a filter finds.
    pub(crate) async fn count(
        self,
        state: &AppState,
        id: &str,
        name: &str,
        filter: Option<&str>,
    ) -> Result<u64, String> {
        // The driver of CouchDB counts all documents whatever the filter is.
        if self != Self::Couch || filter.is_none() {
            return count_document_store_documents_core(state, id, name, filter).await;
        }
        let mut count = 0;
        let mut cursor = None;
        loop {
            let found = self.find(state, id, "", name, filter, None, COUNTED, cursor.as_deref()).await?;
            count += found.documents.len() as u64;
            cursor = found.next_cursor;
            if cursor.is_none() {
                return Ok(count);
            }
        }
    }

    /// What the scripts need to know besides the changes they are given.
    pub(crate) async fn tell(self, state: &AppState, id: &str, name: &str, changes: &mut Value) -> Result<(), String> {
        changes["kind"] = self.kind().into();
        changes["collection"] = name.into();
        if self == Self::Dynamo {
            let table = describe_dynamodb_table_core(state, id, name).await?;
            changes["keys"] = json!(key_names(&table));
        }
        Ok(())
    }
}

fn key_names(table: &DynamoDbTableDescription) -> Vec<&str> {
    std::iter::once(&table.partition_key).chain(&table.sort_key).map(|key| key.name.as_str()).collect()
}

/// The place that the tree has for what is right below a connection to such a server.
pub(crate) fn store_place(config: &ConnectionConfig) -> Option<String> {
    if config.db_type == DatabaseType::Meilisearch {
        return Some(meili::PLACE.into());
    }
    Some(match Store::of(config.db_type)? {
        Store::Elastic => return None, // whose indices have a list of their own
        Store::Dynamo => config.database.clone().filter(|region| !region.is_empty()).unwrap_or("us-east-1".into()),
        Store::Couch | Store::Solr => "default".into(),
    })
}

impl Session {
    pub(crate) fn store_collections(&self, target: Target, store: Option<Store>) -> Result<ObjectPage, String> {
        let found = self.run(move |state| async move {
            dbx_core::document_ops::list_collections_core(&state, &target.connection_id, &target.database).await
        })?;
        let mut collections: Vec<_> = found
            .into_iter()
            .map(|collection| match store {
                Some(Store::Dynamo) => TreeObject::items(collection.name),
                _ => TreeObject::index(collection.name, collection.aliases),
            })
            .collect();
        collections.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(ObjectPage::all(collections))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mongo_script;

    #[test]
    fn a_table_has_one_or_two_attributes_for_its_key() {
        let mut table: DynamoDbTableDescription = serde_json::from_value(json!({
            "name": "orders", "status": "ACTIVE", "itemCount": 0, "sizeBytes": 0, "indexes": [],
            "partitionKey": {"name": "customer", "attributeType": "S"}, "sortKey": {"name": "number", "attributeType": "N"},
        }))
        .unwrap();
        assert_eq!(key_names(&table), ["customer", "number"]);
        table.sort_key = None;
        assert_eq!(key_names(&table), ["customer"]);
    }

    fn call(function: &'static str, request: Value) -> Result<Value, String> {
        mongo_script::call(function, &request)
    }

    #[test]
    fn an_item_has_its_key_twice() {
        let request = |added: Value| {
            json!({
                "kind": "dynamodb", "collection": "orders", "keys": ["customer", "number"], "columns": ["_id", "customer", "number", "paid"],
                "documents": [r#"{"_id":{"customer":"a","number":12345678901234567890},"customer":"a","number":12345678901234567890,"paid":true}"#],
                "cells": [{"row": 0, "column": 3, "value": null}], "deleted": [0], "added": [{"values": added}],
            })
        };
        let plan = call("storePlan", request(json!([r#"{"customer":"b","number":1}"#, null, null, "no"]))).unwrap();
        let key = r#"{"customer":"a","number":12345678901234567890}"#;
        assert_eq!(
            plan["operations"],
            json!([
                {"action": "put", "id": key, "document": r#"{"customer":"a","number":12345678901234567890}"#},
                {"action": "delete", "id": key},
                {"action": "insert", "document": r#"{"paid":"no","_id":{"customer":"b","number":1},"customer":"b","number":1}"#},
            ])
        );
        assert!(call("storePlan", request(json!([null, "b", null, null]))).unwrap_err().contains("number"));
    }

    #[test]
    fn a_document_under_another_id_is_a_new_one() {
        let replace = |text: &str| {
            let old = r#"{"_id":"a","_rev":"1-x","n":1}"#;
            call("storeReplacement", json!({"kind": "couchdb", "collection": "c", "documents": [old], "text": text}))
                .unwrap()
        };
        assert_eq!(
            replace(r#"{"_id":"a","_rev":"1-x","n":2}"#),
            json!([{"action": "put", "id": "a", "document": r#"{"_rev":"1-x","n":2}"#}])
        );
        assert_eq!(
            replace(r#"{"_id":"b","_rev":"1-x","n":2}"#),
            json!([{"action": "put", "id": "b", "document": r#"{"n":2}"#}, {"action": "delete", "id": "a"}])
        );
    }

    #[test]
    fn couchdb_takes_the_options_of_an_expression_in_it() {
        let rules =
            json!([{"id": "1", "fieldName": "title", "mode": "not-like", "rawValue": "a.b", "conjunction": "AND"}]);
        let source = json!({"documents": [r#"{"title":"x"}"#], "typed": null});
        let made = call("filterOf", json!({"typed": "", "rules": rules, "source": source, "kind": "couchdb"})).unwrap();
        assert_eq!(made["filter"], r#"{"title":{"$not":{"$regex":"(?i)a\\.b"}}}"#);
    }
}
