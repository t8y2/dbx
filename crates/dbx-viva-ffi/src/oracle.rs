//! What the web client does with Oracle beyond the core, by its own code in
//! js/web-oracle.js: changing the foreign keys, the CHECK and UNIQUE constraints and the
//! triggers of a table, and its database links. It asks the catalogue of the server before
//! it writes a statement, and again before it runs it.

use dbx_core::db::{MetadataReadOptions, ObjectSourceKind};
use dbx_core::db_admin_sql::build_drop_object_sql;
use dbx_core::models::connection::ConnectionConfig;
use dbx_core::object_source_sql::{OracleTriggerSqlInput, prepare_oracle_trigger_sql};
use dbx_core::schema;
use dbx_core::table_structure_sql::{TableStructureSqlOptions, build_table_structure_change_sql_plan};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};
use std::sync::Arc;

use dbx_core::connection::AppState;

use crate::hosted::{Asked, Hosted};
use crate::session::{Session, Target, configured};
use crate::table_structure::{Draft, change_options};
use crate::tables::for_script;
use crate::tree::{ObjectRequest, query_schema_of};

const SOURCE: &str = include_str!("../js/web-oracle.js");
const STACK: usize = 6 << 20;

/// What is listed of a table, as only Oracle tells it.
#[derive(Deserialize)]
pub(crate) struct Read {
    #[serde(flatten)]
    object: ObjectRequest,
    /// `foreignKeys`, `constraints` or `triggerSources`.
    what: String,
}

/// A question about a connection that is about no table.
#[derive(Deserialize)]
pub(crate) struct Ask {
    #[serde(flatten)]
    target: Target,
    request: Map<String, Value>,
}

/// The changes of the foreign keys or of one constraint, with the drafts of the table.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Changes {
    draft: Draft,
    #[serde(default)]
    foreign_keys: Option<Value>,
    #[serde(default)]
    constraint: Option<Value>,
    /// All triggers of the drafts, with what the core's drafts do not keep of them.
    #[serde(default)]
    triggers: Option<Value>,
}

#[derive(Deserialize)]
pub(crate) struct Apply {
    #[serde(flatten)]
    object: ObjectRequest,
    /// `applyForeignKeys`, `applyConstraint` or `applyTriggers`.
    action: String,
    /// The plan the user has seen, and its statements.
    plan: Value,
    statements: Vec<String>,
    #[serde(default)]
    creating: bool,
}

impl Session {
    pub(crate) fn oracle_read(&self, read: Read) -> Result<Box<RawValue>, String> {
        let config = self.connection(&read.object.target.connection_id)?;
        let request =
            json!({"action": read.what, "target": table(&config, &read.object)?, "connection": for_script(&config)?});
        self.oracle_script(&config, request)
    }

    pub(crate) fn oracle_ask(&self, ask: Ask) -> Result<Box<RawValue>, String> {
        let config = self.connection(&ask.target.connection_id)?;
        let mut request = ask.request;
        let kind = serde_json::to_value(config.db_type).map_err(|error| error.to_string())?;
        request.insert(
            "target".into(),
            json!({"connectionId": ask.target.connection_id, "database": ask.target.database, "databaseType": kind}),
        );
        request.insert("connection".into(), for_script(&config)?);
        self.oracle_script(&config, request.into())
    }

    pub(crate) fn oracle_plan(&self, changes: Changes) -> Result<Box<RawValue>, String> {
        let Changes { draft, foreign_keys, constraint, triggers } = changes;
        let creating = draft.creating;
        let config = self.connection(&draft.object.target.connection_id)?;
        let target = table(&config, &draft.object)?;
        let mut options = serde_json::to_value(change_options(&config, draft)?).map_err(|error| error.to_string())?;
        // The keys of the drafts are the plain ones of the list, which the core takes for those
        // of another database.
        options["foreignKeys"] = json!([]);
        if let Some(triggers) = triggers {
            let connection = for_script(&config)?;
            let request = json!({
                "action": "planTriggers", "target": target, "options": options, "triggers": triggers,
                "creating": creating, "connection": connection,
            });
            return self.oracle_script(&config, request);
        }
        let request = match constraint {
            Some(change) => json!({"action": "planConstraint", "target": target, "options": options, "edit": change}),
            None => json!({
                "action": "planForeignKeys", "target": target, "options": options,
                "changes": foreign_keys.unwrap_or_default(), "creating": creating,
            }),
        };
        self.oracle_script(&config, request)
    }

