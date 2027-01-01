//! What the sidebar's tree shows: the levels of a connection, and the statements the
//! tree's menus run on them.
//!
//! What a server lists comes from `dbx-core`. Which levels, groups and names of it the
//! sidebar shows follows the web client: `databaseObjectCapabilities.ts`,
//! `tableMetadataCapabilities.ts`, `visibleDatabases.ts` and `databaseTree.ts`. Change
//! both sides together.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::OnceLock;

use dbx_core::db::{
    ColumnInfo, ConstraintInfo, CustomTypeDetails, EventTriggerInfo, ExtensionInfo, ForeignKeyInfo, IndexInfo,
    ObjectInfo, ObjectSourceKind, PartitionInfo, SchemaInfo, SubpartitionInfo, TableInfo, TriggerInfo,
};
use dbx_core::db_admin_sql::{
    DatabaseObjectType, DropObjectSqlOptions, DropTableChildObjectSqlOptions, RenameObjectSqlOptions,
    TableAdminSqlOptions, TableChildObjectType, build_drop_object_sql, build_drop_table_child_object_sql,
    build_drop_table_sql, build_empty_table_sql, build_rename_object_sql, build_truncate_table_sql,
};
use dbx_core::document_ops;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::mongo_ops;
use dbx_core::object_source_sql::{RoutineRenameObjectSourceInput, build_routine_rename_object_source_statements};
use dbx_core::schema;
use dbx_core::schema::TableNameFilter;
use dbx_core::sql_dialect::{TableDataSelectSqlOptions, build_table_data_select_sql_with_database};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::connections::editor_settings;
use crate::elastic::speaks_elastic;
use crate::session::{Session, Target};
use crate::stores::{Store, store_place};
use crate::tables::{Upkeep, upkeep};
use crate::vectors::{keeps_vectors, vector_place};

/// What the tree of a connection is made of.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TreeProfile {
    /// Schemas come below the connection itself, as for Oracle, which has no databases.
    root_schemas: bool,
    /// Databases hold schemas, and those the objects.
    schemas: bool,
    /// The object kinds with a group of their own, in the order of the groups.
    groups: Vec<&'static str>,
    /// Databases also list extensions and event triggers.
    extensions: bool,
    /// The kinds of the groups below a table, in their order.
    table_groups: Vec<&'static str>,
    /// Dropping or truncating a table can take what depends on it along.
    cascades: bool,
    /// What can be done to its tables that changes no rows.
    upkeep: Vec<Upkeep>,
    /// A diagram can show its tables and their relations.
    diagrams: bool,
    /// The database of what comes right below the connection, where there are none.
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TreeDatabase {
    name: String,
    /// The database the connection opens.
    default: bool,
    /// The tree shows it before the others.
    pinned: bool,
}

/// An object of a group, whichever of the core's two lists it came from.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TreeObject {
    pub(crate) name: String,
    kind: String,
    schema: Option<String>,
    comment: Option<String>,
    signature: Option<String>,
    pub(crate) table_type: Option<String>,
    type_kind: Option<String>,
    has_members: bool,
    parent_name: Option<String>,
    invalid: bool,
    /// The other names of an index of Elasticsearch.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    aliases: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObjectPage {
    pub(crate) objects: Vec<TreeObject>,
    /// Where the next page starts, when there is one.
    next_offset: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObjectsRequest {
    #[serde(flatten)]
    target: Target,
    kinds: Vec<String>,
    #[serde(default)]
    offset: usize,
    /// Patterns for the names, as the user set them for the group.
    filter: Option<TableNameFilter>,
}

