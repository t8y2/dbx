//! Writing the drafts of a result grid to the database.

use dbx_core::connection::AppState;
use dbx_core::data_grid_sql::{
    DataGridSaveGuard, DataGridSavePreparation, DataGridSaveStatementOptions, prepare_data_grid_save_for_driver_profile,
};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::production_safety::is_production_database;
use dbx_core::query::{
    execute_blob_bound_statements, execute_multi_core, execute_statements_in_transaction,
    execute_statements_with_transaction_option,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::history::SaveRecord;
use crate::session::{Session, Target};

/// What the web client says when it cannot tell which rows a save without a primary
/// key would change (`KEYLESS_GUARD_UNVERIFIED_ERROR` in useDataGridEditor.ts).
const UNVERIFIED_ROWS: &str = "Cannot safely update or delete this row: the table has no primary key, and DBX could not check on the server whether the row can be targeted uniquely. Add a primary key or unique index before editing.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveRequest {
    #[serde(flatten)]
    target: Target,
    changes: DataGridSaveStatementOptions,
    /// The user has agreed to write to a production database.
    #[serde(default)]
    confirmed: bool,
}

/// The statements of a save, and what came of them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveReply {
    statements: Vec<String>,
    /// Nothing ran: the database is a production one and the user has to agree.
    needs_confirmation: bool,
    affected_rows: u64,
}

impl Session {
    /// The statements a save would run.
    pub(crate) fn preview_save(&self, request: SaveRequest) -> Result<SaveReply, String> {
        let prepared = self.run(move |state| async move { prepare(&connection(&state, &request).await?, request) })?;
        Ok(SaveReply { statements: prepared.statements, needs_confirmation: false, affected_rows: 0 })
    }

    pub(crate) fn save(&self, request: SaveRequest) -> Result<SaveReply, String> {
        self.run(move |state| async move {
            let connection = connection(&state, &request).await?;
            if connection.read_only && !state.write_unlock_windows.is_active(&connection.id).await {
                return Err("This connection is read-only.".into());
            }
            let (target, confirmed) = (request.target.clone(), request.confirmed);
            let changes = request.changes.clone();
            let prepared = prepare(&connection, request)?;
            let record = SaveRecord::new(&target, &changes, &prepared);
            let statements = prepared.statements;
            if statements.is_empty() {
                return Ok(SaveReply { statements, needs_confirmation: false, affected_rows: 0 });
            }
            let schema = prepared.execution_schema.as_deref();
            for guard in &prepared.keyless_guards {
                verify(&state, &target, schema, guard).await?;
            }
            if !confirmed && is_production_database(&connection, &target.database) {
                return Ok(SaveReply { statements, needs_confirmation: true, affected_rows: 0 });
            }
            // As useDataGridEditor.ts: several statements are one transaction, and one
            // statement needs none.
            let (id, database, several) = (&target.connection_id, &target.database, statements.len() > 1);
            let together = several && connection.db_type != DatabaseType::Salesforce; // which has no transactions
            let bound = &prepared.bound_statements;
            if connection.db_type == DatabaseType::InfluxDb {
                let deleted = crate::influx::delete(&state, &target, &statements).await;
                record.finish(&state, deleted.as_ref().map(|rows| *rows).map_err(Clone::clone)).await;
                return Ok(SaveReply { statements, needs_confirmation: false, affected_rows: deleted? });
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
            Ok(SaveReply { statements, needs_confirmation: false, affected_rows: result.affected_rows })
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
) -> Result<(), String> {
    let results = execute_multi_core(state, &target.connection_id, &target.database, &guard.sql, schema, None).await?;
    let matched = match results.first().and_then(|result| result.rows.first()).and_then(|row| row.first()) {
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
