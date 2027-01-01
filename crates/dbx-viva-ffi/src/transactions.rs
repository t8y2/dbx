//! What a query tab keeps on its server between two runs: the settings and temporary tables
//! of a connection of its own, and a transaction that the user ends.

use std::future::Future;

use dbx_core::connection::AppState;
use dbx_core::models::connection::DatabaseType;
use dbx_core::query::{
    self, ExecuteMultiResult, ManualTransactionExecutionOptions, QueryExecutionOptions,
    execute_in_manual_transaction_with_options, execute_multi_core, execute_multi_core_with_options_for_client_typed,
    is_manual_transaction_session_expired_error,
};
use dbx_core::query_cancel::RunningTaskMetadata;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::query::query_error;
use crate::session::{Session, Target};

/// Databases that tell whether a statement only read, so a transaction that did nothing else
/// has nothing to commit (`PROVEN_READ_ONLY_STICKY_TYPES` in databaseFeatureSupport.ts).
const KNOWS_READS: [DatabaseType; 8] = [
    DatabaseType::Oracle,
    DatabaseType::OceanbaseOracle,
    DatabaseType::Mysql,
    DatabaseType::Postgres,
    DatabaseType::Gaussdb,
    DatabaseType::OpenGauss,
    DatabaseType::Kingbase,
    DatabaseType::Dameng,
];

/// Where a statement of a tab runs, besides its database.
#[derive(Clone, Default, Deserialize)]
pub(crate) struct Place {
    /// The tab, which has a connection of its own. Without it any connection will do.
    #[serde(default)]
    client: Option<String>,
    /// Names the run for `query.cancel`.
    #[serde(default)]
    execution: Option<String>,
    /// Statements run in it and wait for its end.
    #[serde(default)]
    transaction: Option<Transaction>,
    /// MySQL leaves a transaction open that the SQL began.
    #[serde(default, rename = "keepOpen")]
    keep_open: bool,
    /// The statements after one that fails run too.
    #[serde(default, rename = "goOn")]
    go_on: bool,
}

/// A transaction that the user ends. It begins with the first statement.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub(crate) struct Transaction {
    #[serde(default)]
    id: Option<String>,
    /// It may have changed something.
    #[serde(default)]
    dirty: bool,
    /// The process of the PostgreSQL server that runs it.
    #[serde(default)]
    process: Option<i64>,
}

/// What there is to tell about the transactions of a tab after a run.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Aftermath {
    /// The transaction as it is now; without an ID it has ended.
    transaction: Option<Transaction>,
    /// The transaction was idle for too long, and its changes are lost.
    expired: bool,
    /// Whether one that the SQL began is open, when the server told.
    open: Option<bool>,
    /// One that the SQL left open was rolled back.
    rolled_back: bool,
    /// The same for a connection that never commits by itself.
    session_rolled_back: bool,
}

#[derive(Deserialize)]
pub(crate) struct TransactionEnd {
    id: String,
    commit: bool,
}

#[derive(Deserialize)]
pub(crate) struct Execution {
    execution: String,
}

#[derive(Deserialize)]
pub(crate) struct Client {
    #[serde(flatten)]
    target: Target,
    client: String,
}

impl Place {
    pub(crate) fn holds_transaction(&self) -> bool {
        self.transaction.is_some()
    }

    pub(crate) async fn execute(
        &self,
        state: &AppState,
        target: &Target,
        sql: &str,
        written: &str,
        mut options: QueryExecutionOptions,
    ) -> (Result<Vec<ExecuteMultiResult>, String>, Aftermath) {
        if let Some(transaction) = &self.transaction {
            return self.execute_in(transaction.clone(), state, target, sql, written, options.max_rows).await;
        }
        let task = self.execution.as_ref().map(|id| {
            let task = RunningTaskMetadata::query(&target.connection_id, &target.database, self.client.clone());
            state.running_queries.register_task(id.clone(), task)
        });
        options.client_session_id = self.client.clone();
        options.execution_id = self.execution.clone();
        options.preserve_explicit_transaction = self.keep_open;
        options.continue_on_error = self.go_on;
        let results = execute_multi_core_with_options_for_client_typed(
            state,
            &target.connection_id,
            &target.database,
            sql,
            target.schema.as_deref(),
            task.as_ref().map(|task| task.token()),
            options,
        )
        .await
        .map_err(query_error);
        let all = results.as_deref().unwrap_or_default();
        let aftermath = Aftermath {
            open: all.iter().find_map(|result| result.auto_commit_open_transaction),
            rolled_back: all.iter().any(|result| result.auto_commit_explicit_transaction_rolled_back),
            session_rolled_back: all.iter().any(|result| result.auto_commit_session_autocommit_rolled_back),
            ..Default::default()
        };
        (results, aftermath)
    }

