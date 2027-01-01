//! Writing the drafts of a result grid to the database.

use dbx_core::connection::AppState;
use dbx_core::data_grid_sql::{
    DataGridSaveGuard, DataGridSavePreparation, DataGridSaveStatementOptions, prepare_data_grid_save_for_driver_profile,
};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::production_safety::is_production_database;
use dbx_core::query::{
    ExecuteMultiResult, execute_blob_bound_statements, execute_statements_in_transaction,
    execute_statements_with_transaction_option,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::history::SaveRecord;
use crate::query::statement_error;
use crate::session::{Session, Target};
use crate::transactions::{Aftermath, Place};

/// What the web client says when it cannot tell which rows a save without a primary
/// key would change (`KEYLESS_GUARD_UNVERIFIED_ERROR` in useDataGridEditor.ts).
const UNVERIFIED_ROWS: &str = "Cannot safely update or delete this row: the table has no primary key, and DBX could not check on the server whether the row can be targeted uniquely. Add a primary key or unique index before editing.";

fn affected(results: &[ExecuteMultiResult]) -> u64 {
    results.iter().map(|result| result.result.affected_rows).sum()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveRequest {
    #[serde(flatten)]
    target: Target,
    changes: DataGridSaveStatementOptions,
    /// The user has agreed to write to a production database.
    #[serde(default)]
    confirmed: bool,
    /// The tab, whose transaction the save belongs to.
    #[serde(flatten)]
    place: Place,
}

/// The statements of a save, and what came of them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReply {
    statements: Vec<String>,
    /// Nothing ran: the database is a production one and the user has to agree.
    needs_confirmation: bool,
    affected_rows: u64,
    /// Why it failed, when there is a transaction to tell about too.
    error: Option<String>,
    #[serde(flatten)]
    aftermath: Aftermath,
}

impl SaveReply {
    fn of(statements: Vec<String>) -> Self {
        Self { statements, needs_confirmation: false, affected_rows: 0, error: None, aftermath: Aftermath::default() }
    }
}

impl Session {
    /// The statements a save would run.
    pub(crate) fn preview_save(&self, request: SaveRequest) -> Result<SaveReply, String> {
        let prepared = self.run(move |state| async move { prepare(&connection(&state, &request).await?, request) })?;
        Ok(SaveReply::of(prepared.statements))
    }

    pub(crate) fn save(&self, request: SaveRequest) -> Result<SaveReply, String> {
        self.run(move |state| async move {
            let connection = connection(&state, &request).await?;
            if connection.read_only && !state.write_unlock_windows.is_active(&connection.id).await {
                return Err("This connection is read-only.".into());
            }
            let (target, confirmed, place) = (request.target.clone(), request.confirmed, request.place.clone());
            let changes = request.changes.clone();
            let prepared = prepare(&connection, request)?;
            let record = SaveRecord::new(&target, &changes, &prepared);
            let statements = prepared.statements;
            if statements.is_empty() {
                return Ok(SaveReply::of(statements));
            }
            // A transaction was begun with the schema of the result, and the core rolls it back
            // when SQL Server gets another one. The statements name the schema of their table.
            let schema = match place.holds_transaction() {
                true => target.schema.as_deref(),
                false => prepared.execution_schema.as_deref(),
            };
            for guard in &prepared.keyless_guards {
                verify(&state, &target, schema, guard, &place).await?;
            }
            if !confirmed && is_production_database(&connection, &target.database) {
                return Ok(SaveReply { needs_confirmation: true, ..SaveReply::of(statements) });
            }
            // As useDataGridEditor.ts: several statements are one transaction, and one
            // statement needs none.
            let (id, database, several) = (&target.connection_id, &target.database, statements.len() > 1);
            let together = several && connection.db_type != DatabaseType::Salesforce; // which has no transactions
            let bound = &prepared.bound_statements;
            if connection.db_type == DatabaseType::InfluxDb {
                let deleted = crate::influx::delete(&state, &target, &statements).await;
                record.finish(&state, deleted.as_ref().map(|rows| *rows).map_err(Clone::clone)).await;
                return Ok(SaveReply { affected_rows: deleted?, ..SaveReply::of(statements) });
            }
            if place.holds_transaction() {
                if !prepared.bound_statements.is_empty() {
                    return Err("Commit or roll back the transaction before saving BLOB values.".into());
                }
                let sql = statements.join(";\n");
                let (results, aftermath) = place.execute(&state, &target, &sql, &sql, Default::default()).await;
                let failed = |results: &Vec<ExecuteMultiResult>| {
                    results.iter().find(|result| result.execution_error).map(statement_error)
                };
                let saved = match results {
                    Ok(results) => failed(&results).map_or_else(|| Ok(affected(&results)), Err),
                    Err(error) => Err(error),
                };
                record.finish(&state, saved.clone()).await;
                let (affected_rows, error) = saved.map_or_else(|error| (0, Some(error)), |rows| (rows, None));
                return Ok(SaveReply { affected_rows, error, aftermath, ..SaveReply::of(statements) });
            }
            let result = if !bound.is_empty() {
                execute_blob_bound_statements(&state, id, database, &statements, bound, schema, together, None).await
            } else if together {
                execute_statements_in_transaction(&state, id, database, &statements, schema, None).await
            } else {
                execute_statements_with_transaction_option(&state, id, database, &statements, schema, false, None).await
            };
            record.finish(&state, result.as_ref().map(|result| result.affected_rows).map_err(Clone::clone)).await;
            let result = result?;
            Ok(SaveReply { affected_rows: result.affected_rows, ..SaveReply::of(statements) })
        })
    }
}

async fn connection(state: &AppState, request: &SaveRequest) -> Result<ConnectionConfig, String> {
    let id = &request.target.connection_id;
    state.configs.read().await.get(id).cloned().ok_or_else(|| format!("Unknown connection: {id}"))
}

fn prepare(connection: &ConnectionConfig, request: SaveRequest) -> Result<DataGridSavePreparation, String> {
    let mut changes = request.changes;
    if connection.db_type == DatabaseType::InfluxDb {
        let statements = crate::influx::delete_statements(connection, &changes)?;
        return Ok(DataGridSavePreparation {
            validation_error: None,
            statements,
            rollback_statements: Vec::new(),
            execution_schema: None,
            keyless_guards: Vec::new(),
            bound_statements: Vec::new(),
            rollback_guards: Vec::new(),
            rollback_bound_statements: Vec::new(),
            rollback_expected_affected_rows: None,
            rollback_unavailable_reason: None,
        });
    }
    changes.database_type = Some(connection.db_type);
    changes.server_version = crate::table::server_version(connection).map(Into::into);
    let prepared = prepare_data_grid_save_for_driver_profile(changes, connection.driver_profile.as_deref());
    match prepared.validation_error {
        Some(error) => Err(error),
        None => Ok(prepared),
    }
}

/// Without a primary key a change finds its row by all of its values. The server must
/// confirm that they find one row before it runs.
async fn verify(
    state: &AppState,
    target: &Target,
    schema: Option<&str>,
    guard: &DataGridSaveGuard,
    place: &Place,
) -> Result<(), String> {
    let target = Target { schema: schema.map(Into::into), ..target.clone() };
    let (results, _) = place.execute(state, &target, &guard.sql, &guard.sql, Default::default()).await;
    let results = results?;
    if let Some(failed) = results.iter().find(|result| result.execution_error) {
        return Err(statement_error(failed));
    }
    let matched = match results.first().and_then(|result| result.result.rows.first()).and_then(|row| row.first()) {
        Some(Value::Number(count)) => count.as_u64(),
        Some(Value::String(count)) => count.parse().ok(),
        _ => None,
    };
    match matched {
        None => Err(UNVERIFIED_ROWS.into()),
        Some(count) if count > u64::from(guard.max_matched_rows) => Err(guard.message.clone()),
        Some(count) if count < u64::from(guard.min_matched_rows) => {
            Err(guard.min_message.clone().unwrap_or_else(|| guard.message.clone()))
        }
        Some(_) => Ok(()),
    }
}
