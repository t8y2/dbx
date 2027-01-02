//! "Apply to other visible databases" of the schema filter: applyVisibleSchemasToDatabases
//! of the web client's connection store.

use std::collections::HashSet;

use serde::Deserialize;

use crate::connections::ConnectionSummary;
use crate::session::Session;
use crate::tree::shows_database;

#[derive(Deserialize)]
pub(crate) struct SchemaChoice {
    id: String,
    /// Where the choice was made.
    database: String,
    /// The schemas that were selected there.
    schemas: Vec<String>,
    /// What becomes of the filter of that database: "set", "clear" or "none".
    own: String,
}

impl Session {
    /// Filters the other databases that show to those of the selected schemas they have.
    /// A database with none of them keeps its filter.
    pub(crate) fn apply_visible_schemas(&self, choice: SchemaChoice) -> Result<ConnectionSummary, String> {
        let config = self.connection(&choice.id)?;
        let SchemaChoice { id, database, schemas, own } = choice;
        let connection = id.clone();
        // Every list is read before anything is stored, so that a failure changes nothing.
        let selections = self.run(move |state| async move {
            let mut selections = Vec::new();
            match own.as_str() {
                "set" => selections.push((database.clone(), Some(schemas.clone()))),
                "clear" => selections.push((database.clone(), None)),
                _ => {}
            }
            let databases = dbx_core::schema::list_databases_core(&state, &connection).await?;
            let mut seen = HashSet::from([database]);
            for other in databases.into_iter().map(|database| database.name) {
                if !shows_database(&config, &other) || !seen.insert(other.clone()) {
                    continue;
                }
                let has = dbx_core::schema::list_schemas_core_with_visible_filter(&state, &connection, &other, false)
                    .await
                    .map_err(|error| format!("{other}: {error}"))?;
                let matching = matching(&schemas, &has);
                if !matching.is_empty() {
                    selections.push((other, Some(matching)));
                }
            }
            Ok::<_, String>(selections)
        })?;
        self.change_saved(id, move |config| {
            let mut all = config.visible_schemas.take().unwrap_or_default();
            for (database, schemas) in selections {
                match schemas {
                    Some(schemas) => all.insert(database, schemas),
                    None => all.remove(&database),
                };
            }
            config.visible_schemas = (!all.is_empty()).then_some(all);
        })
    }
}

/// The selected schemas that a database has, each once.
fn matching(selected: &[String], has: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    selected.iter().filter(|name| has.contains(name) && seen.insert(name.as_str())).cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::matching;

    #[test]
    fn only_the_schemas_a_database_has_are_chosen_in_it() {
        let names = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        assert_eq!(matching(&names(&["b", "a", "b", "gone"]), &names(&["a", "b", "c"])), names(&["b", "a"]));
        assert!(matching(&names(&["x"]), &names(&["a"])).is_empty());
    }
}
