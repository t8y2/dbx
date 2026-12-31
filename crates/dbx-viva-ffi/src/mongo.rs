//! What the client knows of MongoDB beyond the shared tree: collections, their fields, and
//! the changes of the sidebar's menus.

use std::collections::{BTreeSet, HashMap, HashSet};

use dbx_core::db::ColumnInfo;
use dbx_core::models::connection::DatabaseType;
use dbx_core::mongo_ops;
use dbx_core::query::connection_readonly_name;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::session::{Session, Target};
use crate::tree::{ObjectPage, TreeObject, natural_order};

/// A change of the sidebar's menus.
#[derive(Deserialize)]
pub(crate) struct MongoChange {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Change {
    CreateDatabase,
    DropDatabase,
    CreateCollection {
        collection: String,
        /// The command that makes one with options.
        #[serde(default)]
        command: Option<String>,
    },
    DropCollection {
        collection: String,
    },
    ClearCollection {
        collection: String,
    },
    RenameCollection {
        collection: String,
        new_name: String,
    },
    CloneCollection {
        collection: String,
        new_name: String,
    },
    /// Without a name all indexes are dropped but the one of `_id`.
    DropIndexes {
        collection: String,
        name: Option<String>,
    },
}

impl Session {
    pub(crate) fn is_mongo(&self, connection_id: &str) -> Result<bool, String> {
        Ok(self.connection(connection_id)?.db_type == DatabaseType::MongoDb)
    }

    /// The collections and views of a database. Those that make up a GridFS bucket are
    /// not among them.
    pub(crate) fn mongo_collections(&self, target: Target) -> Result<ObjectPage, String> {
        let collections = self.run(move |state| async move {
            mongo_ops::mongo_list_collections_core(&state, &target.connection_id, &target.database).await
        })?;
        let parts: HashSet<String> = collections
            .iter()
            .filter_map(|collection| collection.bucket_name.as_ref())
            .flat_map(|bucket| [format!("{bucket}.files"), format!("{bucket}.chunks")])
            .collect();
        let mut objects: Vec<_> = collections
            .into_iter()
            .filter(|collection| collection.kind.as_deref() != Some("bucket") && !parts.contains(&collection.name))
            .map(|collection| TreeObject::collection(collection.name, collection.kind.as_deref().unwrap_or_default()))
            .collect();
        objects.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(ObjectPage::all(objects))
    }