/// A table, or another object the request names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ObjectRequest {
    #[serde(flatten)]
    pub(crate) target: Target,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) table_type: Option<String>,
    #[serde(default)]
    pub(crate) signature: Option<String>,
    /// The table a trigger is of.
    #[serde(default)]
    pub(crate) table: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AlterRequest {
    #[serde(flatten)]
    pub(crate) object: ObjectRequest,
    action: AlterAction,
    #[serde(default)]
    cascade: bool,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AlterAction {
    Drop,
    Truncate,
    Empty,
}

impl AlterRequest {
    pub(crate) fn drops_table(&self) -> bool {
        self.action == AlterAction::Drop && self.object.kind == "TABLE"
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenameRequest {
    #[serde(flatten)]
    object: ObjectRequest,
    new_name: String,
}

/// How many objects a group shows at first, the web client's default.
const PAGE_SIZE: usize = 1000;

impl Session {
    pub(crate) fn tree_profile(&self, target: Target) -> Result<TreeProfile, String> {
        let config = self.connection(&target.connection_id)?;
        let mut profile = profile(&database_type(&config));
        profile.table_groups.extend(partition_groups(&config));
        profile.place = vector_place(&config).or_else(|| store_place(&config));
        profile.upkeep = upkeep(&config);
        Ok(profile)
    }

    pub(crate) fn tree_databases(&self, target: Target) -> Result<Vec<TreeDatabase>, String> {
        let config = self.connection(&target.connection_id)?;
        let id = target.connection_id;
        let config_type = config.db_type;
        let mongo = config_type == DatabaseType::MongoDb;
        let vectors = keeps_vectors(config_type);
        let (databases, settings) = self.run(move |state| async move {
            let databases = if mongo {
                mongo_ops::mongo_list_databases_core(&state, &id).await?
            } else if vectors {
                document_ops::list_databases_core(&state, &id).await?
            } else {
                // The core lists the databases of these only once they are connected.
                if matches!(
                    config_type,
                    DatabaseType::ClickHouse
                        | DatabaseType::InfluxDb
                        | DatabaseType::InfluxDb3
                        | DatabaseType::VictoriaMetrics
                        | DatabaseType::Salesforce
                ) {
                    state.get_or_create_pool(&id, None).await?;
                }
                schema::list_databases_core(&state, &id).await?.into_iter().map(|database| database.name).collect()
            };
            Ok((databases, editor_settings(&state).await?))
        })?;
        let pins = settings.get("sidebarPinDefaultDatabase").and_then(Value::as_bool) != Some(false);
        let default = config.database.clone().unwrap_or_default();
        let mut names: Vec<String> =
            databases.into_iter().filter(|name| !name.trim().is_empty() && shows_database(&config, name)).collect();
        names.sort_by(|a, b| natural_order(a, b));
        Ok(names
            .into_iter()
            .map(|name| {
                let default = !default.is_empty() && name == default;
                TreeDatabase { default, pinned: default && pins, name }
            })
            .collect())
    }

    pub(crate) fn tree_schemas(&self, target: Target) -> Result<Vec<SchemaInfo>, String> {
        let config = self.connection(&target.connection_id)?;
        let database = target.database.clone();
        let mut schemas = if profile(&database_type(&config)).root_schemas {
            let names = self.run(move |state| async move {
                schema::list_schemas_core_with_visible_filter(&state, &target.connection_id, &target.database, false)
                    .await
            })?;
            names.into_iter().map(|name| SchemaInfo { name, comment: None }).collect()
        } else {
            self.run(move |state| async move {
                schema::list_schema_infos_core(&state, &target.connection_id, &target.database).await
            })?
        };
        schemas.retain(|item| !item.name.trim().is_empty() && shows_schema(&config, &database, &item.name));
        schemas.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(schemas)
    }

    pub(crate) fn tree_objects(&self, request: ObjectsRequest) -> Result<ObjectPage, String> {
        let config = self.connection(&request.target.connection_id)?;
        if config.db_type == DatabaseType::MongoDb {
            return self.mongo_collections(request.target);
        }
        if speaks_elastic(config.db_type) {
            return self.elastic_indices(request.target);
        }
        let store = Store::of(config.db_type);
        if store.is_some() || config.db_type == DatabaseType::Meilisearch {
            return self.store_collections(request.target, store);
        }
        if keeps_vectors(config.db_type) {
            return self.vector_collections(request.target);
        }
        let database_type = database_type(&config);
        let roots = pages_table_roots(&database_type);
        let ObjectsRequest { target, kinds, offset, filter } = request;
        let query_schema = query_schema(&database_type, &target);
        let tables = kinds.iter().all(|kind| matches!(kind.as_str(), "TABLE" | "VIEW" | "MATERIALIZED_VIEW"));
        // One more than a page tells whether there is another.
        let (limit, from) = (Some(PAGE_SIZE + 1), Some(offset));
        let mut page = self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            if !tables {
                let objects = schema::list_objects_core_with_loading_options(
                    &state,
                    id,
                    database,
                    &query_schema,
                    None,
                    limit,
                    from,
                    Some(&kinds),
                    filter.as_ref(),
                    &Default::default(),
                    None,
                )
                .await?;
                return Ok(object_page(objects.into_iter().map(TreeObject::from).collect(), offset, false));
            }
            let tables = if roots {
                schema::list_table_roots_page_core(
                    &state,
                    id,
                    database,
                    &query_schema,
                    None,
                    limit,
                    from,
                    Some(&kinds),
                    filter.as_ref(),
                )
                .await?
            } else {
                let (kinds, filter) = (Some(&kinds[..]), filter.as_ref());
                schema::list_tables_core(&state, id, database, &query_schema, None, limit, from, kinds, filter).await?
            };
            Ok(object_page(tables.into_iter().map(TreeObject::from).collect(), offset, roots))
        })?;
        // MariaDB keeps its sequences among the tables, and they are no group of its tree.
        let known = |object: &TreeObject| !tables || object.kind != "SEQUENCE";
        page.objects.retain(|object| !object.name.trim().is_empty() && known(object));
        // The web client opens packages and types of Oracle to what is in them.
        if matches!(config.db_type, DatabaseType::Oracle | DatabaseType::OceanbaseOracle) {
            page.objects
                .iter_mut()
                .for_each(|object| object.has_members |= matches!(&*object.kind, "PACKAGE" | "TYPE"));
        }
        page.objects.sort_by(|a, b| natural_order(&a.name, &b.name));
        Ok(page)
    }

    pub(crate) fn tree_columns(&self, request: ObjectRequest) -> Result<Vec<ColumnInfo>, String> {
        if self.is_mongo(&request.target.connection_id)? {
            return self.mongo_fields(request.target, request.name);
        }
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::get_columns_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    pub(crate) fn tree_indexes(&self, request: ObjectRequest) -> Result<Vec<IndexInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::list_indexes_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    pub(crate) fn tree_foreign_keys(&self, request: ObjectRequest) -> Result<Vec<ForeignKeyInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::list_foreign_keys_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    /// The constraints of a table without its foreign keys, which have a group of
    /// their own.
    pub(crate) fn tree_constraints(&self, request: ObjectRequest) -> Result<Vec<ConstraintInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        let mut constraints = self.run(move |state| async move {
            schema::list_constraints_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })?;
        constraints.retain(|constraint| !constraint.constraint_type.to_uppercase().contains("FOREIGN"));
        Ok(constraints)
    }

    pub(crate) fn tree_partitions(&self, request: ObjectRequest) -> Result<Vec<PartitionInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::list_partitions_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    pub(crate) fn tree_subpartitions(&self, request: ObjectRequest) -> Result<Vec<SubpartitionInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::list_subpartitions_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    pub(crate) fn tree_triggers(&self, request: ObjectRequest) -> Result<Vec<TriggerInfo>, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            schema::list_triggers_core(&state, &target.connection_id, &target.database, &schema, &name).await
        })
    }

    pub(crate) fn tree_extensions(&self, target: Target) -> Result<Vec<ExtensionInfo>, String> {
        self.run(move |state| async move {
            schema::list_extensions_core(&state, &target.connection_id, &target.database, None).await
        })
    }

    pub(crate) fn tree_event_triggers(&self, target: Target) -> Result<Vec<EventTriggerInfo>, String> {
        self.run(move |state| async move {
            schema::list_event_triggers_core(&state, &target.connection_id, &target.database).await
        })
    }

    pub(crate) fn tree_type(&self, request: ObjectRequest) -> Result<CustomTypeDetails, String> {
        let ObjectRequest { target, name, .. } = request;
        self.run(move |state| async move {
            let schema = target.schema.as_deref().unwrap_or(&target.database);
            schema::get_custom_type_details_core(&state, &target.connection_id, &target.database, schema, &name).await
        })
    }

    /// The statement a new query on a table starts with.
    pub(crate) fn tree_select(&self, request: ObjectRequest) -> Result<String, String> {
        let config = self.connection(&request.target.connection_id)?;
        Ok(build_table_data_select_sql_with_database(select_options(&config, request), false))
    }

    /// The DDL of a table or a view with its comments, for reading.
    pub(crate) fn table_ddl(&self, request: ObjectRequest) -> Result<String, String> {
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, kind, .. } = request;
        let kind = match kind.as_str() {
            "VIEW" => Some(ObjectSourceKind::View),
            "MATERIALIZED_VIEW" => Some(ObjectSourceKind::MaterializedView),
            _ => None,
        };
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            schema::get_table_display_ddl_core(&state, id, database, &schema, &name, kind).await
        })
    }

    /// The source of an object as the database keeps it, or the DDL of a table.
    pub(crate) fn tree_ddl(&self, request: ObjectRequest) -> Result<String, String> {
        if matches!(request.kind.as_str(), "TABLE" | "MATERIALIZED_VIEW") {
            return self.table_ddl(request);
        }
        let schema = self.query_schema(&request.target)?;
        let ObjectRequest { target, name, kind, signature, .. } = request;
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            let source = match kind.as_str() {
                "VIEW" => ObjectSourceKind::View,
                "PROCEDURE" => ObjectSourceKind::Procedure,
                "FUNCTION" => ObjectSourceKind::Function,
                "SEQUENCE" => ObjectSourceKind::Sequence,
                _ => return Err(format!("{name} has no DDL")),
            };
            let signature = signature.as_deref();
            schema::get_object_source_core(&state, id, database, &schema, &name, source, signature, None)
                .await
                .map(|object| object.source)
        })
    }

    /// The statement that drops or empties an object, for the user to confirm.
    pub(crate) fn tree_alter(&self, request: AlterRequest) -> Result<String, String> {
        let config = self.connection(&request.object.target.connection_id)?;
        alter_statement(&config, request)
    }

    /// The statements that give a table, a view or a routine another name.
    pub(crate) fn tree_rename(&self, request: RenameRequest) -> Result<Vec<String>, String> {
        let config = self.connection(&request.object.target.connection_id)?;
        let object_type = match request.object.kind.as_str() {
            "TABLE" => DatabaseObjectType::Table,
            "VIEW" => DatabaseObjectType::View,
            "MATERIALIZED_VIEW" => DatabaseObjectType::MaterializedView,
            "PROCEDURE" if config.db_type == DatabaseType::SqlServer => DatabaseObjectType::Procedure,
            "FUNCTION" if config.db_type == DatabaseType::SqlServer => DatabaseObjectType::Function,
            "PROCEDURE" | "FUNCTION" => return self.rename_routine(config, request),
            kind => return Err(format!("Renaming {kind} is not supported.")),
        };
        build_rename_object_sql(RenameObjectSqlOptions {
            database_type: Some(config.db_type),
            object_type,
            schema: statement_schema(&config, &request.object.target),
            old_name: request.object.name,
            new_name: request.new_name,
            identifier_quote: None,
        })
        .map(|sql| vec![sql])
    }

    /// Most databases have no statement for it, so the routine is made again from its source.
    fn rename_routine(&self, config: ConnectionConfig, request: RenameRequest) -> Result<Vec<String>, String> {
        let RenameRequest { object, new_name } = request;
        let object_type =
            if object.kind == "FUNCTION" { ObjectSourceKind::Function } else { ObjectSourceKind::Procedure };
        let schema = query_schema(&database_type(&config), &object.target);
        let (kind, name, place) = (object_type.clone(), object.name.clone(), schema.clone());
        let source = self.run(move |state| async move {
            let (id, database) = (&object.target.connection_id, &object.target.database);
            let signature = object.signature.as_deref();
            schema::get_object_source_core(&state, id, database, &place, &object.name, kind, signature, None).await
        })?;
        build_routine_rename_object_source_statements(RoutineRenameObjectSourceInput {
            database_type: config.db_type,
            object_type,
            schema: Some(schema),
            name,
            new_name,
            source: source.source,
            identifier_quote: None,
        })
    }

    /// Close what is open to a connection. It opens again when it is next used.
    pub(crate) fn disconnect(&self, target: Target) -> Result<(), String> {
        self.run(move |state| async move {
            state.remove_connection_pools(&target.connection_id).await;
            crate::mq::forget(&state, &target.connection_id).await;
            Ok(())
        })
    }

    pub(crate) fn connection(&self, id: &str) -> Result<ConnectionConfig, String> {
        let wanted = id.to_string();
        let config = self.run(move |state| async move { Ok(state.configs.read().await.get(&wanted).cloned()) })?;
        config.ok_or_else(|| format!("Unknown connection: {id}"))
    }

    pub(crate) fn query_schema(&self, target: &Target) -> Result<String, String> {
        let config = self.connection(&target.connection_id)?;
        Ok(query_schema_of(&config, target))
    }
}

