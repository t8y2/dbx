//! Finding procedures of SQL Server by a part of their source, for quick open. The
//! statement is `buildSqlServerSourceSearchSql` of `sqlServerSourceSearch.ts`; change both
//! sides together.

use dbx_core::db::QueryResult;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{QueryExecutionOptions, execute_multi_core_with_options_for_client_typed};
use serde_json::Value;

use crate::query::{query_error, statement_error};
use crate::quick::{Found, Search};
use crate::session::{Session, configured};

/// What `CHARINDEX` takes.
const LONGEST_TERM: usize = 8000;

impl Session {
    /// The procedures with the term in their source, each with what is around it. Sources
    /// the user may not read are not among them.
    pub(crate) fn find_sources(&self, search: Search) -> Result<Vec<Found>, String> {
        let Search { target, term, limit } = search;
        let sql = source_search(&term, limit)?;
        self.run(move |state| async move {
            let config = configured(&state, &target.connection_id).await?;
            if config.db_type != DatabaseType::SqlServer {
                return Err("Only SQL Server is searched for the source of procedures".into());
            }
            let options = QueryExecutionOptions { max_rows: Some(limit), ..Default::default() };
            let results = execute_multi_core_with_options_for_client_typed(
                &state,
                &target.connection_id,
                &target.database,
                &sql,
                None,
                None,
                options,
            )
            .await
            .map_err(query_error)?;
            match results.into_iter().find(|result| !result.server_message) {
                Some(result) if result.execution_error => Err(statement_error(&result)),
                result => Ok(result.map(|result| found_in(&result.result)).unwrap_or_default()),
            }
        })
    }
}

/// One query of the catalog, which leaves the sources on the server but for the part that is
/// shown.
fn source_search(term: &str, limit: usize) -> Result<String, String> {
    let term = term.trim();
    if term.is_empty() || term.encode_utf16().count() > LONGEST_TERM {
        return Err("SQL Server CHARINDEX requires 1–8000 characters".into());
    }
    if term.contains('\0') {
        return Err("SQL Server CHARINDEX does not support U+0000".into());
    }
    let term = term.replace('\'', "''");
    Ok(format!(
        "SELECT TOP ({limit}) s.name AS object_schema, o.name AS object_name,
       SUBSTRING(m.definition, CASE WHEN hit.pos > 48 THEN hit.pos - 48 ELSE 1 END, 192) AS snippet
FROM sys.sql_modules AS m
JOIN sys.objects AS o ON o.object_id = m.object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
CROSS APPLY (SELECT CHARINDEX(N'{term}', m.definition) AS pos) AS hit
WHERE o.is_ms_shipped = 0 AND o.type IN ('P')
  AND hit.pos > 0
ORDER BY s.name, o.name, o.object_id"
    ))
}

fn found_in(result: &QueryResult) -> Vec<Found> {
    let rows = result.rows.iter().filter_map(|row| match row.as_slice() {
        [Value::String(schema), Value::String(name), Value::String(snippet)] => Some(Found {
            schema: schema.clone(),
            table: name.clone(),
            kind: "PROCEDURE".into(),
            column: String::new(),
            comment: snippet.split_whitespace().collect::<Vec<_>>().join(" "),
        }),
        _ => None,
    });
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_term_is_a_literal() {
        let sql = source_search(" it's ]] ", 25).unwrap();
        assert!(sql.starts_with("SELECT TOP (25)") && sql.contains("CHARINDEX(N'it''s ]]', m.definition)"), "{sql}");
        for term in ["  ", "a\0b", &"x".repeat(8001)] {
            assert!(source_search(term, 25).is_err());
        }
    }
}
