//! A SELECT of PartiQL on DynamoDB. The server only tells where the next page begins, and
//! every page has the columns of its own items.

use dbx_core::connection::AppState;
use dbx_core::db::QueryResult;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{QueryExecutionOptions, execute_sql_statement_with_options_typed};
use dbx_core::query_result_sql::is_partiql_select;
use serde_json::Value;

use crate::elastic_documents::{Walk, Walked};
use crate::elastic_editor::ElasticRun;
use crate::query::{QUERY_RESULT_MAX_ROWS, QueryRequest, QueryRun, StatementRun, query_error};
use crate::session::{Session, Target};

/// The rows that are not loaded can have other columns than those that were chosen.
pub(crate) const NOT_WHOLE: &str = "Load all rows of the result first.";

/// Whether a text is read page by page here.
pub(crate) fn is_select(sql: &str, database_type: DatabaseType) -> bool {
    database_type == DatabaseType::DynamoDb && is_partiql_select(sql)
}

impl Session {
    /// Read a page of what a SELECT finds.
    pub(crate) fn partiql_select(&self, request: QueryRequest, size: usize) -> Result<QueryRun, String> {
        let QueryRequest { target, sql, offset, sort, cursor, steps, .. } = request;
        if sort.is_some() {
            return Err("DynamoDB cannot sort a whole result. Sort the rows of the page instead.".into());
        }
        let walk = Walk { cursor, before: (offset / size).saturating_sub(steps), steps };
        let text = sql.clone();
        let found = self.run(move |state| async move {
            let (state, target, sql) = (&state, &target, &text);
            walk.to(|cursor| async move {
                let options = QueryExecutionOptions {
                    max_rows: Some(size),
                    page_size: Some(size),
                    result_session_id: cursor,
                    ..Default::default()
                };
                let page = read(state, target, sql, options).await?;
                let next = page.session_id.clone().filter(|_| page.has_more);
                Ok((page, next))
            })
            .await
        });
        let (query, error, elastic) = match found {
            Err(error) => (None, Some(error), None),
            Ok(found) => {
                let pages = pages(&found, steps, offset, size);
                (Some(found.page), None, Some(pages))
            }
        };
        let statement = StatementRun {
            graph: None,
            sql: sql.clone(),
            executed_sql: sql.clone(),
            count_sql: Some(sql),
            writes: false,
            query,
            error,
            error_stage: None,
            mongo: None,
            elastic,
        };
        Ok(QueryRun { statements: vec![statement], ..Default::default() })
    }
}

/// How to go on from a page. How many items there are is only known at the end.
fn pages(found: &Walked<QueryResult>, steps: usize, offset: usize, size: usize) -> ElasticRun {
    let first = offset / size - if found.restarted { offset / size } else { steps };
    let ends = !found.page.has_more;
    // A walk stops at the last page, which can be one before the page that was asked for.
    let before = (first + found.cursors.len()) * size;
    ElasticRun {
        cursors: found.cursors.clone(),
        restarted: found.restarted,
        total: ends.then(|| (before + found.page.rows.len()) as u64),
        exact: ends,
        items: true,
    }
}

/// All items of a SELECT. Their columns are `columns`, which are those of a page, and then
/// the ones that only other items have.
pub(crate) async fn read_all(
    state: &AppState,
    target: &Target,
    sql: &str,
    columns: &[String],
) -> Result<(Vec<String>, Vec<Vec<Value>>), String> {
    let options = QueryExecutionOptions { max_rows: Some(QUERY_RESULT_MAX_ROWS), ..Default::default() };
    let found = read(state, target, sql, options).await?;
    if found.truncated {
        return Err(format!("The result has more than {QUERY_RESULT_MAX_ROWS} items. Narrow the query to export it."));
    }
    Ok(aligned(found, columns))
}

fn aligned(found: QueryResult, columns: &[String]) -> (Vec<String>, Vec<Vec<Value>>) {
    let others = found.columns.iter().filter(|column| !columns.contains(column));
    let all: Vec<_> = columns.iter().chain(others).cloned().collect();
    let places: Vec<_> = all.iter().map(|name| found.columns.iter().position(|column| column == name)).collect();
    let pick = |mut row: Vec<Value>| places.iter().map(|&at| at.map_or(Value::Null, |at| row[at].take())).collect();
    (all, found.rows.into_iter().map(pick).collect())
}

async fn read(
    state: &AppState,
    target: &Target,
    sql: &str,
    options: QueryExecutionOptions,
) -> Result<QueryResult, String> {
    let (id, database) = (&target.connection_id, &target.database);
    execute_sql_statement_with_options_typed(state, id, database, sql, None, None, options).await.map_err(query_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(columns: Value, rows: Value, more: bool) -> QueryResult {
        serde_json::from_value(json!({
            "columns": columns, "rows": rows, "has_more": more,
            "affected_rows": 0, "execution_time_ms": 1, "truncated": false,
        }))
        .unwrap()
    }

    #[test]
    fn the_last_page_tells_how_many_items_there_are() {
        let walked = |cursors: &[&str], more, restarted| Walked {
            page: page(json!(["id"]), json!([["a"]]), more),
            cursors: cursors.iter().map(|cursor| cursor.to_string()).collect(),
            restarted,
        };
        // A short page with more after it tells nothing.
        assert_eq!(pages(&walked(&["2"], true, false), 0, 0, 10).total, None);
        assert_eq!(pages(&walked(&[], false, false), 0, 0, 10).total, Some(1));
        assert_eq!(pages(&walked(&[], false, false), 0, 20, 10).total, Some(21));
        assert_eq!(pages(&walked(&["2"], false, false), 1, 20, 10).total, Some(21));
        // Page 5 was asked for, and the last one is the second.
        assert_eq!(pages(&walked(&["2"], false, false), 4, 40, 10).total, Some(11));
        assert_eq!(pages(&walked(&["2", "3"], false, true), 0, 20, 10).total, Some(21));
    }

    #[test]
    fn items_keep_the_columns_of_the_page_and_add_their_own() {
        let found = page(json!(["id", "price", "note"]), json!([["a", 1, null], ["b", null, "x"]]), false);
        let (columns, rows) = aligned(found, &["note".into(), "gone".into(), "id".into()]);
        assert_eq!(columns, ["note", "gone", "id", "price"]);
        assert_eq!(
            rows,
            [[json!(null), json!(null), json!("a"), json!(1)], [json!("x"), json!(null), json!("b"), json!(null)]]
        );
    }

    #[test]
    fn one_select_is_read_in_pages() {
        let dynamo = DatabaseType::DynamoDb;
        assert!(is_select("-- all\nSELECT * FROM \"orders\"", dynamo));
        assert!(!is_select("SELECT * FROM \"orders\"; SELECT * FROM \"items\"", dynamo));
        assert!(!is_select("DELETE FROM \"orders\" WHERE id = 'a'", dynamo));
        assert!(!is_select("SELECT 1", DatabaseType::Postgres));
    }
}