/// Whether the databases of a connection hold schemas, or the connection itself does.
pub(crate) fn lists_schemas(config: &ConnectionConfig) -> bool {
    let profile = profile(&database_type(config));
    profile.schemas || profile.root_schemas
}

/// The schema to ask for an object of a connection with.
pub(crate) fn query_schema_of(config: &ConnectionConfig, target: &Target) -> String {
    query_schema(&database_type(config), target)
}

/// The schema that qualifies an object in a statement, or none where its name alone
/// is right.
pub(crate) fn statement_schema(config: &ConnectionConfig, target: &Target) -> Option<String> {
    let database_type = database_type(config);
    // GBase 8s lists owners as schemas and does not take them in statements.
    if config.db_type == DatabaseType::Gbase8s {
        return None;
    }
    if let Some(schema) = target.schema.as_ref().filter(|schema| !schema.is_empty()) {
        return Some(schema.clone());
    }
    let is_schema = database_type == "sqlite"
        || has_trait(&database_type, "schemaAware")
            && !has_trait(&database_type, "treeSchema")
            && !has_trait(&database_type, "databaseObjectTree");
    is_schema.then(|| target.database.clone())
}

fn select_options(config: &ConnectionConfig, request: ObjectRequest) -> TableDataSelectSqlOptions {
    TableDataSelectSqlOptions {
        database_type: Some(config.db_type),
        driver_profile: config.driver_profile.clone(),
        schema: statement_schema(config, &request.target),
        database: Some(request.target.database),
        table_name: request.name,
        table_type: request.table_type,
        ..Default::default()
    }
}

