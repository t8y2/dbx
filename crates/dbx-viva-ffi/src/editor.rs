//! What the SQL editor asks of the core.

use dbx_core::models::connection::DatabaseType;
use dbx_core::schema::{get_columns_core, list_foreign_keys_core, list_tables_core};
use dbx_core::sql_dialect::quote_table_identifier;
use serde::{Deserialize, Serialize};

use crate::elastic::speaks_elastic;
use crate::elastic_editor;
use crate::mongo_shell;
use crate::redis_editor;
use crate::session::{Session, Target};
use crate::statements::{StatementRange, statement_ranges};

#[derive(Deserialize)]
pub(crate) struct Script {
    #[serde(flatten)]
    target: Target,
    sql: String,
    /// It is SQL, also for a server with a language of its own.
    #[serde(default)]
    plain: bool,
}

#[derive(Deserialize)]
pub(crate) struct Table {
    #[serde(flatten)]
    target: Target,
    table: String,
}

/// How many relations of one schema are offered. A schema with more is searched by typing
/// its names out.
const MAX_RELATIONS: usize = 5000;

/// A table or view, with its name as SQL has to write it.
#[derive(Serialize)]
pub(crate) struct Relation {
    name: String,
    apply: String,
    schema: String,
    kind: String,
    comment: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Column {
    name: String,
    apply: String,
    data_type: String,
    primary_key: bool,
    nullable: bool,
    comment: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForeignKey {
    column: String,
    ref_schema: String,
    ref_table: String,
    ref_column: String,
}

/// What completion knows of a table.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TableColumns {
    columns: Vec<Column>,
    foreign_keys: Vec<ForeignKey>,
}

/// Write a name as it is where that means the same, as the web client completes it.
pub(crate) fn applied_name(database_type: DatabaseType, name: &str) -> String {
    const RESERVED: &[&str] = &[
        "all",
        "and",
        "any",
        "array",
        "as",
        "asc",
        "both",
        "case",
        "cast",
        "check",
        "collate",
        "column",
        "constraint",
        "create",
        "current_date",
        "current_time",
        "current_user",
        "default",
        "desc",
        "distinct",
        "do",
        "else",
        "end",
        "except",
        "false",
        "fetch",
        "for",
        "foreign",
        "from",
        "grant",
        "group",
        "having",
        "in",
        "index",
        "insert",
        "intersect",
        "into",
        "is",
        "join",
        "key",
        "leading",
        "left",
        "like",
        "limit",
        "natural",
        "not",
        "null",
        "offset",
        "on",
        "only",
        "or",
        "order",
        "outer",
        "primary",
        "references",
        "returning",
        "right",
        "select",
        "set",
        "some",
        "table",
        "then",
        "to",
        "trailing",
        "true",
        "union",
        "unique",
        "update",
        "user",
        "using",
        "values",
        "when",
        "where",
        "window",
        "with",
    ];
    // An unquoted name with capitals is another name where the server folds the case.
    let folds = !matches!(database_type, DatabaseType::Mysql | DatabaseType::SqlServer | DatabaseType::Sqlite);
    let plain = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !(folds && name.contains(|c: char| c.is_ascii_uppercase()));
    if plain && !RESERVED.contains(&name.to_ascii_lowercase().as_str()) {
        name.to_string()
    } else {
        quote_table_identifier(Some(database_type), name)
    }
}

impl Session {
    pub(crate) fn statements(&self, script: Script) -> Result<Vec<StatementRange>, String> {
        let database_type = self.database_type(&script.target.connection_id)?;
        if database_type == DatabaseType::MongoDb && !script.plain {
            return mongo_shell::ranges(&script.sql);
        }
        if speaks_elastic(database_type)
            && let Some(requests) = elastic_editor::ranges(&script.sql)?
        {
            return Ok(requests);
        }
        if database_type == DatabaseType::Redis {
            return Ok(redis_editor::ranges(&script.sql));
        }
        Ok(statement_ranges(&script.sql, database_type))
    }

    /// The tables and views of a schema.
    pub(crate) fn relations(&self, target: Target) -> Result<Vec<Relation>, String> {
        let database_type = self.database_type(&target.connection_id)?;
        let schema = target.schema.clone().unwrap_or_default();
        let tables = self.run(move |state| async move {
            let schema = target.schema.unwrap_or_default();
            list_tables_core(
                &state,
                &target.connection_id,
                &target.database,
                &schema,
                None,
                Some(MAX_RELATIONS),
                None,
                None,
                None,
            )
            .await
        })?;
        let relations = tables.into_iter().map(|table| Relation {
            apply: applied_name(database_type, &table.name),
            name: table.name,
            schema: schema.clone(),
            kind: match table.table_type.to_ascii_lowercase().as_str() {
                "base table" | "base_table" => "table".to_string(),
                kind => kind.replace(' ', "_"),
            },
            comment: table.comment.unwrap_or_default(),
        });
        Ok(relations.collect())
    }

    /// The statement that creates a table or view, for the card of a name under the pointer.
    pub(crate) fn table_columns(&self, request: Table) -> Result<TableColumns, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        let (columns, foreign_keys) = self.run(move |state| async move {
            let Target { connection_id, database, schema } = request.target;
            let schema = schema.unwrap_or_default();
            let columns = get_columns_core(&state, &connection_id, &database, &schema, &request.table).await?;
            // They only add to what is offered, so a server without them still completes.
            let foreign_keys = list_foreign_keys_core(&state, &connection_id, &database, &schema, &request.table)
                .await
                .unwrap_or_default();
            Ok((columns, foreign_keys))
        })?;
        let columns = columns.into_iter().map(|column| Column {
            apply: applied_name(database_type, &column.name),
            name: column.name,
            data_type: column.data_type,
            primary_key: column.is_primary_key,
            nullable: column.is_nullable,
            comment: column.comment.unwrap_or_default(),
        });
        let foreign_keys = foreign_keys.into_iter().map(|key| ForeignKey {
            column: key.column,
            ref_schema: key.ref_schema.unwrap_or_default(),
            ref_table: key.ref_table,
            ref_column: key.ref_column,
        });
        Ok(TableColumns { columns: columns.collect(), foreign_keys: foreign_keys.collect() })
    }
}