    async fn execute_in(
        &self,
        mut transaction: Transaction,
        state: &AppState,
        target: &Target,
        sql: &str,
        written: &str,
        max_rows: Option<usize>,
    ) -> (Result<Vec<ExecuteMultiResult>, String>, Aftermath) {
        let database_type = state.configs.read().await.get(&target.connection_id).map(|config| config.db_type);
        loop {
            let begun = transaction.id.is_none();
            if begun {
                match begin(state, target, database_type).await {
                    Ok(new) => transaction = new,
                    Err(error) => {
                        return (Err(error), Aftermath { transaction: Some(transaction), ..Default::default() });
                    }
                }
            }
            let id = transaction.id.clone().unwrap_or_default();
            let options = ManualTransactionExecutionOptions {
                max_rows,
                classification_sql: Some(written.into()),
                execution_id: self.execution.clone(),
                preserve_partial_results: true,
                ..Default::default()
            };
            let run = execute_in_manual_transaction_with_options(
                state,
                &id,
                sql,
                &target.database,
                target.schema.as_deref(),
                options,
            );
            let results = match (&self.execution, transaction.process) {
                (Some(execution), Some(process)) => stoppable(state, target, execution, process, run).await,
                _ => run.await,
            };
            let expired =
                results.as_ref().err().is_some_and(|error| is_manual_transaction_session_expired_error(error));
            if expired && !transaction.dirty && !begun {
                transaction = Transaction::default(); // nothing is lost with it
                continue;
            }
            let lost = expired && transaction.dirty;
            let open = state.transaction_sessions.read().await.contains_key(&id);
            transaction.follow(open, results.as_deref().unwrap_or_default(), database_type);
            return (results, Aftermath { transaction: Some(transaction), expired: lost, ..Default::default() });
        }
    }
}

impl Transaction {
    /// Take in what its last statements did.
    fn follow(&mut self, open: bool, results: &[ExecuteMultiResult], database_type: Option<DatabaseType>) {
        if !open {
            *self = Transaction::default();
            return;
        }
        let knows = database_type.is_some_and(|database_type| KNOWS_READS.contains(&database_type));
        self.dirty |= !knows
            || results
                .iter()
                .any(|result| !result.manual_transaction_proven_read_only && !result.manual_transaction_no_statement);
    }
}

async fn begin(state: &AppState, target: &Target, database_type: Option<DatabaseType>) -> Result<Transaction, String> {
    let (connection, database) = (&target.connection_id, &target.database);
    let id = query::begin_manual_transaction(state, connection, database, target.schema.as_deref(), None).await?;
    let mut process = None;
    if database_type == Some(DatabaseType::Postgres) {
        let options = ManualTransactionExecutionOptions::default();
        let asked =
            execute_in_manual_transaction_with_options(state, &id, "SELECT pg_backend_pid()", database, None, options);
        // Without it the transaction works, but cannot be interrupted.
        process = asked.await.ok().and_then(|results| results.first()?.result.rows.first()?.first()?.as_i64());
    }
    Ok(Transaction { id: Some(id), dirty: false, process })
}

/// Interrupt `run` on a PostgreSQL server when `execution` is cancelled: the core does that
/// for the other databases.
async fn stoppable<T>(
    state: &AppState,
    target: &Target,
    execution: &str,
    process: i64,
    run: impl Future<Output = T>,
) -> T {
    let task = RunningTaskMetadata::query(&target.connection_id, &target.database, None);
    let task = state.running_queries.register_task(execution.into(), task);
    let token = task.token();
    tokio::pin!(run);
    tokio::select! {
        done = &mut run => return done,
        () = token.cancelled() => {}
    }
    let sql = format!("SELECT pg_cancel_backend({process})");
    // It ends by itself when this fails.
    let _ = execute_multi_core(state, &target.connection_id, &target.database, &sql, None, None).await;
    run.await
}

impl Session {
    /// Whether there was something to stop. The run itself tells how it ended.
    pub(crate) fn cancel_query(&self, request: Execution) -> Result<bool, String> {
        Ok(self.state.running_queries.cancel(&request.execution))
    }

    pub(crate) fn end_transaction(&self, end: TransactionEnd) -> Result<Value, String> {
        self.run(move |state| async move {
            if end.commit {
                query::commit_manual_transaction(&state, &end.id).await?;
            } else {
                query::rollback_manual_transaction(&state, &end.id).await?;
            }
            Ok(Value::Null)
        })
    }

    /// Close the connection of a tab that has closed or gone to another database.
    pub(crate) fn leave_client(&self, request: Client) -> Result<bool, String> {
        self.run(move |state| async move {
            let Client { target, client } = request;
            let database = Some(target.database.as_str()).filter(|database| !database.is_empty());
            state.close_client_session_pool(&target.connection_id, database, &client).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(read_only: bool) -> ExecuteMultiResult {
        let empty = serde_json::json!({"columns": [], "rows": [], "affected_rows": 0, "execution_time_ms": 0});
        ExecuteMultiResult {
            manual_transaction_proven_read_only: read_only,
            ..ExecuteMultiResult::from(serde_json::from_value::<dbx_core::db::QueryResult>(empty).unwrap())
        }
    }

    #[test]
    fn a_transaction_has_something_to_commit_once_it_wrote() {
        let started = Transaction { id: Some("t".into()), ..Default::default() };
        let after = |open, results: &[ExecuteMultiResult], database_type| {
            let mut transaction = started.clone();
            transaction.follow(open, results, Some(database_type));
            (transaction.id.is_some(), transaction.dirty)
        };
        assert_eq!(after(true, &[result(true)], DatabaseType::Postgres), (true, false));
        assert_eq!(after(true, &[result(true), result(false)], DatabaseType::Postgres), (true, true));
        // SQL Server does not tell what only read.
        assert_eq!(after(true, &[result(true)], DatabaseType::SqlServer), (true, true));
        assert_eq!(after(false, &[result(false)], DatabaseType::Postgres), (false, false));
    }
}