fn alter_statement(config: &ConnectionConfig, request: AlterRequest) -> Result<String, String> {
    let AlterRequest { object, action, cascade } = request;
    let database_type = Some(config.db_type);
    let table = |object: ObjectRequest| TableAdminSqlOptions {
        database_type,
        schema: statement_schema(config, &object.target),
        table_name: object.name,
        cascade: cascade.then_some(true),
        identifier_quote: None,
        foreign_table: object.table_type.is_some_and(|kind| kind.eq_ignore_ascii_case("FOREIGN TABLE")),
    };
    if let (AlterAction::Drop, "TRIGGER", Some(table_name)) = (action, object.kind.as_str(), &object.table) {
        return build_drop_table_child_object_sql(DropTableChildObjectSqlOptions {
            database_type,
            object_type: TableChildObjectType::Trigger,
            schema: statement_schema(config, &object.target),
            table_name: table_name.clone(),
            name: object.name,
            identifier_quote: None,
        });
    }
    let object_type = match (action, object.kind.as_str()) {
        (AlterAction::Truncate, "TABLE") => return Ok(build_truncate_table_sql(table(object))),
        (AlterAction::Empty, "TABLE") => return Ok(build_empty_table_sql(table(object))),
        (AlterAction::Drop, "TABLE") => return Ok(build_drop_table_sql(table(object))),
        (AlterAction::Drop, "VIEW") => DatabaseObjectType::View,
        (AlterAction::Drop, "MATERIALIZED_VIEW") => DatabaseObjectType::MaterializedView,
        (AlterAction::Drop, "PROCEDURE") => DatabaseObjectType::Procedure,
        (AlterAction::Drop, "FUNCTION") => DatabaseObjectType::Function,
        (AlterAction::Drop, "SEQUENCE") => DatabaseObjectType::Sequence,
        (AlterAction::Drop, "TRIGGER") => DatabaseObjectType::Trigger,
        (AlterAction::Drop, "EVENT") => DatabaseObjectType::Event,
        _ => return Err(format!("{} cannot be changed here", object.name)),
    };
    Ok(build_drop_object_sql(DropObjectSqlOptions {
        database_type,
        object_type,
        schema: statement_schema(config, &object.target),
        name: object.name,
        signature: object.signature,
        identifier_quote: None,
    }))
}

/// Take a page off a list that may have one entry more. A list paged by roots brings
/// the partitions of each table with it, which do not count.
fn object_page(mut objects: Vec<TreeObject>, offset: usize, roots: bool) -> ObjectPage {
    let counts = |object: &TreeObject| !roots || object.parent_name.is_none();
    let Some((extra, _)) = objects.iter().enumerate().filter(|(_, object)| counts(object)).nth(PAGE_SIZE) else {
        return ObjectPage { objects, next_offset: None };
    };
    objects.truncate(extra);
    ObjectPage { objects, next_offset: Some(offset + PAGE_SIZE) }
}

impl ObjectPage {
    /// A list that is not read in pages.
    pub(crate) fn all(objects: Vec<TreeObject>) -> Self {
        Self { objects, next_offset: None }
    }
}

impl TreeObject {
    /// An index of Elasticsearch, which is a collection of documents too.
    pub(crate) fn index(name: String, aliases: Vec<String>) -> Self {
        Self { table_type: Some("SEARCH_INDEX".into()), aliases, ..Self::collection(name, "") }
    }

    /// A table of DynamoDB.
    pub(crate) fn items(name: String) -> Self {
        Self { table_type: Some("ITEMS".into()), ..Self::collection(name, "") }
    }

    /// A collection of vectors. `id` is what requests call it.
    pub(crate) fn vectors(name: String, id: String) -> Self {
        Self { table_type: Some("VECTORS".into()), signature: Some(id), ..Self::collection(name, "") }
    }

    /// A collection of MongoDB, a view on some, or a time series.
    pub(crate) fn collection(name: String, kind: &str) -> Self {
        let table_type = match kind {
            "view" => "VIEW",
            "timeseries" => "TIMESERIES",
            _ => "TABLE",
        };
        Self {
            name,
            kind: "COLLECTION".into(),
            schema: None,
            comment: None,
            signature: None,
            table_type: Some(table_type.into()),
            type_kind: None,
            has_members: false,
            parent_name: None,
            invalid: false,
            aliases: Vec::new(),
        }
    }
}

impl From<TableInfo> for TreeObject {
    fn from(table: TableInfo) -> Self {
        Self {
            kind: object_kind(&table.table_type),
            name: table.name,
            schema: None,
            comment: table.comment.filter(|comment| !comment.is_empty()),
            signature: None,
            table_type: Some(table.table_type),
            type_kind: None,
            has_members: false,
            parent_name: table.parent_name,
            invalid: table.valid == Some(false),
            aliases: Vec::new(),
        }
    }
}

