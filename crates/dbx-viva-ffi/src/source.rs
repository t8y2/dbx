//! The source of views and routines, and the statements that put an edited one in its
//! place. It follows `loadSourcePanel` and `saveSource` in ObjectBrowser.vue.

use dbx_core::db::ObjectSourceKind;
use dbx_core::models::connection::DatabaseType;
use dbx_core::object_source_sql::{
    EditableObjectSourceSqlInput, NewObjectSourceStatements, build_editable_object_source,
    build_executable_object_source_statements, build_new_object_source_statements,
};
use dbx_core::schema;
use serde::{Deserialize, Serialize};

use crate::session::Session;
use crate::tree::{ObjectRequest, query_schema};

#[derive(Serialize)]
pub(crate) struct Source {
    source: String,
    editable: bool,
}

#[derive(Deserialize)]
pub(crate) struct EditedSource {
    #[serde(flatten)]
    object: ObjectRequest,
    source: String,
}

fn source_kind(kind: &str) -> Result<ObjectSourceKind, String> {
    serde_json::from_value(kind.into()).map_err(|_| format!("There is no source of a {kind}"))
}

impl Session {
    pub(crate) fn read_source(&self, request: ObjectRequest) -> Result<Source, String> {
        let kind = source_kind(&request.kind)?;
        let config = self.connection(&request.target.connection_id)?;
        let schema = query_schema(&crate::tree::database_type(&config), &request.target);
        let ObjectRequest { target, name, signature, table, .. } = request;
        self.run(move |state| async move {
            let (id, database) = (&target.connection_id, &target.database);
            let read = schema::get_object_source_core(
                &state,
                id,
                database,
                &schema,
                &name,
                kind.clone(),
                signature.as_deref(),
                table.as_deref(),
            )
            .await?;
            // A trigger is only replaced where the core puts the old one back on a failure. An
            // event has a form of its own.
            let changes = !matches!(
                kind,
                ObjectSourceKind::Event
                    | ObjectSourceKind::Type
                    | ObjectSourceKind::TypeBody
                    | ObjectSourceKind::Sequence
            ) && (kind != ObjectSourceKind::Trigger || config.db_type == DatabaseType::Mysql);
            if read.editable == Some(false) || !changes {
                return Ok(Source { source: read.source, editable: false });
            }
            let input = EditableObjectSourceSqlInput {
                database_type: config.db_type,
                object_type: kind,
                schema: Some(schema),
                name,
                source: read.source,
                identifier_quote: None,
            };
            Ok(Source { source: build_editable_object_source(input), editable: true })
        })
    }

    /// The statements that replace an object with its edited source, to be confirmed.
    pub(crate) fn source_statements(&self, edited: EditedSource) -> Result<Vec<String>, String> {
        let ObjectRequest { target, name, kind, .. } = edited.object;
        let config = self.connection(&target.connection_id)?;
        let statements = build_executable_object_source_statements(EditableObjectSourceSqlInput {
            database_type: config.db_type,
            object_type: source_kind(&kind)?,
            schema: Some(query_schema(&crate::tree::database_type(&config), &target)),
            name,
            source: edited.source,
            identifier_quote: None,
        })?;
        Ok(statements.into_iter().filter(|sql| !sql.trim().is_empty()).collect())
    }

    /// The statements that make an object from a template, and what it is called. They drop
    /// nothing, so a name that is taken fails.
    pub(crate) fn new_source_statements(&self, edited: EditedSource) -> Result<NewObjectSourceStatements, String> {
        let ObjectRequest { target, name, kind, .. } = edited.object;
        let config = self.connection(&target.connection_id)?;
        build_new_object_source_statements(EditableObjectSourceSqlInput {
            database_type: config.db_type,
            object_type: source_kind(&kind)?,
            schema: Some(query_schema(&crate::tree::database_type(&config), &target)),
            name,
            source: edited.source,
            identifier_quote: None,
        })
    }
}
