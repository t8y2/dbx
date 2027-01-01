//! Conditions on the values of a result: its local filters as WHERE of a query of its own,
//! and one value that is looked up in another table.
//!
//! dbx-core writes each condition. What may be put into a subquery follows
//! `resultFilterDraft.ts` of the web client.

use dbx_core::data_grid_sql::{
    DataGridColumnInfo, DataGridColumnValuesFilterConditionOptions, DataGridContextFilterConditionOptions,
    DataGridContextFilterMode, build_data_grid_column_values_filter_condition,
    build_data_grid_context_filter_condition,
};
use dbx_core::models::connection::DatabaseType;
use dbx_core::query_execution_sql::strip_sql_comments;
use dbx_core::sql::split_sql_statements_for_database;
use dbx_core::sql_risk::repeating_changes_data;
use serde::Deserialize;
use serde_json::Value;

use crate::safety::first_word;
use crate::session::{Session, Target};

#[derive(Deserialize)]
pub(crate) struct FilterDraftRequest {
    #[serde(flatten)]
    target: Target,
    /// The statement of the result.
    sql: String,
    columns: Vec<String>,
    conditions: Vec<ValueCondition>,
}

#[derive(Deserialize)]
pub(crate) struct ConditionRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    condition: ValueCondition,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValueCondition {
    column: String,
    data_type: String,
    #[serde(default)]
    mode: Option<DataGridContextFilterMode>,
    #[serde(default)]
    value: Value,
    /// Any of these, in place of a mode and its value.
    #[serde(default)]
    values: Vec<Value>,
}

impl Session {
    /// The statement with the filters around it, or nothing when they cannot be put there.
    pub(crate) fn filter_draft(&self, request: FilterDraftRequest) -> Result<Option<String>, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        Ok(draft(database_type, &request))
    }

    pub(crate) fn value_condition(&self, request: ConditionRequest) -> Result<Option<String>, String> {
        let database_type = self.database_type(&request.target.connection_id)?;
        Ok(condition(database_type, &request.condition))
    }
}

fn draft(database_type: DatabaseType, request: &FilterDraftRequest) -> Option<String> {
    let source = source(database_type, &request.sql, &request.columns)?;
    let conditions = request.conditions.iter().map(|one| condition(database_type, one));
    let conditions = conditions.map(|one| Some(format!("({})", one?))).collect::<Option<Vec<_>>>()?;
    // What the user wrote stays inside, with its order and its LIMIT.
    (!conditions.is_empty())
        .then(|| format!("SELECT * FROM (\n{source}\n) dbx_filtered_result\nWHERE {}", conditions.join("\n  AND ")))
}

fn condition(database_type: DatabaseType, wanted: &ValueCondition) -> Option<String> {
    let column_info = (!wanted.data_type.is_empty()).then(|| DataGridColumnInfo {
        name: wanted.column.clone(),
        data_type: wanted.data_type.clone(),
        is_nullable: true,
        is_primary_key: false,
        column_default: None,
        extra: None,
        collation: None,
    });
    let text = match wanted.mode {
        Some(mode) => build_data_grid_context_filter_condition(DataGridContextFilterConditionOptions {
            database_type: Some(database_type),
            identifier_quote: None,
            compatibility_mode: None,
            column_name: wanted.column.clone(),
            mode,
            value: wanted.value.clone(),
            values: Vec::new(),
            end_value: None,
            column_info,
        }),
        None => build_data_grid_column_values_filter_condition(DataGridColumnValuesFilterConditionOptions {
            database_type: Some(database_type),
            identifier_quote: None,
            compatibility_mode: None,
            column_name: wanted.column.clone(),
            column_info,
            values: wanted.values.clone(),
        }),
    };
    text.filter(|text| !text.trim().is_empty())
}