impl From<ObjectInfo> for TreeObject {
    fn from(object: ObjectInfo) -> Self {
        Self {
            kind: object_kind(&object.object_type),
            name: object.name,
            schema: object.schema,
            comment: object.comment.filter(|comment| !comment.is_empty()),
            signature: object.signature.filter(|signature| !signature.trim().is_empty()),
            table_type: None,
            type_kind: object.custom_type_kind,
            has_members: object.has_members == Some(true),
            parent_name: object.parent_name,
            invalid: object.valid == Some(false),
            aliases: Vec::new(),
        }
    }
}

/// The kind of an object by the name a driver gives its type: "BASE TABLE" is a TABLE.
fn object_kind(name: &str) -> String {
    let name = name.to_uppercase().replace([' ', '-'], "_");
    // The first that fits: a MATERIALIZED_VIEW is also a VIEW by its name.
    const KINDS: &[(&str, &str)] = &[
        ("PACKAGE_BODY", "PACKAGE_BODY"),
        ("TYPE_BODY", "TYPE_BODY"),
        ("PACKAGE", "PACKAGE"),
        ("TRIGGER", "TRIGGER"),
        ("EVENT", "EVENT"),
        ("TYPE", "TYPE"),
        ("MATERIALIZED_VIEW", "MATERIALIZED_VIEW"),
        ("VIEW", "VIEW"),
        ("SEQ", "SEQUENCE"),
        ("SYNONYM", "SYNONYM"),
        ("PROC", "PROCEDURE"),
        ("FUNC", "FUNCTION"),
        ("INDEX", "INDEX"),
    ];
    KINDS.iter().find(|(part, _)| name.contains(part)).map_or("TABLE", |(_, kind)| kind).into()
}

/// The name of the type whose rules a connection follows.
pub(crate) fn database_type(config: &ConnectionConfig) -> String {
    let name = |value| serde_json::to_value(value).ok().and_then(|value| value.as_str().map(str::to_string));
    let own = name(config.db_type).unwrap_or_default();
    let profile = config.driver_profile.as_deref().unwrap_or_default().to_lowercase();
    match (own.as_str(), profile.as_str()) {
        ("gbase", _) => "mysql".into(),
        ("gbase8s", _) => "informix".into(),
        ("mysql", "starrocks") => "starrocks".into(),
        ("mysql", "doris" | "selectdb") => "doris".into(),
        _ => own,
    }
}

const TABLES: &[&str] = &["TABLE", "VIEW"];
const TABLES_AND_MATERIALIZED: &[&str] = &["TABLE", "VIEW", "MATERIALIZED_VIEW"];
const ROUTINES: &[&str] = &["TABLE", "VIEW", "PROCEDURE", "FUNCTION"];
const POSTGRES: &[&str] = &["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE", "TYPE"];
const ORACLE: &[&str] = &[
    "TABLE",
    "VIEW",
    "MATERIALIZED_VIEW",
    "PROCEDURE",
    "FUNCTION",
    "TRIGGER",
    "SEQUENCE",
    "INDEX",
    "SYNONYM",
    "PACKAGE",
    "PACKAGE_BODY",
    "TYPE",
];

