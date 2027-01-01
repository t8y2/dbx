//! The tables a question to the assistant can name, by what was typed after the @.

use std::cmp::Reverse;

use dbx_core::connection::AppState;
use dbx_core::schema;
use futures::future::join_all;
use serde::{Deserialize, Serialize};

use crate::session::{Session, configured};

/// The limits of aiTableMentions.ts.
const SCHEMAS: usize = 8;
const TABLES: usize = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MentionSearch {
    connection_id: String,
    databases: Vec<String>,
    /// The schema the user works in comes first.
    #[serde(default)]
    schema: String,
    /// Whether the server has schemas in its databases.
    has_schemas: bool,
    query: String,
}

#[derive(Serialize)]
pub(crate) struct Mentioned {
    database: String,
    schema: Option<String>,
    name: String,
    kind: String,
}

fn bare(part: &str) -> String {
    part.trim_matches(['"', '`']).to_lowercase()
}

/// The part before the last dot and the one after it, without quotes.
fn split(query: &str) -> (String, String) {
    match query.rsplit_once('.') {
        Some((schema, table)) => (bare(schema), bare(table)),
        None => (String::new(), bare(query)),
    }
}

/// The databases to look in, and the query without the one it may begin with.
fn scope<'a>(databases: &'a [String], query: &'a str) -> (&'a [String], &'a str) {
    let named = query.split_once('.').and_then(|(first, rest)| {
        let at = databases.iter().position(|database| database.to_lowercase() == bare(first))?;
        Some((&databases[at..=at], rest))
    });
    named.unwrap_or((databases, query))
}

/// The schemas with the ones in front that are likely meant.
fn ordered(mut schemas: Vec<String>, current: &str, wanted: &str) -> Vec<String> {
    let preferred = [current, "public", "dbo", "main"];
    schemas.retain(|schema| schema.to_lowercase().contains(wanted));
    schemas.sort_by_cached_key(|schema| {
        let rank = preferred.iter().rev().position(|name| !name.is_empty() && name == schema);
        (Reverse(rank), schema.to_lowercase())
    });
    schemas.truncate(SCHEMAS);
    schemas
}

async fn tables(
    state: &AppState,
    search: &MentionSearch,
    database: &str,
    schema: &str,
    filter: &str,
) -> Result<Vec<Mentioned>, String> {
    let wanted = Some(filter).filter(|filter| !filter.is_empty());
    let id = &search.connection_id;
    let found = schema::list_tables_core(state, id, database, schema, wanted, Some(TABLES), None, None, None).await?;
    Ok(found
        .into_iter()
        .filter(|table| table.name.to_lowercase().contains(filter))
        .map(|table| Mentioned {
            database: database.into(),
            schema: search.has_schemas.then(|| schema.to_string()),
            name: table.name,
            kind: table.table_type,
        })
        .collect())
}

async fn of_database(
    state: &AppState,
    search: &MentionSearch,
    other: Option<&str>,
    database: &str,
    query: &str,
) -> Result<Vec<Mentioned>, String> {
    let (schema, filter) = split(query);
    let schemas = if search.has_schemas {
        let all = schema::list_schemas_core(state, &search.connection_id, database).await?;
        ordered(all, &search.schema, &schema)
    } else {
        let names = [database, other.unwrap_or_default(), "main"];
        names.into_iter().find(|name| !name.is_empty()).into_iter().map(String::from).collect()
    };
    let found = join_all(schemas.iter().map(|schema| tables(state, search, database, schema, &filter))).await;
    Ok(found.into_iter().collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect())
}

impl Session {
    /// The tables of all databases. One that cannot be read does not hide the others.
    pub(crate) fn ai_mentions(&self, search: MentionSearch) -> Result<Vec<Mentioned>, String> {
        self.run(|state| async move {
            let connection = configured(&state, &search.connection_id).await?;
            let other = connection.database.as_deref();
            let (databases, query) = scope(&search.databases, &search.query);
            let each = TABLES.div_ceil(databases.len().max(1));
            let found =
                join_all(databases.iter().map(|database| of_database(&state, &search, other, database, query))).await;
            let (mut listed, mut failure, mut read) = (Vec::new(), None, false);
            for tables in found {
                match tables {
                    Ok(tables) => {
                        read = true;
                        listed.extend(tables.into_iter().take(each));
                    }
                    Err(error) => failure = failure.or(Some(error)),
                }
            }
            listed.truncate(TABLES);
            failure.filter(|_| !read).map_or(Ok(listed), Err)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ordered, scope, split};

    #[test]
    fn a_query_is_a_schema_and_a_table() {
        assert_eq!(split("Shop.Ord"), ("shop".into(), "ord".into()));
        assert_eq!(split("\"Ord"), (String::new(), "ord".into()));
        assert_eq!(split(""), (String::new(), String::new()));
    }

    #[test]
    fn a_query_may_begin_with_a_database() {
        let databases = ["shop", "Stock"].map(String::from);
        assert_eq!(scope(&databases, "stock.public.a"), (&databases[1..], "public.a"));
        assert_eq!(scope(&databases, "public.a"), (&databases[..], "public.a"));
        assert_eq!(scope(&databases, "sto"), (&databases[..], "sto"));
    }

    #[test]
    fn the_schema_in_use_comes_first() {
        let schemas = ["zoo", "public", "Apple", "mine"].map(String::from).to_vec();
        assert_eq!(ordered(schemas.clone(), "mine", ""), ["mine", "public", "Apple", "zoo"]);
        assert_eq!(ordered(schemas, "", "o"), ["zoo"]);
    }
}