    /// Run the statements of a plan. The user has answered the questions about them.
    pub(crate) fn oracle_apply(&self, apply: Apply) -> Result<Box<RawValue>, String> {
        let config = self.connection(&apply.object.target.connection_id)?;
        let timeout = config.query_timeout_secs;
        let request = json!({
            "action": apply.action, "plan": apply.plan, "statements": apply.statements,
            "creating": apply.creating, "timeoutSecs": timeout,
        });
        self.oracle_script(&config, request)
    }

    fn oracle_script(&self, config: &ConnectionConfig, request: Value) -> Result<Box<RawValue>, String> {
        let request = request.to_string();
        let work = || {
            let script = Hosted::load(SOURCE, "webOracle", STACK)?;
            self.wait(script.complete(request, async |asked| answer(&self.state, config, asked).await))
        };
        let reply = std::thread::scope(|scope| {
            let thread = std::thread::Builder::new().stack_size(2 * STACK).spawn_scoped(scope, work);
            thread.map_err(|error| error.to_string())?.join().map_err(|_| "The script stopped".to_string())?
        })?;
        RawValue::from_string(reply).map_err(|error| error.to_string())
    }
}

/// The table as the web client names it to its functions.
fn table(config: &ConnectionConfig, object: &ObjectRequest) -> Result<Value, String> {
    let kind = serde_json::to_value(config.db_type).map_err(|error| error.to_string())?;
    Ok(json!({
        "connectionId": object.target.connection_id,
        "database": object.target.database,
        "schema": query_schema_of(config, &object.target),
        "tableName": object.name,
        "databaseType": kind,
    }))
}

fn argument<T: DeserializeOwned>(asked: &Asked, index: usize) -> Result<T, String> {
    serde_json::from_value(asked.args.get(index).cloned().unwrap_or_default()).map_err(|error| error.to_string())
}

/// Answer what the script wants to know.
async fn answer(state: &Arc<AppState>, config: &ConnectionConfig, asked: &Asked) -> Result<Value, String> {
    let written = |value: Result<Value, serde_json::Error>| value.map_err(|error| error.to_string());
    match asked.method.as_str() {
        "prepareOracleTriggerSql" => {
            let input: OracleTriggerSqlInput = argument(asked, 0)?;
            written(serde_json::to_value(prepare_oracle_trigger_sql(input)?))
        }
        "buildDropObjectSql" => written(serde_json::to_value(build_drop_object_sql(argument(asked, 0)?))),
        "listTriggers" => {
            let options: MetadataReadOptions = argument(asked, 5).unwrap_or_default();
            let listed = schema::list_triggers_core_with_options(
                state,
                asked.text(0),
                asked.text(1),
                asked.text(2),
                asked.text(3),
                &options,
            )
            .await?;
            written(serde_json::to_value(listed))
        }
        "getObjectSource" => {
            let kind: ObjectSourceKind = argument(asked, 4)?;
            let options: MetadataReadOptions = argument(asked, 7).unwrap_or_default();
            let source = schema::get_object_source_core_with_options(
                state,
                asked.text(0),
                asked.text(1),
                asked.text(2),
                asked.text(3),
                kind,
                None,
                None,
                &options,
            )
            .await?;
            written(serde_json::to_value(source))
        }
        "buildTableStructureChangeSql" => {
            let options = asked.args.first().cloned().unwrap_or_default();
            let options: TableStructureSqlOptions =
                serde_json::from_value(options).map_err(|error| error.to_string())?;
            written(serde_json::to_value(build_table_structure_change_sql_plan(options, None)))
        }
        "listConstraints" => {
            // Not every question names the table of `configured`, so it connects first.
            configured(state, asked.text(0)).await?;
            let listed =
                schema::list_constraints_core(state, asked.text(0), asked.text(1), asked.text(2), asked.text(3))
                    .await?;
            written(serde_json::to_value(listed))
        }
        _ => crate::tables::answer(state, config, asked).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header: Vec<_> = SOURCE.lines().map_while(|line| line.strip_prefix("// ")).collect();
        let [_, hash, sources @ ..] = header.as_slice() else { panic!("the script has no header") };
        let mut found = Sha256::new();
        for source in sources {
            found.update(std::fs::read(root.join(source)).unwrap());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(
            *hash, found,
            "The web client's Oracle code has changed: run crates/dbx-viva-ffi/js/build-oracle.mjs"
        );
    }
}
