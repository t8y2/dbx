//! What the object browser and the database browser list, and the statements their
//! batches run.

use dbx_core::db::{DatabaseInfo, ObjectInfo, ObjectStatistics, QueryResult};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::execute_sql_statement;
use dbx_core::schema;
use dbx_core::transfer::sort_tables_by_fk_dependency;
use serde::{Deserialize, Serialize};

use crate::session::{Session, Target};
use crate::tree::{AlterRequest, TreeObject, natural_order, query_schema, shows_database};

/// An object of a schema with what the browser's columns show besides its name.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserObject {
    #[serde(flatten)]
    object: TreeObject,
    parent_schema: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

/// The objects have a place of their own in the sidebar and no row in the browser.
fn is_listed(object: &ObjectInfo) -> bool {
    !object.name.trim().is_empty()
        && !matches!(object.object_type.trim().to_uppercase().as_str(), "SYNONYM" | "JOB" | "INDEX")
}

impl From<ObjectInfo> for BrowserObject {
    fn from(object: ObjectInfo) -> Self {
        let table_type = object.object_type.replace('_', " ");
        let (parent_schema, created_at, updated_at) =
            (object.parent_schema.clone(), object.created_at.clone(), object.updated_at.clone());
        let mut object = TreeObject::from(object);
        object.table_type = Some(table_type);
        Self { object, parent_schema, created_at, updated_at }
    }
}

impl From<TreeObject> for BrowserObject {
    fn from(object: TreeObject) -> Self {
        Self { object, parent_schema: None, created_at: None, updated_at: None }
    }
}

#[derive(Deserialize)]
pub(crate) struct Batch {
    objects: Vec<AlterRequest>,
}

#[derive(Serialize)]
pub(crate) struct BatchStatement {
    index: usize,
    sql: String,
}

impl Session {
    /// The rows of a query of this client's own.
    pub(crate) fn rows(&self, target: Target, sql: String) -> Result<QueryResult, String> {
        self.run(move |state| async move {
            let Target { connection_id, database, schema } = target;
            execute_sql_statement(&state, &connection_id, &database, &sql, schema.as_deref(), None).await
        })
    }

    /// All objects of a schema in the order of their names.
    pub(crate) fn browser_objects(&self, target: Target) -> Result<Vec<BrowserObject>, String> {
        if self.connection(&target.connection_id)?.db_type == DatabaseType::MongoDb {
            return Ok(self.mongo_collections(target)?.objects.into_iter().map(Into::into).collect());
        }
        let schema = self.browser_schema(&target)?;
        let objects = self.run(move |state| async move {
            schema::list_objects_core(
                &state,
                &target.connection_id,
                &target.database,
                &schema,
                None,
                None,
                None,
                None,
                None,
            )
            .await
        })?;
        let mut objects: Vec<BrowserObject> = objects.into_iter().filter(is_listed).map(Into::into).collect();
        objects.sort_by(|a, b| natural_order(&a.object.name, &b.object.name));
        Ok(objects)
    }

    pub(crate) fn browser_statistics(&self, target: Target) -> Result<Vec<ObjectStatistics>, String> {
        let schema = self.browser_schema(&target)?;
        self.run(move |state| async move {
            schema::list_object_statistics_core(&state, &target.connection_id, &target.database, &schema).await
        })
    }

    /// The databases the sidebar shows, with their sizes and comments when `details` asks
    /// for them, which can take the server a while.
    pub(crate) fn browser_databases(&self, request: DatabasesRequest) -> Result<Vec<DatabaseInfo>, String> {
        let config = self.connection(&request.target.connection_id)?;
        let mut databases = self.run(move |state| async move {
            let id = &request.target.connection_id;
            if request.details {
                schema::list_database_metadata_core(&state, id).await
            } else {
                schema::list_databases_core(&state, id).await
            }
        })?;
        databases.retain(|database| !database.name.trim().is_empty() && shows_database(&config, &database.name));
        databases.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(databases)
    }

    /// The statements for a batch, with the places of the objects they are for. Tables
    /// are dropped before the ones they refer to.
    pub(crate) fn alter_batch(&self, batch: Batch) -> Result<Vec<BatchStatement>, String> {
        let mut order: Vec<usize> = (0..batch.objects.len()).collect();
        let tables = |request: &AlterRequest| request.drops_table().then(|| request.object.name.clone());
        let names: Vec<String> = batch.objects.iter().filter_map(tables).collect();
        if names.len() > 1 {
            let target = batch.objects[0].object.target.clone();
            let schema = self.browser_schema(&target)?;
            let sorted = self.run(move |state| async move {
                sort_tables_by_fk_dependency(&state, &target.connection_id, &target.database, &schema, &names, false)
                    .await
            })?;
            let place = |index: &usize| {
                tables(&batch.objects[*index]).and_then(|name| sorted.iter().position(|other| *other == name))
            };
            // Only the tables change places among themselves.
            let mut dropped: Vec<usize> = order.iter().copied().filter(|index| place(index).is_some()).collect();
            dropped.sort_by_key(|index| place(index));
            let mut dropped = dropped.into_iter();
            for index in &mut order {
                if place(index).is_some() {
                    *index = dropped.next().expect("as many as were taken out");
                }
            }
        }
        let mut objects: Vec<_> = batch.objects.into_iter().map(Some).collect();
        order
            .into_iter()
            .map(|index| {
                let request = objects[index].take().expect("every object has one place");
                Ok(BatchStatement { index, sql: self.tree_alter(request)? })
            })
            .collect()
    }

    fn browser_schema(&self, target: &Target) -> Result<String, String> {
        let config = self.connection(&target.connection_id)?;
        Ok(query_schema(&crate::tree::database_type(&config), target))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatabasesRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(default)]
    details: bool,
}
