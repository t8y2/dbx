//! The forms for the collections and the indexes of MongoDB. The web client's own code, in
//! js/mongo-forms.ts, makes the commands of them.

use dbx_core::connection::AppState;
use dbx_core::mongo_ops;
use dbx_core::query::connection_readonly_name;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::mongo_script;
use crate::session::{Session, Target};

#[derive(Deserialize)]
pub(crate) struct Collection {
    #[serde(flatten)]
    target: Target,
    name: String,
}

/// An index to make, in place of `original` when there is one.
#[derive(Deserialize)]
pub(crate) struct IndexChange {
    #[serde(flatten)]
    target: Target,
    name: String,
    form: Value,
    original: Option<Value>,
}

/// What `indexRequest` of the script gives.
#[derive(Deserialize)]
struct Request {
    problem: Option<String>,
    #[serde(flatten)]
    index: Option<Index>,
    back: Option<Index>,
}

#[derive(Deserialize)]
struct Index {
    keys: String,
    options: Option<String>,
}

struct Place<'a> {
    state: &'a AppState,
    id: &'a str,
    database: &'a str,
    collection: &'a str,
}

impl Place<'_> {
    async fn create(&self, index: &Index) -> Result<String, String> {
        let Self { state, id, database, collection } = self;
        mongo_ops::mongo_create_index_core(state, id, database, collection, &index.keys, index.options.as_deref()).await
    }

    async fn drop(&self, name: &str) -> Result<(), String> {
        let Self { state, id, database, collection } = self;
        let name = json!(name).to_string();
        let dropped = mongo_ops::mongo_drop_indexes_core(state, id, database, collection, Some(&name), true).await?;
        match dropped.failures.first() {
            Some(failure) => Err(format!("{}: {}", failure.name, failure.message)),
            None => Ok(()),
        }
    }

    /// Make an index in place of another. One with another name is made before the old one
    /// goes; otherwise the old one is made again when the new one fails.
    async fn replace(&self, old: &str, index: &Index, back: &Index) -> Result<String, String> {
        let renamed = index.options.as_deref().and_then(|options| serde_json::from_str::<Value>(options).ok());
        let name = renamed.as_ref().and_then(|options| options["name"].as_str());
        if name.is_some_and(|name| name != old) {
            let made = self.create(index).await?;
            self.drop(old).await.map_err(|error| {
                format!("Index \"{made}\" was created, but the original index \"{old}\" could not be dropped: {error}")
            })?;
            return Ok(made);
        }
        self.drop(old)
            .await
            .map_err(|error| format!("Index \"{old}\" could not be dropped; no replacement was created: {error}"))?;
        let error = match self.create(index).await {
            Ok(made) => return Ok(made),
            Err(error) => error,
        };
        Err(match self.create(back).await {
            Ok(_) => format!(
                "The replacement for index \"{old}\" could not be created, so the original index was restored: {error}"
            ),
            Err(again) => format!(
                "The replacement for index \"{old}\" could not be created ({error}), and restoring the original index also failed ({again})."
            ),
        })
    }
}

impl Session {
    /// The indexes of a collection; see `indexRows` in js/mongo-forms.ts.
    pub(crate) fn mongo_indexes(&self, request: Collection) -> Result<Value, String> {
        let specs = self.run(move |state| async move {
            let Collection { target: Target { connection_id: id, database, .. }, name } = request;
            mongo_ops::mongo_list_index_specs_core(&state, &id, &database, &name).await
        })?;
        mongo_script::call("indexRows", &specs)
    }

    /// Make or replace an index, and tell its name.
    pub(crate) fn change_mongo_index(&self, request: IndexChange) -> Result<String, String> {
        let IndexChange { target: Target { connection_id: id, database, .. }, name, form, original } = request;
        let made: Request = mongo_script::call(
            "indexRequest",
            &json!({ "database": database, "collection": name, "form": form, "original": original }),
        )?;
        let index = match made {
            Request { problem: Some(problem), .. } => return Err(problem),
            Request { index: Some(index), back, .. } => (index, back),
            _ => return Err("The index cannot be read".into()),
        };
        self.mongo_names.forget();
        self.run(move |state| async move {
            if let Some(name) = connection_readonly_name(&state, &id).await {
                return Err(format!("Read-only mode: connection '{name}' has read-only protection enabled."));
            }
            let place = Place { state: &state, id: &id, database: &database, collection: &name };
            let (index, Some(back), Some(original)) = (&index.0, &index.1, &original) else {
                return place.create(&index.0).await;
            };
            let specs = mongo_ops::mongo_list_index_specs_core(&state, &id, &database, &name).await?;
            let changed: Option<String> =
                mongo_script::call("indexChanged", &json!({ "specs": specs, "original": original }))?;
            match changed {
                Some(why) => Err(why),
                None => place.replace(original["name"].as_str().unwrap_or_default(), index, back).await,
            }
        })
    }
}