fn profile(database_type: &str) -> TreeProfile {
    let groups = match database_type {
        "postgres" | "gaussdb" | "opengauss" | "vastbase" => POSTGRES,
        "kwdb" => &["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE"],
        "kingbase" => &["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "TYPE"],
        "highgo" | "uxdb" | "redshift" => &["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION"],
        "oracle" | "oceanbase-oracle" => ORACLE,
        "dameng" => &[
            "TABLE",
            "VIEW",
            "MATERIALIZED_VIEW",
            "PROCEDURE",
            "FUNCTION",
            "TRIGGER",
            "SEQUENCE",
            "INDEX",
            "PACKAGE",
            "PACKAGE_BODY",
            "TYPE",
        ],
        "mysql" => &["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"],
        "sundb" => &["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE"],
        "starrocks" | "questdb" => TABLES_AND_MATERIALIZED,
        "manticoresearch" => &["TABLE", "FUNCTION"],
        "databend" => &["TABLE", "VIEW", "PROCEDURE"],
        "influxdb" | "influxdb3" | "victoriametrics" | "hbase" | "salesforce" => &["TABLE"],
        "sqlite" | "rqlite" | "turso" | "cloudflare-d1" | "duckdb" | "clickhouse" | "doris" | "kyuubi" | "impala"
        | "spark" | "trino" | "prestosql" | "cassandra" | "bigquery" | "spanner" | "kylin" | "ignite" | "ignite3"
        | "tdengine" | "cnosdb" | "iotdb" | "neo4j" | "nebula" => TABLES,
        _ => ROUTINES,
    };
    let listed = !matches!(database_type, "influxdb" | "influxdb3" | "victoriametrics" | "hbase" | "salesforce");
    let related = listed && !matches!(database_type, "clickhouse" | "manticoresearch" | "questdb" | "mongodb");
    let constrained = matches!(
        database_type,
        "oracle" | "oceanbase-oracle" | "kingbase" | "vastbase" | "opengauss" | "postgres" | "sqlserver"
    );
    let mut table_groups = vec!["COLUMN"];
    for (kind, shown) in
        [("INDEX", listed), ("FOREIGN_KEY", related), ("CONSTRAINT", constrained), ("TRIGGER", related)]
    {
        if shown {
            table_groups.push(kind);
        }
    }
    let root_schemas = matches!(database_type, "oracle" | "dameng" | "oceanbase-oracle");
    TreeProfile {
        place: None,
        upkeep: Vec::new(),
        root_schemas,
        schemas: !root_schemas && has_trait(database_type, "treeSchema"),
        groups: groups.to_vec(),
        extensions: matches!(
            database_type,
            "postgres" | "gaussdb" | "kwdb" | "opengauss" | "highgo" | "uxdb" | "vastbase" | "kingbase"
        ),
        table_groups,
        diagrams: has_trait(database_type, "diagramSql"),
        cascades: matches!(
            database_type,
            "postgres" | "gaussdb" | "kwdb" | "kingbase" | "highgo" | "uxdb" | "vastbase" | "opengauss"
        ),
    }
}

/// Whether the shared driver manifest gives a type a behaviour.
pub(crate) fn has_trait(database_type: &str, name: &str) -> bool {
    #[derive(Deserialize)]
    struct Manifest {
        drivers: Vec<Driver>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Driver {
        db_type: String,
        #[serde(default)]
        traits: HashMap<String, bool>,
    }
    static MANIFEST: OnceLock<HashMap<String, HashMap<String, bool>>> = OnceLock::new();
    let traits = MANIFEST.get_or_init(|| {
        let manifest: Manifest =
            serde_json::from_str(include_str!("../../dbx-core/assets/database-drivers.manifest.json"))
                .expect("the driver manifest is valid");
        manifest.drivers.into_iter().map(|driver| (driver.db_type, driver.traits)).collect()
    });
    traits.get(database_type).and_then(|traits| traits.get(name)).copied().unwrap_or_default()
}

/// The groups of partitions below a table, where these are no tables of their own. For MySQL
/// it is `supports_mysql_table_partitions` of `dbx_core::schema`.
fn partition_groups(config: &ConnectionConfig) -> &'static [&'static str] {
    match database_type(config).as_str() {
        "dameng" | "oceanbase-oracle" => return &["PARTITION", "SUBPARTITION"],
        "mysql" => {}
        _ => return &[],
    }
    let profile = config.driver_profile.as_deref().unwrap_or_default().trim().to_lowercase();
    // A proxy tells nothing of the partitions of the servers behind it.
    let proxy = config.database_info.as_ref().is_some_and(|info| {
        let said = |text: &Option<String>| text.as_deref().unwrap_or_default().to_lowercase();
        let version = said(&info.product_version);
        version.contains("mycat")
            || version.contains("shardingsphere-proxy")
            || said(&info.server_comment).contains("mycat")
    });
    if proxy || !matches!(profile.as_str(), "" | "mysql" | "tdsql" | "mariadb") { &[] } else { &["PARTITION"] }
}

/// Servers whose partitions come with the page of their table.
fn pages_table_roots(database_type: &str) -> bool {
    matches!(database_type, "postgres" | "redshift" | "gaussdb" | "kwdb" | "opengauss")
}

/// The schema a list is asked for. Where databases have no schemas, the database is
/// one, as the core's drivers expect.
pub(crate) fn query_schema(database_type: &str, target: &Target) -> String {
    match target.schema.as_deref() {
        Some(schema) if !schema.is_empty() => schema.into(),
        _ if has_trait(database_type, "databaseObjectTree") => String::new(),
        _ if has_trait(database_type, "schemaAware") && has_trait(database_type, "treeSchema") => String::new(),
        _ => target.database.clone(),
    }
}

pub(crate) fn shows_database(config: &ConnectionConfig, name: &str) -> bool {
    if let Some(chosen) = chosen_database(config, name) {
        return chosen;
    }
    let database_type = database_type(config);
    let lifted = config.show_system_schemas && has_trait(&database_type, "showSystemDatabases");
    lifted || !is_system_database(&database_type, name)
}

/// Whether the connection's own choice of databases has this one, when it has a choice.
fn chosen_database(config: &ConnectionConfig, name: &str) -> Option<bool> {
    let patterns: Vec<_> = config
        .visible_database_patterns
        .iter()
        .flatten()
        .map(|pattern| pattern.trim())
        .filter(|pattern| !pattern.is_empty())
        .collect();
    if config.visible_databases.is_none() && patterns.is_empty() {
        return None;
    }
    let listed = config.visible_databases.iter().flatten().any(|visible| visible == name);
    Some(listed || patterns.iter().any(|pattern| like(pattern, name)))
}

/// Whether the schemas of a connection are what its tree starts with.
pub(crate) fn starts_with_schemas(config: &ConnectionConfig) -> bool {
    profile(&database_type(config)).root_schemas
}

pub(crate) fn shows_schema(config: &ConnectionConfig, database: &str, name: &str) -> bool {
    if let Some(visible) = config.visible_schemas.as_ref().and_then(|schemas| schemas.get(database)) {
        return visible.iter().any(|visible| visible == name);
    }
    let database_type = database_type(config);
    if profile(&database_type).root_schemas
        && let Some(chosen) = chosen_database(config, name)
    {
        return chosen;
    }
    let user = config.username.trim().to_lowercase();
    let own = name.to_lowercase();
    config.show_system_schemas
        || own == user
        || user.split('@').next() == Some(own.as_str())
        || !is_system_schema(&database_type, &own)
}

/// SQL LIKE: `%` is any text and `_` any character.
fn like(pattern: &str, name: &str) -> bool {
    let (mut pattern, mut name) = (pattern.chars(), name.chars());
    loop {
        match pattern.next() {
            None => return name.next().is_none(),
            Some('%') => {
                let rest = pattern.as_str();
                return std::iter::successors(Some(name.as_str()), |left| {
                    let mut left = left.chars();
                    left.next().map(|_| left.as_str())
                })
                .any(|left| like(rest, left));
            }
            Some('_') => {
                if name.next().is_none() {
                    return false;
                }
            }
            Some(expected) => {
                if name.next() != Some(expected) {
                    return false;
                }
            }
        }
    }
}

fn is_system_database(database_type: &str, name: &str) -> bool {
    let names: &[&str] = match database_type {
        "mysql" | "doris" | "starrocks" | "manticoresearch" | "goldendb" => {
            &["information_schema", "mysql", "performance_schema", "sys"]
        }
        "postgres" | "gaussdb" | "kwdb" | "opengauss" | "questdb" | "kingbase" | "highgo" | "uxdb" | "vastbase"
        | "redshift" => &["template0", "template1"],
        "clickhouse" => &["information_schema", "system"],
        "tdengine" => &["information_schema", "performance_schema"],
        "sqlserver" => &["master", "model", "msdb", "tempdb"],
        "mongodb" => &["admin", "config", "local"],
        "saphana" => &["_sys_afl", "_sys_bi", "_sys_bic", "_sys_repo", "_sys_statistics", "sys"],
        "cassandra" => &[
            "system",
            "system_auth",
            "system_distributed",
            "system_schema",
            "system_traces",
            "system_views",
            "system_virtual_schema",
        ],
        "neo4j" => &["system"],
        "snowflake" => &["snowflake", "snowflake_sample_data"],
        _ => &[],
    };
    names.contains(&name.to_lowercase().as_str())
}

const ORACLE_SCHEMAS: &[&str] = &[
    "anonymous",
    "appqossys",
    "audsys",
    "ctxsys",
    "dbsnmp",
    "dvf",
    "dvsys",
    "exfsys",
    "flows_files",
    "gsmadmin_internal",
    "mddata",
    "mdsys",
    "mgmt_view",
    "olapsys",
    "orddata",
    "ordplugins",
    "ordsys",
    "outln",
    "owbsys",
    "remote_scheduler_agent",
    "si_informtn_schema",
    "sys",
    "sysback",
    "sysdg",
    "syskm",
    "system",
    "wmsys",
    "xdb",
    "xs$null",
];
const OCEANBASE_SCHEMAS: &[&str] = &[
    "dbsfwuser",
    "dgpdb_int",
    "dip",
    "ggsys",
    "gsmcatuser",
    "gsmrootuser",
    "gsmuser",
    "lbacsys",
    "ojvmsys",
    "oracle_ocm",
    "pdbadmin",
    "sysbackup",
    "sysman",
    "sysrac",
];
const GAUSS_SCHEMAS: &[&str] = &[
    "blockchain",
    "coverage",
    "cstore",
    "db4ai",
    "information_schema",
    "pg_catalog",
    "pg_toast",
    "pkg_service",
    "snapshot",
    "sqladvisor",
    "xmltype",
];
const KINGBASE_SCHEMAS: &[&str] = &[
    "anon",
    "information_schema",
    "kdb_schedule",
    "perf",
    "pg_bitmapindex",
    "pg_catalog",
    "pg_toast",
    "src_restrict",
    "sys",
    "sys_catalog",
    "sys_hm",
    "sysaudit",
    "sysmac",
    "wmsys",
];

/// Whether a schema, in lower case, is one of the server's own.
fn is_system_schema(database_type: &str, name: &str) -> bool {
    let starts = |prefixes: &[&str]| prefixes.iter().any(|prefix| name.starts_with(prefix));
    match database_type {
        "postgres" | "kwdb" | "questdb" | "highgo" | "vastbase" => {
            matches!(name, "information_schema" | "pg_catalog" | "pg_toast") || starts(&["pg_temp_", "pg_toast_temp_"])
        }
        "gaussdb" | "opengauss" => GAUSS_SCHEMAS.contains(&name) || starts(&["pg_temp_", "pg_toast_temp_", "dbe_"]),
        "kingbase" => {
            KINGBASE_SCHEMAS.contains(&name)
                || starts(&["dbms_", "pg_temp_", "pg_toast_temp_", "sys_temp_", "sys_toast_temp_", "xlog_"])
        }
        "oracle" => ORACLE_SCHEMAS.contains(&name),
        "oceanbase-oracle" => {
            ORACLE_SCHEMAS.contains(&name)
                || OCEANBASE_SCHEMAS.contains(&name)
                || name.contains('$')
                || starts(&["apex_", "flows_"])
        }
        "dameng" => matches!(
            name,
            "_sys_statistics"
                | "ctisys"
                | "dba"
                | "sys"
                | "sys_dba"
                | "sys_phm"
                | "sysauditor"
                | "sysdba"
                | "sysdbo"
                | "syssso"
                | "system"
        ),
        _ => false,
    }
}

/// The order of names in the sidebar: numbers by their value, and otherwise as a
/// dictionary has them, with punctuation before digits before letters.
pub(crate) fn natural_order(a: &str, b: &str) -> Ordering {
    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    enum Part {
        Punctuation(char),
        // The digits without leading zeros, compared by length first.
        Number(usize, String),
        Letter(char),
    }
    fn parts(name: &str) -> Vec<Part> {
        let mut parts = Vec::new();
        let mut rest = name.chars().flat_map(char::to_lowercase).peekable();
        while let Some(next) = rest.next() {
            if next.is_ascii_digit() {
                let mut digits = String::from(next);
                while let Some(digit) = rest.next_if(char::is_ascii_digit) {
                    digits.push(digit);
                }
                let digits = digits.trim_start_matches('0').to_string();
                parts.push(Part::Number(digits.len(), digits));
            } else if next.is_alphanumeric() {
                parts.push(Part::Letter(next));
            } else {
                parts.push(Part::Punctuation(next));
            }
        }
        parts
    }
    parts(a).cmp(&parts(b)).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(json: serde_json::Value) -> ConnectionConfig {
        let mut base = serde_json::json!({
            "id": "c", "name": "c", "db_type": "postgres", "host": "h", "port": 1, "username": "app", "password": ""
        });
        base.as_object_mut().unwrap().extend(json.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    fn object(name: &str, parent: Option<&str>) -> TreeObject {
        let table = serde_json::json!({ "name": name, "table_type": "BASE TABLE", "parent_name": parent });
        serde_json::from_value::<TableInfo>(table).unwrap().into()
    }

    #[test]
    fn levels_follow_the_database_type() {
        let postgres = profile("postgres");
        assert!(postgres.schemas && postgres.extensions && !postgres.root_schemas);
        assert_eq!(postgres.table_groups, ["COLUMN", "INDEX", "FOREIGN_KEY", "CONSTRAINT", "TRIGGER"]);
        let sqlite = profile("sqlite");
        assert!(!sqlite.schemas && !sqlite.extensions);
        assert_eq!(sqlite.groups, ["TABLE", "VIEW"]);
        assert_eq!(sqlite.table_groups, ["COLUMN", "INDEX", "FOREIGN_KEY", "TRIGGER"]);
        assert!(profile("oracle").root_schemas && !profile("oceanbase-oracle").schemas);
    }

    #[test]
    fn system_names_stay_hidden_unless_chosen() {
        let plain = config(serde_json::json!({}));
        assert!(shows_database(&plain, "postgres") && !shows_database(&plain, "template1"));
        assert!(shows_schema(&plain, "dbx", "public") && !shows_schema(&plain, "dbx", "pg_catalog"));
        assert!(!shows_schema(&plain, "dbx", "pg_toast_temp_3"));

        let all = config(serde_json::json!({ "show_system_schemas": true }));
        assert!(shows_schema(&all, "dbx", "pg_catalog") && !shows_database(&all, "template1"));

        let chosen = config(serde_json::json!({
            "visible_databases": ["template1"], "visible_database_patterns": ["app_%"], "visible_schemas": { "dbx": ["pg_catalog"] }
        }));
        assert!(
            shows_database(&chosen, "template1") && shows_database(&chosen, "app_1") && !shows_database(&chosen, "dbx")
        );
        assert!(shows_schema(&chosen, "dbx", "pg_catalog") && !shows_schema(&chosen, "dbx", "public"));
        assert!(shows_schema(&chosen, "other", "public"));
    }

    #[test]
    fn kinds_come_from_what_drivers_call_them() {
        for (name, kind) in [
            ("BASE TABLE", "TABLE"),
            ("materialized view", "MATERIALIZED_VIEW"),
            ("SYSTEM VIEW", "VIEW"),
            ("STABLE", "TABLE"),
        ] {
            assert_eq!(object_kind(name), kind);
        }
    }

    #[test]
    fn patterns_match_whole_names() {
        for (pattern, name, matches) in
            [("%", "", true), ("a%c", "abbc", true), ("a%c", "abcd", false), ("a_", "a1", true), ("a_", "a", false)]
        {
            assert_eq!(like(pattern, name), matches, "{pattern} {name}");
        }
    }

    #[test]
    fn partitions_are_listed_for_servers_that_tell_them() {
        let groups = |json| partition_groups(&config(json));
        for profile in ["", "mysql", "TDSQL", " MariaDB "] {
            assert_eq!(groups(serde_json::json!({"db_type": "mysql", "driver_profile": profile})), ["PARTITION"]);
        }
        for json in [
            serde_json::json!({"db_type": "mysql", "driver_profile": "tidb"}),
            serde_json::json!({"db_type": "mysql", "database_info": {"productVersion": "5.6.29-mycat-1.6"}}),
            serde_json::json!({"db_type": "postgres"}),
        ] {
            assert!(groups(json).is_empty());
        }
        assert_eq!(groups(serde_json::json!({"db_type": "dameng"})), ["PARTITION", "SUBPARTITION"]);
    }

    #[test]
    fn names_sort_as_in_a_dictionary() {
        let mut names = ["t10", "T2", "t_1", "b", "t2", "A", "t02a"];
        names.sort_by(|a, b| natural_order(a, b));
        assert_eq!(names, ["A", "b", "t_1", "T2", "t2", "t02a", "t10"]);
    }

    #[test]
    fn partitions_do_not_count_against_a_page_of_tables() {
        let mut objects: Vec<_> = (0..PAGE_SIZE).map(|i| object(&format!("t{i}"), None)).collect();
        objects.push(object("p", Some("t1")));
        let page = object_page(objects, 0, true);
        assert_eq!((page.objects.len(), page.next_offset), (PAGE_SIZE + 1, None));

        let mut objects = page.objects;
        objects.push(object("u", None));
        objects.push(object("u_1", Some("u")));
        let page = object_page(objects, PAGE_SIZE, true);
        assert_eq!((page.objects.len(), page.next_offset), (PAGE_SIZE + 1, Some(2 * PAGE_SIZE)));
    }

    #[test]
    fn statements_come_from_the_core() {
        let alter = |action: &str, kind: &str, signature: Option<&str>| {
            let request = serde_json::json!({
                "connectionId": "c", "database": "dbx", "schema": "s", "name": "a b", "kind": kind, "action": action,
                "signature": signature
            });
            alter_statement(&config(serde_json::json!({})), serde_json::from_value(request).unwrap())
        };
        assert_eq!(alter("drop", "TABLE", None).unwrap(), r#"DROP TABLE "s"."a b";"#);
        assert_eq!(alter("drop", "FUNCTION", Some("x int")).unwrap(), r#"DROP FUNCTION "s"."a b"(x int);"#);
        assert!(alter("truncate", "TABLE", None).unwrap().starts_with("TRUNCATE TABLE"));
        assert!(alter("truncate", "VIEW", None).is_err());

        let open = |database_type: &str| {
            let config = config(serde_json::json!({ "db_type": database_type }));
            let request = serde_json::json!({ "connectionId": "c", "database": "main", "name": "t" });
            let options = select_options(&config, serde_json::from_value(request).unwrap());
            build_table_data_select_sql_with_database(options, false)
        };
        assert_eq!(open("sqlite"), r#"SELECT * FROM "main"."t" LIMIT 100;"#);
        assert_eq!(open("postgres"), r#"SELECT * FROM "t" LIMIT 100;"#);
    }
}
