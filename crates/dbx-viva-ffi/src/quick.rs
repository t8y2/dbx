//! Finding tables and columns by a part of their name or comment, for quick open.

use dbx_core::database_structure_search_sql::{DatabaseStructureSearchSqlOptions, build_database_structure_search_sql};
use dbx_core::db::{
    CompletionAssistantCandidateKind, CompletionAssistantMatchMode, CompletionAssistantObjectKind,
    CompletionAssistantRequest, QueryResult,
};
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use dbx_core::schema::completion_assistant_search_core;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::query::statement_error;
use crate::session::{Session, Target, configured};

#[derive(Deserialize)]
pub(crate) struct Search {
    #[serde(flatten)]
    pub(crate) target: Target,
    pub(crate) term: String,
    /// How many tables are returned, and how many tables and columns by their comments.
    pub(crate) limit: usize,
}

/// A table, a column of one, or a procedure.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Found {
    pub(crate) schema: String,
    pub(crate) table: String,
    /// `TABLE`, `VIEW` or `MATERIALIZED_VIEW`.
    pub(crate) kind: String,
    /// Empty for the table itself.
    pub(crate) column: String,
    pub(crate) comment: String,
}

impl Session {
    /// The tables and views with the term in their name.
    pub(crate) fn find_tables(&self, search: Search) -> Result<Vec<Found>, String> {
        let database = search.target.database.clone();
        let schema = search.target.schema.filter(|schema| !schema.is_empty());
        // As the web client asks: in all schemas, unless one is given.
        let request = CompletionAssistantRequest {
            connection_id: search.target.connection_id,
            database: search.target.database,
            schema: schema.clone(),
            object_kinds: vec![CompletionAssistantObjectKind::Table, CompletionAssistantObjectKind::View],
            mask: search.term,
            case_sensitive: false,
            global_search: schema.is_none(),
            max_results: Some(search.limit),
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: schema,
            parent_name: None,
            match_mode: Some(CompletionAssistantMatchMode::Contains),
        };
        let response = self.run(move |state| async move { completion_assistant_search_core(&state, request).await })?;
        let found = response.candidates.into_iter().filter_map(|candidate| {
            let kind = match candidate.kind {
                CompletionAssistantCandidateKind::Table => "TABLE",
                CompletionAssistantCandidateKind::View => "VIEW",
                CompletionAssistantCandidateKind::MaterializedView => "MATERIALIZED_VIEW",
                _ => return None,
            };
            Some(Found {
                schema: schema_in(&database, candidate.schema.unwrap_or_default()),
                table: candidate.name,
                kind: kind.into(),
                column: String::new(),
                comment: candidate.comment.unwrap_or_default(),
            })
        });
        Ok(found.collect())
    }

    /// The columns with the term in their name or comment, and the tables with it in their
    /// comment. A database the core has no search for has none.
    pub(crate) fn find_columns(&self, search: Search) -> Result<Vec<Found>, String> {
        let Search { target, term, limit } = search;
        let (database, looked_for) = (target.database.clone(), term.clone());
        let result = self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            let options = DatabaseStructureSearchSqlOptions {
                database_type: Some(config.db_type),
                driver_profile: config.driver_profile.clone(),
                database: target.database.clone(),
                schema: target.schema.clone().filter(|schema| !schema.is_empty()),
                term,
                limit: Some(limit),
                classify_dameng_materialized_views: None,
            };
            let Some(search) = build_database_structure_search_sql(options) else { return Ok(None) };
            let options = QueryExecutionOptions { max_rows: Some(limit * 2), ..Default::default() };
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                &target.connection_id,
                &target.database,
                &search.sql,
                None,
                None,
                options,
            )
            .await
            .map_err(|error| error.to_string())?;
            match results.into_iter().next() {
                Some(result) if result.execution_error => Err(statement_error(&result)),
                result => Ok(result.map(|result| result.result)),
            }
        })?;
        Ok(result.map(|result| found_in(&result, &database, &looked_for)).unwrap_or_default())
    }
}

/// The schema of an object in the tree of its connection, which has none where the
/// database is the only one.
fn schema_in(database: &str, schema: String) -> String {
    if schema == database { String::new() } else { schema }
}

/// The rows of a structure search that have the term where it counts: the search also
/// returns what matched by the name of its table.
fn found_in(result: &QueryResult, database: &str, term: &str) -> Vec<Found> {
    let place = |name: &str| result.columns.iter().position(|column| column.eq_ignore_ascii_case(name));
    let places =
        ["object_schema", "object_name", "object_type", "column_name", "column_comment", "table_comment"].map(place);
    let term = term.trim().to_lowercase();
    let rows = result.rows.iter().filter_map(|row| {
        let [schema, table, kind, column, column_comment, table_comment] =
            places.map(|place| match place.and_then(|place| row.get(place)) {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(value) => value.to_string(),
            });
        let comment = if column.is_empty() { table_comment } else { column_comment };
        let matches = [&column, &comment].iter().any(|text| text.to_lowercase().contains(&term));
        let kind = match kind.to_uppercase().replace(' ', "_") {
            kind if kind == "VIEW" || kind == "MATERIALIZED_VIEW" => kind,
            _ => "TABLE".into(),
        };
        (matches && !table.is_empty()).then(|| Found {
            schema: schema_in(database, schema),
            table,
            kind,
            column,
            comment,
        })
    });
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structure_rows_count_only_where_the_term_is() {
        let result: QueryResult = serde_json::from_value(serde_json::json!({
            "columns": ["object_schema", "OBJECT_NAME", "column_name", "column_comment", "table_comment", "object_type"],
            "rows": [
                ["app", "orders", "Pilgrim_id", null, null, "BASE TABLE"],
                ["shop", "pilgrims", "id", null, null, "table"],
                ["shop", "stats", null, null, "by pilgrim", "materialized view"],
            ],
            "affected_rows": 0,
            "execution_time_ms": 0,
        }))
        .unwrap();
        let found = found_in(&result, "shop", " pilgrim ");
        let expect = |schema: &str, table: &str, kind: &str, column: &str, comment: &str| Found {
            schema: schema.into(),
            table: table.into(),
            kind: kind.into(),
            column: column.into(),
            comment: comment.into(),
        };
        assert_eq!(
            found,
            [
                expect("app", "orders", "TABLE", "Pilgrim_id", ""),
                expect("", "stats", "MATERIALIZED_VIEW", "", "by pilgrim"),
            ]
        );
    }
}