    /// The fields that some of the documents of a collection have.
    pub(crate) fn mongo_fields(&self, target: Target, name: String) -> Result<Vec<ColumnInfo>, String> {
        let sample = self.run(move |state| async move {
            let Target { connection_id: id, database, .. } = target;
            const SAMPLE: &str = r#"[{"$sample":{"size":100}}]"#;
            const LIMIT: Option<&str> = Some(r#"{"maxTimeMS":5000}"#);
            match mongo_ops::mongo_aggregate_documents_core(&state, &id, &database, &name, SAMPLE, Some(100), LIMIT)
                .await
            {
                Ok(sample) => Ok(sample),
                Err(_) => {
                    mongo_ops::mongo_find_documents_core(
                        &state,
                        &id,
                        &database,
                        &name,
                        0,
                        100,
                        Some("{}"),
                        None,
                        None,
                        None,
                    )
                    .await
                }
            }
        })?;
        let documents = match sample.extended_documents {
            Some(typed) if typed.len() == sample.documents.len() => typed,
            _ => sample.documents,
        };
        let column = |(name, types): (String, BTreeSet<&'static str>)| ColumnInfo {
            data_type: types.into_iter().collect::<Vec<_>>().join(" | "),
            is_nullable: true,
            is_primary_key: name == "_id",
            name,
            ..Default::default()
        };
        Ok(field_types(&documents).into_iter().map(column).collect())
    }

    pub(crate) fn change_mongo(&self, request: MongoChange) -> Result<Value, String> {
        self.mongo_names.forget();
        let MongoChange { target: Target { connection_id: id, database, .. }, change } = request;
        self.run(move |state| async move {
            if let Some(name) = connection_readonly_name(&state, &id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            let (state, id, database) = (&*state, id.as_str(), database.as_str());
            match change {
                Change::CreateDatabase => mongo_ops::mongo_create_database_core(state, id, database).await?,
                Change::DropDatabase => mongo_ops::mongo_drop_database_core(state, id, database).await?,
                Change::CreateCollection { command: Some(command), .. } => {
                    mongo_ops::mongo_run_command_core(state, id, database, &command).await?;
                }
                Change::CreateCollection { collection, .. } => {
                    mongo_ops::mongo_create_collection_core(state, id, database, &collection).await?
                }
                Change::DropCollection { collection } => {
                    mongo_ops::mongo_drop_collection_core(state, id, database, &collection).await?
                }
                Change::ClearCollection { collection } => {
                    let deleted =
                        mongo_ops::mongo_delete_documents_core(state, id, database, &collection, "{}", true).await?;
                    return Ok(json!({ "affected": deleted }));
                }
                Change::RenameCollection { collection, new_name } => {
                    mongo_ops::mongo_rename_collection_core(state, id, database, &collection, &new_name).await?
                }
                Change::CloneCollection { collection, new_name } => {
                    let copied =
                        mongo_ops::mongo_clone_collection_core(state, id, database, &collection, &new_name).await?;
                    return serde_json::to_value(copied).map_err(|error| error.to_string());
                }
                Change::DropIndexes { collection, name } => {
                    let one = name.is_some();
                    let name = name.map(|name| json!(name).to_string());
                    let dropped =
                        mongo_ops::mongo_drop_indexes_core(state, id, database, &collection, name.as_deref(), one)
                            .await?;
                    return serde_json::to_value(dropped).map_err(|error| error.to_string());
                }
            }
            Ok(Value::Null)
        })
    }
}

/// The BSON type a wrapper of extended JSON stands for, as `mongoExtendedJsonValueType`.
fn wrapped_type(value: &Value) -> Option<&'static str> {
    let fields = value.as_object()?;
    if fields.len() == 2 && fields.contains_key("$code") && fields.contains_key("$scope") {
        return Some("javascript");
    }
    if fields.len() != 1 {
        return None;
    }
    Some(match fields.keys().next()?.as_str() {
        "$binary" => "binary",
        "$code" => "javascript",
        "$date" => "date",
        "$dbPointer" => "dbPointer",
        "$maxKey" => "maxKey",
        "$minKey" => "minKey",
        "$numberDecimal" => "decimal128",
        "$numberDouble" => "double",
        "$numberInt" => "int32",
        "$numberLong" => "int64",
        "$oid" => "objectId",
        "$regularExpression" => "regex",
        "$symbol" => "symbol",
        "$timestamp" => "timestamp",
        "$undefined" => "undefined",
        "$uuid" => "uuid",
        _ => return None,
    })
}

fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(text) if text.starts_with("ISODate(\"") && text.ends_with("\")") => "date",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => wrapped_type(value).unwrap_or("object"),
    }
}

/// The paths of the fields of documents with the types they have, by name, as
/// `inferMongoCompletionFields`.
fn field_types(documents: &[Value]) -> Vec<(String, BTreeSet<&'static str>)> {
    let mut found = HashMap::new();
    for document in documents {
        collect_types(document, "", &mut found, 0);
    }
    let mut fields: Vec<_> = found.into_iter().collect();
    fields.sort_by(|(a, _), (b, _)| natural_order(a, b));
    fields
}

fn collect_types(value: &Value, prefix: &str, found: &mut HashMap<String, BTreeSet<&'static str>>, depth: usize) {
    const MOST_FIELDS: usize = 512;
    if depth > 4 || wrapped_type(value).is_some() {
        return;
    }
    match value {
        Value::Array(items) => items.iter().take(10).for_each(|item| collect_types(item, prefix, found, depth + 1)),
        Value::Object(fields) => {
            for (name, child) in fields {
                let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
                if found.len() >= MOST_FIELDS && !found.contains_key(&path) {
                    continue;
                }
                found.entry(path.clone()).or_default().insert(value_type(child));
                collect_types(child, &path, found, depth + 1);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_have_the_types_of_all_documents() {
        let documents = [
            json!({"_id": {"$oid": "65f0c0ffee00000000000001"}, "a": 1, "b": [{"c": "x"}, {"d": null}]}),
            json!({"_id": {"$oid": "65f0c0ffee00000000000002"}, "a": {"$numberDecimal": "1"}, "b": {"c": true}}),
        ];
        let fields: Vec<_> = field_types(&documents)
            .into_iter()
            .map(|(name, types)| format!("{name}: {}", types.into_iter().collect::<Vec<_>>().join(" | ")))
            .collect();
        assert_eq!(
            fields,
            ["_id: objectId", "a: decimal128 | number", "b: array | object", "b.c: boolean | string", "b.d: null"]
        );
    }
}