/// The statement as it can stand in FROM: one that reads, and whose columns can be told
/// apart by their names.
fn source(database_type: DatabaseType, sql: &str, columns: &[String]) -> Option<String> {
    use DatabaseType::*;
    if !matches!(database_type, Mysql | Postgres | Sqlite | DuckDb | Oracle | SqlServer) {
        return None;
    }
    let mut names = columns.iter().map(|name| name.trim().to_lowercase()).collect::<Vec<_>>();
    names.sort();
    if names.first().is_none_or(String::is_empty) || names.windows(2).any(|pair| pair[0] == pair[1]) {
        return None;
    }
    let statements = split_sql_statements_for_database(sql, database_type);
    let [statement] = statements.as_slice() else { return None };
    let statement = statement.trim().trim_end_matches(';').trim_end();
    let word = first_word(&strip_sql_comments(statement));
    let selects = word == "SELECT" || word == "WITH" && database_type != SqlServer;
    // SQL Server takes no ORDER BY in a subquery.
    let ends: &[&str] = if database_type == SqlServer { &["INTO", "ORDER", "OPTION", "FOR"] } else { &["INTO"] };
    let fits = selects
        && !repeating_changes_data(statement, database_type)
        && !outer_words(statement).any(|word| ends.contains(&&*word));
    fits.then(|| statement.to_string())
}

/// The words of a statement outside of parentheses, quotes and comments, in capitals.
fn outer_words(sql: &str) -> impl Iterator<Item = String> {
    let (mut outer, mut depth, mut quote) = (String::new(), 0, None);
    for c in strip_sql_comments(sql).chars() {
        match (quote, c) {
            (Some(end), _) if c == end => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"' | '`') => quote = Some(c),
            (None, '[') => quote = Some(']'),
            (None, '(') => depth += 1,
            (None, ')') => depth -= 1,
            (None, _) if depth == 0 && (c.is_alphanumeric() || c == '_') => {
                outer.push(c.to_ascii_uppercase());
                continue;
            }
            _ => {}
        }
        outer.push(' ');
    }
    outer.split_whitespace().map(String::from).collect::<Vec<_>>().into_iter()
}

#[cfg(test)]
mod tests {
    use DatabaseType::*;
    use serde_json::json;

    use super::*;

    #[test]
    fn only_a_statement_that_reads_goes_into_a_subquery() {
        let fits = |database_type, sql: &str| source(database_type, sql, &["id".into(), "name".into()]).is_some();
        for (database_type, sql, expected) in [
            (Postgres, "SELECT * FROM t ORDER BY id LIMIT 5;", true),
            (Postgres, "/* a */ WITH a AS (SELECT 1) SELECT * FROM a", true),
            (Postgres, "SELECT 1; SELECT 2", false),
            (Postgres, "DELETE FROM t RETURNING *", false),
            (Postgres, "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a", false),
            (Postgres, "SELECT * INTO b FROM t", false),
            (Postgres, "SELECT 'into', \"into\" FROM t -- into", true),
            (Postgres, "SHOW TABLES", false),
            (SqlServer, "SELECT * FROM t ORDER BY id", false),
            (SqlServer, "SELECT * FROM (SELECT TOP 5 * FROM t ORDER BY id) [order]", true),
            (SqlServer, "WITH a AS (SELECT 1 AS b) SELECT * FROM a", false),
            (Redis, "SELECT 1", false),
        ] {
            assert_eq!(fits(database_type, sql), expected, "{sql}");
        }
        assert!(source(Postgres, "SELECT a, A FROM t", &["a".into(), "A".into()]).is_none());
        assert!(source(Postgres, "SELECT 1", &["".into()]).is_none());
    }

    #[test]
    fn the_filters_are_the_where_of_the_draft() {
        let request = |conditions: Value| {
            serde_json::from_value::<FilterDraftRequest>(json!({
                "connectionId": "a", "database": "d", "sql": "SELECT id, name FROM t;", "columns": ["id", "name"],
                "conditions": conditions,
            }))
            .unwrap()
        };
        let made = draft(
            Postgres,
            &request(json!([
                {"column": "id", "dataType": "int4", "values": [1, null]},
                {"column": "name", "dataType": "text", "mode": "like", "value": "o'b"},
            ])),
        )
        .unwrap();
        assert!(made.starts_with("SELECT * FROM (\nSELECT id, name FROM t\n) dbx_filtered_result\nWHERE ("), "{made}");
        assert!(made.contains("IS NULL") && made.contains(")\n  AND (") && made.contains("o''b"), "{made}");
        assert_eq!(draft(Postgres, &request(json!([]))), None);
        assert_eq!(draft(Postgres, &request(json!([{"column": "id", "dataType": "int4", "values": []}]))), None);
    }
}
