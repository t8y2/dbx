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
    database: String,
    /// The schema the user works in comes first.
    #[serde(default)]
    schema: String,
    /// Whether the server has schemas in its databases.
    has_schemas: bool,
    query: String,
}

#[derive(Serialize)]
pub(crate) struct Mentioned {
    schema: Option<String>,
    name: String,
    kind: String,
}

/// The part before the last dot and the one after it, without quotes.
fn split(query: &str) -> (String, String) {
    let bare = |part: &str| part.trim_matches(['"', '`']).to_lowercase();
    match query.rsplit_once('.') {
        Some((schema, table)) => (bare(schema), bare(table)),
        None => (String::new(), bare(query)),
    }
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
    schema: &str,
    filter: &str,
) -> Result<Vec<Mentioned>, String> {
    let wanted = Some(filter).filter(|filter| !filter.is_empty());
    let (id, database) = (&search.connection_id, &search.database);
    let found = schema::list_tables_core(state, id, database, schema, wanted, Some(TABLES), None, None, None).await?;
    Ok(found
        .into_iter()
        .filter(|table| table.name.to_lowercase().contains(filter))
        .map(|table| Mentioned {
            schema: search.has_schemas.then(|| schema.to_string()),
            name: table.name,
            kind: table.table_type,
        })
        .collect())
}

impl Session {
    pub(crate) fn ai_mentions(&self, search: MentionSearch) -> Result<Vec<Mentioned>, String> {
        self.run(|state| async move {
            let connection = configured(&state, &search.connection_id).await?;
            let (schema, filter) = split(&search.query);
            let schemas = if search.has_schemas {
                let all = schema::list_schemas_core(&state, &search.connection_id, &search.database).await?;
                ordered(all, &search.schema, &schema)
            } else {
                let names = [search.database.clone(), connection.database.unwrap_or_default(), "main".into()];
                names.into_iter().find(|name| !name.is_empty()).into_iter().collect()
            };
            let found = join_all(schemas.iter().map(|schema| tables(&state, &search, schema, &filter))).await;
            let mut listed =
                found.into_iter().collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect::<Vec<_>>();
            listed.truncate(TABLES);
            Ok(listed)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ordered, split};

    #[test]
    fn a_query_is_a_schema_and_a_table() {
        assert_eq!(split("Shop.Ord"), ("shop".into(), "ord".into()));
        assert_eq!(split("\"Ord"), (String::new(), "ord".into()));
        assert_eq!(split(""), (String::new(), String::new()));
    }

    #[test]
    fn the_schema_in_use_comes_first() {
        let schemas = ["zoo", "public", "Apple", "mine"].map(String::from).to_vec();
        assert_eq!(ordered(schemas.clone(), "mine", ""), ["mine", "public", "Apple", "zoo"]);
        assert_eq!(ordered(schemas, "", "o"), ["zoo"]);
    }
}
