use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

/// How long a [`RegisteredQuery::detach`]ed registration stays reachable for
/// an explicit cancel before it is automatically reclaimed. Bounds the
/// resource this leaves behind (pool-activity accounting, and — while it
/// exists — any KILL-QUERY-style interrupt) to a single session's worth of
/// recently-timed-out operations, rather than leaking indefinitely.
const DETACHED_REGISTRATION_GRACE_PERIOD: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RunningQueryDiagnostics {
    pub active_execution_ids: Vec<String>,
    pub active_by_connection: HashMap<String, usize>,
    pub interrupt_registrations: usize,
}

type InterruptFn = Box<dyn Fn() + Send + 'static>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum RunningTaskKind {
    Query,
    Count,
    Explain,
    Export,
    #[default]
    Unknown,
}

#[derive(Clone, Debug, Default)]
pub struct RunningTaskMetadata {
    pub kind: RunningTaskKind,
    pub connection_id: Option<String>,
    pub database: Option<String>,
    pub client_session_id: Option<String>,
    pub owner_scope: Option<String>,
}

impl RunningTaskMetadata {
    pub fn query(
        connection_id: impl Into<String>,
        database: impl Into<String>,
        client_session_id: Option<String>,
    ) -> Self {
        let kind = task_kind_from_client_session_id(client_session_id.as_deref());
        let owner_scope = client_session_id.as_deref().and_then(owner_scope_from_client_session_id);
        Self {
            kind,
            connection_id: Some(connection_id.into()),
            database: Some(database.into()),
            client_session_id,
            owner_scope,
        }
    }

    pub fn with_owner_scope(mut self, owner_scope: impl Into<String>) -> Self {
        self.owner_scope = Some(owner_scope.into());
        self
    }
}

enum MySqlStop {
    Kill(crate::db::mysql::Reservation),
    Disconnect(tokio::sync::oneshot::Sender<()>),
}

struct MySqlTarget {
    generation: u64,
    control: crate::db::mysql::MySqlControl,
    stop: Option<tokio::sync::oneshot::Sender<MySqlStop>>,
    prompted: bool,
}

/// The owner of a single wire request also owns its cancellation. Never send a
/// delayed KILL from a detached task after the session has been lent again.
pub(crate) struct MySqlStatement {
    queries: RunningQueries,
    execution_id: String,
    generation: u64,
    connection_id: u32,
    control: crate::db::mysql::MySqlControl,
    token: CancellationToken,
    timeout: Duration,
    stop: tokio::sync::oneshot::Receiver<MySqlStop>,
}

impl MySqlStatement {
    pub(crate) async fn run<T>(
        statement: Option<Self>,
        disconnected: &mut bool,
        execute: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let Some(mut statement) = statement else { return execute.await };
        tokio::pin!(execute);
        tokio::select! {
            biased;
            // The result wins if it was ready when a delayed confirmation arrived.
            result = &mut execute => result,
            Ok(stop) = &mut statement.stop => match stop {
                MySqlStop::Disconnect(accepted) => {
                    *disconnected = true;
                    let _ = accepted.send(());
                    statement.token.cancel();
                    Err(crate::query::MYSQL_DISCONNECTED.into())
                }
                MySqlStop::Kill(permit) => {
                    let id = statement.connection_id;
                    // Keep the original connection checked out until the control
                    // connection has finished, including its disconnect.
                    let result = statement.control.kill_reserved(permit,id,statement.timeout).await;
                    if let Err(error) = result {
                        log::warn!("Failed to cancel MySQL query {id}: {error}");
                    }
                    // Drain the server response before allowing the next statement.
                    let result = execute.await;
                    statement.token.cancel();
                    result
                }
            },
        }
    }
}

impl Drop for MySqlStatement {
    fn drop(&mut self) {
        let mut inner = self.queries.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(task) = inner.get_mut(&self.execution_id) {
            if task.mysql.as_ref().is_some_and(|target| target.generation == self.generation) {
                task.mysql = None;
            }
        }
    }
}

struct RunningTask {
    registration_id: u64,
    token: CancellationToken,
    completion: watch::Sender<bool>,
    remember_completion: bool,
    metadata: RunningTaskMetadata,
    pool_key: Option<String>,
    interrupt: Option<InterruptFn>,
    mysql: Option<MySqlTarget>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancellationWaitResult {
    pub requested: bool,
    pub terminal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database_terminal: Option<bool>,
}

pub async fn observe_type_execution(
    storage: &crate::storage::Storage,
    running: &RunningQueries,
    binding: &crate::storage::TypeExecutionBinding,
    timeout: Duration,
) -> Result<CancellationWaitResult, String> {
    let mut terminal = storage.type_execution_terminal(binding).await?;
    if terminal == Some(false) {
        // The in-memory ID can be reused by ordinary callers; only the bound
        // durable receipt can prove this TYPE statement reached a terminal state.
        running.wait_for_completion(&binding.execution_id, timeout).await;
        terminal = storage.type_execution_terminal(binding).await?;
    }
    Ok(CancellationWaitResult {
        requested: false,
        terminal: terminal == Some(true),
        database_terminal: Some(terminal == Some(true)),
    })
}

pub async fn finish_conditional_update<T>(
    registered: RegisteredQuery,
    storage: &crate::storage::Storage,
    binding: Option<&crate::storage::TypeExecutionBinding>,
    result: Result<T, crate::query::QueryExecutionError>,
) -> Result<T, crate::backend_error::BackendError> {
    let terminal = registered.finish_with_database_result(&result);
    if let Some(binding) = binding {
        if terminal {
            storage.finish_type_execution(binding).await.map_err(|error| {
                crate::backend_error::BackendError::from_legacy_backend(&format!(
                    "TYPE terminal receipt was not saved: {error}. Keep the recovery plan; do not replay."
                ))
            })?;
        } else {
            // Legacy SQL envelopes can look like acknowledged SQL rejections to
            // the frontend. An unproven TYPE result must remain unknown there too.
            return result.map_err(|error| crate::backend_error::BackendError::from_legacy_backend(&error.to_string()));
        }
    }
    result.map_err(crate::query::QueryExecutionError::into_backend_error)
}

#[derive(Clone, Default)]
pub struct RunningQueries {
    // Interrupt closures live inside `RunningTask` rather than a second map
    // so that a task's presence and its interrupt handle always change
    // together under one lock acquisition. Splitting them across two
    // mutexes previously left a window where `cancel()` could remove the
    // task while a driver's `register_interrupt()` — running concurrently,
    // before its interrupt handle was ready — inserted a closure keyed to
    // an execution id nothing would ever look at again, leaking it forever.
    inner: Arc<Mutex<HashMap<String, RunningTask>>>,
    completed: Arc<Mutex<HashMap<String, (std::time::Instant, bool)>>>,
    next_registration_id: Arc<AtomicU64>,
}

impl RunningQueries {
    pub fn register(&self, execution_id: String) -> RegisteredQuery {
        self.register_task(execution_id, RunningTaskMetadata::default())
    }

    pub fn register_task(&self, execution_id: String, metadata: RunningTaskMetadata) -> RegisteredQuery {
        self.register_task_with_completion_tracking(execution_id, metadata, false)
    }

    /// Register an operation whose terminal state may need to be confirmed
    /// after the caller has already observed a timeout.
    pub fn register_task_for_terminal_confirmation(
        &self,
        execution_id: String,
        metadata: RunningTaskMetadata,
    ) -> RegisteredQuery {
        self.register_task_with_completion_tracking(execution_id, metadata, true)
    }

    fn register_task_with_completion_tracking(
        &self,
        execution_id: String,
        metadata: RunningTaskMetadata,
        remember_completion: bool,
    ) -> RegisteredQuery {
        self.register_task_with_token(execution_id, metadata, remember_completion, CancellationToken::new())
    }

    /// Bind a controlled write to its original connection lifecycle. Cancelling
    /// this child must never cancel other users of the connection's parent token.
    pub fn register_task_for_terminal_confirmation_with_parent(
        &self,
        execution_id: String,
        metadata: RunningTaskMetadata,
        parent: &CancellationToken,
    ) -> RegisteredQuery {
        self.register_task_with_token(execution_id, metadata, true, parent.child_token())
    }

    fn register_task_with_token(
        &self,
        execution_id: String,
        metadata: RunningTaskMetadata,
        remember_completion: bool,
        token: CancellationToken,
    ) -> RegisteredQuery {
        let registration_id = self.next_registration_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (completion, _) = watch::channel(false);
        let previous = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let mut completed = self.completed.lock().unwrap_or_else(|e| e.into_inner());
            completed.retain(|_, (completed_at, _)| completed_at.elapsed() < DETACHED_REGISTRATION_GRACE_PERIOD);
            completed.remove(&execution_id);
            inner.insert(
                execution_id.clone(),
                RunningTask {
                    registration_id,
                    token: token.clone(),
                    completion,
                    remember_completion,
                    metadata,
                    pool_key: None,
                    interrupt: None,
                    mysql: None,
                },
            )
        };
        if let Some(mut previous) = previous {
            previous.token.cancel();
            previous.completion.send_replace(true);
            if let Some(interrupt) = previous.interrupt.take() {
                interrupt();
            }
        }

        RegisteredQuery {
            execution_id,
            registration_id,
            token,
            running_queries: self.clone(),
            detached: false,
            database_terminal: false,
        }
    }

    fn completed_execution_result(&self, execution_id: &str) -> CancellationWaitResult {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.contains_key(execution_id) {
            return CancellationWaitResult { requested: false, terminal: false, database_terminal: Some(false) };
        }
        let mut completed = self.completed.lock().unwrap_or_else(|e| e.into_inner());
        completed.retain(|_, (completed_at, _)| completed_at.elapsed() < DETACHED_REGISTRATION_GRACE_PERIOD);
        CancellationWaitResult {
            requested: false,
            terminal: completed.contains_key(execution_id),
            database_terminal: Some(completed.get(execution_id).is_some_and(|(_, proven)| *proven)),
        }
    }

    /// Wait without cancelling. Missing or expired registrations prove nothing.
    pub async fn wait_for_completion(&self, execution_id: &str, timeout: Duration) -> CancellationWaitResult {
        let completion = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.get(execution_id).map(|task| task.completion.subscribe())
        };
        if let Some(mut completion) = completion {
            let _ = tokio::time::timeout(timeout, async {
                while !*completion.borrow() {
                    if completion.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
        }
        self.completed_execution_result(execution_id)
    }

    /// Hands over the driver-specific interrupt handle (e.g. a MySQL
    /// `KILL QUERY` or a DuckDB worker cancel) once it becomes available,
    /// which is necessarily *after* the task itself was registered.
    ///
    /// If a `cancel()` already ran for this execution id by the time this
    /// arrives, the task is already gone and nothing will ever call
    /// `cancel()` again for it — so the interrupt runs immediately instead
    /// of being stored, which would otherwise leak it forever (nothing ever
    /// visits an interrupt for a task that no longer exists).
    pub fn register_interrupt(&self, execution_id: &str, interrupt: impl Fn() + Send + 'static) {
        let mut interrupt = Some(Box::new(interrupt) as InterruptFn);
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(task) = inner.get_mut(execution_id) {
                if !task.token.is_cancelled() {
                    task.interrupt = interrupt.take();
                    return;
                }
            }
        }
        interrupt.expect("interrupt must remain available for a cancelled or missing task")();
    }

    pub(crate) fn mysql_statement(
        &self,
        execution_id: Option<&str>,
        conn: &crate::db::mysql::MySqlConn,
        timeout: Duration,
    ) -> Option<MySqlStatement> {
        let execution_id = execution_id?;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let task = inner.get_mut(execution_id)?;
        if task.token.is_cancelled() {
            return None;
        }
        let generation = self.next_registration_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (send, stop) = tokio::sync::oneshot::channel();
        let control = conn.control();
        task.mysql = Some(MySqlTarget { generation, control: control.clone(), stop: Some(send), prompted: false });
        let statement = MySqlStatement {
            queries: self.clone(),
            execution_id: execution_id.to_string(),
            generation,
            connection_id: conn.id(),
            control,
            timeout,
            token: task.token.clone(),
            stop,
        };
        Some(statement)
    }

    pub fn cancel(&self, execution_id: &str) -> bool {
        self.request_cancel(execution_id, false).unwrap_or(false)
    }

    pub async fn cancel_for_user(&self, execution_id: &str, confirmation: Option<&str>) -> Result<bool, String> {
        let Some(confirmation) = confirmation else { return self.request_cancel(execution_id, true) };
        let (accepted, receipt) = tokio::sync::oneshot::channel();
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(target) = inner.get_mut(execution_id).and_then(|task| task.mysql.as_mut()) else {
                return Ok(false);
            };
            if !target.prompted || target.generation.to_string() != confirmation {
                return Ok(false);
            }
            let Some(sender) = target.stop.take() else { return Ok(false) };
            if sender.send(MySqlStop::Disconnect(accepted)).is_err() {
                return Ok(false);
            }
        }
        // A result can race the send above. Only the owner can acknowledge
        // that this request actually won the race against normal completion.
        Ok(receipt.await.is_ok())
    }

    fn request_cancel(&self, execution_id: &str, interactive: bool) -> Result<bool, String> {
        let (interrupt, completed_task) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(task) = inner.get_mut(execution_id) else {
                return Ok(false);
            };
            // Reserve before signalling cancellation. Until a decision arrives
            // the reader, result callbacks and transaction must stay intact.
            if let Some(target) = &mut task.mysql {
                if target.stop.is_none() {
                    return Ok(false);
                }
                match target.control.reserve() {
                    Ok(permit) => {
                        return Ok(target
                            .stop
                            .take()
                            .is_some_and(|sender| sender.send(MySqlStop::Kill(permit)).is_ok()))
                    }
                    Err(_) if interactive => {
                        target.prompted = true;
                        return Err(format!("MYSQL_DISCONNECT_REQUIRED:{}", target.generation));
                    }
                    Err(_) => {}
                }
            }
            task.token.cancel();
            if task.remember_completion {
                (task.interrupt.take(), None)
            } else {
                let mut task = inner.remove(execution_id).expect("registered task must still exist");
                (task.interrupt.take(), Some(task))
            }
        };
        if let Some(interrupt) = interrupt {
            interrupt();
        }
        if let Some(task) = completed_task {
            task.completion.send_replace(true);
        }
        Ok(true)
    }

    /// A cancellation signal is not a terminal execution result. Wait for the
    /// owning task to finish before reporting that callers may reconcile data.
    pub async fn cancel_and_wait(&self, execution_id: &str, timeout: Duration) -> CancellationWaitResult {
        let Some(mut completion) = ({
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.get(execution_id).map(|task| task.completion.subscribe())
        }) else {
            return self.completed_execution_result(execution_id);
        };
        if !self.cancel(execution_id) {
            return self.completed_execution_result(execution_id);
        }

        let terminal = tokio::time::timeout(timeout, async {
            loop {
                if *completion.borrow() {
                    return;
                }
                if completion.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .is_ok();
        CancellationWaitResult {
            requested: true,
            terminal,
            database_terminal: self.completed_execution_result(execution_id).database_terminal,
        }
    }

    pub fn cancel_connection(&self, connection_id: &str) -> usize {
        self.cancel_matching(|task| task.metadata.connection_id.as_deref() == Some(connection_id))
    }

    pub fn cancel_client_session(&self, client_session_id: &str) -> usize {
        self.cancel_matching(|task| task.metadata.client_session_id.as_deref() == Some(client_session_id))
    }

    pub fn cancel_owner_scope(&self, owner_scope: &str) -> usize {
        self.cancel_matching(|task| task.metadata.owner_scope.as_deref() == Some(owner_scope))
    }

    pub fn cancel_all(&self) -> usize {
        self.cancel_matching(|_| true)
    }

    pub fn diagnostics(&self) -> RunningQueryDiagnostics {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut active_execution_ids = inner.keys().cloned().collect::<Vec<_>>();
        active_execution_ids.sort();
        let mut active_by_connection = HashMap::new();
        let mut interrupt_registrations = 0;
        for task in inner.values() {
            if let Some(connection_id) = &task.metadata.connection_id {
                *active_by_connection.entry(connection_id.clone()).or_insert(0) += 1;
            }
            if task.interrupt.is_some() || task.mysql.is_some() {
                interrupt_registrations += 1;
            }
        }
        RunningQueryDiagnostics { active_execution_ids, active_by_connection, interrupt_registrations }
    }

    fn cancel_matching(&self, predicate: impl Fn(&RunningTask) -> bool) -> usize {
        let execution_ids: Vec<String> = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(_, task)| predicate(task))
            .map(|(execution_id, _)| execution_id.clone())
            .collect();
        execution_ids.iter().filter(|execution_id| self.cancel(execution_id)).count()
    }

    pub fn set_pool_key(&self, execution_id: &str, pool_key: impl Into<String>) {
        if let Some(task) = self.inner.lock().unwrap_or_else(|e| e.into_inner()).get_mut(execution_id) {
            task.pool_key = Some(pool_key.into());
        }
    }

    pub fn is_pool_active(&self, pool_key: &str) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).values().any(|task| {
            let _kind = task.metadata.kind;
            task.pool_key.as_deref() == Some(pool_key)
        })
    }

    #[cfg(test)]
    pub fn has(&self, execution_id: &str) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).contains_key(execution_id)
    }

    #[cfg(test)]
    pub fn task_kind(&self, execution_id: &str) -> Option<RunningTaskKind> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).get(execution_id).map(|task| task.metadata.kind)
    }

    #[cfg(test)]
    pub fn registration_counts(&self) -> (usize, usize) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let tasks = inner.len();
        let interrupts = inner.values().filter(|task| task.interrupt.is_some() || task.mysql.is_some()).count();
        (tasks, interrupts)
    }

    fn remove(&self, execution_id: &str, registration_id: u64, database_terminal: bool) {
        let removed = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let should_remove = inner.get(execution_id).is_some_and(|task| task.registration_id == registration_id);
            if !should_remove {
                return;
            }
            if inner.get(execution_id).is_some_and(|task| task.remember_completion) {
                self.completed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(execution_id.to_string(), (std::time::Instant::now(), database_terminal));
            }
            inner.remove(execution_id)
        };
        if let Some(task) = removed {
            task.completion.send_replace(true);
        }
    }
}

fn task_kind_from_client_session_id(client_session_id: Option<&str>) -> RunningTaskKind {
    let Some(session_id) = client_session_id else {
        return RunningTaskKind::Query;
    };
    let session_id = session_id.trim().to_ascii_lowercase();
    if session_id.ends_with(":count") {
        RunningTaskKind::Count
    } else if session_id.ends_with(":explain") {
        RunningTaskKind::Explain
    } else if session_id.ends_with(":export") {
        RunningTaskKind::Export
    } else {
        RunningTaskKind::Query
    }
}

fn owner_scope_from_client_session_id(client_session_id: &str) -> Option<String> {
    let owner = client_session_id.trim().split(':').next()?.trim();
    (!owner.is_empty()).then(|| owner.to_string())
}

pub struct RegisteredQuery {
    execution_id: String,
    registration_id: u64,
    token: CancellationToken,
    running_queries: RunningQueries,
    detached: bool,
    database_terminal: bool,
}

impl RegisteredQuery {
    pub fn token(&self) -> CancellationToken {
        self.token.clone()
    }

    /// Task cleanup alone does not prove a database request has stopped.
    pub fn finish_with_database_result<T>(mut self, result: &Result<T, crate::query::QueryExecutionError>) -> bool {
        use crate::db::agent_driver::{AgentCallError, AgentErrorCategory, AgentErrorStage, AgentOperationOutcome};
        use crate::query::QueryExecutionError;
        self.database_terminal = match result {
            Ok(_) => true,
            Err(QueryExecutionError::Agent(AgentCallError::Structured { context, .. })) => {
                context.operation_outcome == AgentOperationOutcome::NotStarted
                    || (context.category == AgentErrorCategory::Sql && context.stage == AgentErrorStage::Execute)
            }
            Err(QueryExecutionError::Canceled { operation_outcome: AgentOperationOutcome::NotStarted, .. }) => true,
            _ => false,
        };
        self.database_terminal
    }

    /// Consumes the guard without immediately removing its `RunningQueries`
    /// entry.
    ///
    /// Used when a caller is giving up on *waiting* for a query (e.g. a
    /// client-observed timeout) but the statement may still be executing
    /// server-side: the registration — and any KILL-QUERY-style interrupt
    /// registered against it — must stay reachable so a later explicit
    /// `cancel()` can still reach it, instead of losing that capability the
    /// instant the caller stops awaiting the result. The entry is still
    /// reclaimed automatically after [`DETACHED_REGISTRATION_GRACE_PERIOD`]
    /// so it does not leak forever if nobody ever revisits it.
    pub fn detach(mut self) {
        self.detached = true;
        let running_queries = self.running_queries.clone();
        let execution_id = self.execution_id.clone();
        let registration_id = self.registration_id;
        tokio::spawn(async move {
            tokio::time::sleep(DETACHED_REGISTRATION_GRACE_PERIOD).await;
            running_queries.remove(&execution_id, registration_id, false);
        });
    }

    /// Detaches on a client-observed timeout (server-side execution may
    /// still be running and reachable for a later explicit cancel);
    /// otherwise drops normally. Centralizes the branch duplicated across
    /// every HTTP/Tauri query-execution entry point.
    pub fn finish<T>(self, result: &Result<T, crate::query::QueryExecutionError>) {
        self.finish_with_late_cancel(result, true);
    }

    /// Finishes a registration while preserving timed-out work only when the
    /// caller has an execution id it can use for a later explicit cancel.
    pub fn finish_with_late_cancel<T>(
        self,
        result: &Result<T, crate::query::QueryExecutionError>,
        keep_timeout_reachable: bool,
    ) {
        if keep_timeout_reachable && matches!(result, Err(crate::query::QueryExecutionError::Timeout(_))) {
            self.detach();
        }
        // else: falls out of scope here and Drop removes the registration.
    }
}

impl Drop for RegisteredQuery {
    fn drop(&mut self) {
        if !self.detached {
            self.running_queries.remove(&self.execution_id, self.registration_id, self.database_terminal);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{RunningQueries, RunningTaskKind, RunningTaskMetadata, DETACHED_REGISTRATION_GRACE_PERIOD};
    use std::time::{Duration, Instant};
    use tokio_util::sync::CancellationToken;

    #[tokio::test(start_paused = true)]
    async fn wait_only_does_not_cancel_and_requires_a_real_database_result() {
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("type-step".to_string(), Default::default());
        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = interrupted.clone();
        running.register_interrupt("type-step", move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        let pending = running.wait_for_completion("type-step", Duration::from_millis(1)).await;
        assert!(!pending.requested && !pending.terminal);
        assert_eq!(pending.database_terminal, Some(false));
        assert!(!registered.token().is_cancelled());
        assert!(!interrupted.load(std::sync::atomic::Ordering::SeqCst));
        registered.finish_with_database_result(&Ok::<_, crate::query::QueryExecutionError>(()));
        let completed = running.wait_for_completion("type-step", Duration::from_secs(1)).await;
        assert!(!completed.requested && completed.terminal);
        assert_eq!(completed.database_terminal, Some(true));
    }

    #[tokio::test]
    async fn missing_expired_and_unproven_completion_do_not_claim_database_terminal() {
        let running = RunningQueries::default();
        let missing = running.wait_for_completion("missing", Duration::ZERO).await;
        assert!(!missing.terminal);
        assert_eq!(missing.database_terminal, Some(false));
        let registered = running.register_task_for_terminal_confirmation("unknown".to_string(), Default::default());
        drop(registered);
        let unknown = running.wait_for_completion("unknown", Duration::ZERO).await;
        assert!(unknown.terminal);
        assert_eq!(unknown.database_terminal, Some(false));
        running
            .completed
            .lock()
            .unwrap()
            .insert("expired".to_string(), (Instant::now() - DETACHED_REGISTRATION_GRACE_PERIOD, true));
        let expired = running.wait_for_completion("expired", Duration::ZERO).await;
        assert!(!expired.terminal);
        assert_eq!(expired.database_terminal, Some(false));
    }

    #[tokio::test]
    async fn transport_timeout_and_legacy_errors_do_not_prove_database_completion() {
        use crate::db::agent_driver::{AgentCallError, AgentErrorStage, AgentOperationOutcome};
        use crate::query::QueryExecutionError;
        for error in [
            QueryExecutionError::Agent(AgentCallError::Transport { message: "Lost RPC response".to_string() }),
            QueryExecutionError::Timeout("Timed out".to_string()),
            QueryExecutionError::Legacy("Unclassified error".to_string()),
            QueryExecutionError::Canceled {
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
            },
        ] {
            let running = RunningQueries::default();
            let registered = running.register_task_for_terminal_confirmation("step".to_string(), Default::default());
            registered.finish_with_database_result::<()>(&Err(error));
            let completed = running.wait_for_completion("step", Duration::ZERO).await;
            assert!(completed.terminal);
            assert_eq!(completed.database_terminal, Some(false));
        }
    }

    #[tokio::test]
    async fn typed_database_rejection_is_terminal_but_not_an_execution_success() {
        use crate::db::agent_driver::{AgentCallError, AgentErrorContext};
        let context: AgentErrorContext = serde_json::from_value(serde_json::json!({
            "contractVersion": 1, "category": "sql", "retryable": false,
            "sessionDisposition": "keep", "stage": "execute", "operationOutcome": "unknown"
        }))
        .unwrap();
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("rejected".to_string(), Default::default());
        registered.finish_with_database_result::<()>(&Err(crate::query::QueryExecutionError::Agent(
            AgentCallError::Structured { rpc_code: -32001, message: "Rejected by database".to_string(), context },
        )));
        assert_eq!(running.wait_for_completion("rejected", Duration::ZERO).await.database_terminal, Some(true));
    }

    #[test]
    fn cancel_marks_registered_query_as_cancelled() {
        let running = RunningQueries::default();
        let registered = running.register("exec-1".to_string());

        assert!(running.cancel("exec-1"));
        assert!(registered.token().is_cancelled());
    }

    #[test]
    fn cancel_invokes_registered_interrupt() {
        let running = RunningQueries::default();
        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = interrupted.clone();
        let _registered = running.register("exec-1".to_string());
        running.register_interrupt("exec-1", move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        assert!(running.cancel("exec-1"));
        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn dropping_registration_removes_running_query() {
        let running = RunningQueries::default();
        let registered = running.register("exec-1".to_string());

        assert!(running.has("exec-1"));
        drop(registered);

        assert!(!running.has("exec-1"));
    }

    #[test]
    fn connection_lifecycle_cancels_only_its_registered_children() {
        let running = RunningQueries::default();
        let parent = CancellationToken::new();
        let first =
            running.register_task_for_terminal_confirmation_with_parent("first".into(), Default::default(), &parent);
        running.cancel("first");
        assert!(first.token().is_cancelled());
        assert!(!parent.is_cancelled());
        let second =
            running.register_task_for_terminal_confirmation_with_parent("second".into(), Default::default(), &parent);
        parent.cancel();
        assert!(second.token().is_cancelled());
    }

    #[tokio::test(start_paused = true)]
    async fn detached_registration_survives_and_stays_cancellable() {
        let running = RunningQueries::default();
        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = interrupted.clone();
        let registered = running.register("exec-timeout".to_string());
        running.set_pool_key("exec-timeout", "pool-1");
        running.register_interrupt("exec-timeout", move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        // Simulate the Tauri command giving up on waiting (client-observed
        // timeout) while the statement may still be running server-side.
        registered.detach();
        assert!(running.has("exec-timeout"));
        assert!(running.is_pool_active("pool-1"));

        // A later explicit cancel must still reach the (still registered)
        // KILL-QUERY-style interrupt.
        assert!(running.cancel("exec-timeout"));
        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));

        // Cancelling a detached, timed-out query must free it immediately —
        // not after the 30-minute detach grace period.
        assert!(!running.has("exec-timeout"));
        assert!(!running.is_pool_active("pool-1"));
    }

    #[tokio::test(start_paused = true)]
    async fn detached_registration_is_reclaimed_after_the_grace_period() {
        let running = RunningQueries::default();
        let registered = running.register("exec-timeout".to_string());

        registered.detach();
        assert!(running.has("exec-timeout"));

        // Let the spawned cleanup task reach its `sleep().await` and
        // register its timer before we fast-forward the clock, then let it
        // run to completion afterward.
        tokio::task::yield_now().await;
        tokio::time::advance(DETACHED_REGISTRATION_GRACE_PERIOD + Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;

        assert!(!running.has("exec-timeout"));
    }

    #[tokio::test(start_paused = true)]
    async fn finish_detaches_on_timeout_and_drops_otherwise() {
        let running = RunningQueries::default();

        let registered = running.register("exec-timeout".to_string());
        registered.finish(&Result::<(), _>::Err(crate::query::QueryExecutionError::Timeout("t".into())));
        assert!(running.has("exec-timeout"));

        let registered = running.register("exec-ok".to_string());
        registered.finish(&Result::<(), _>::Ok(()));
        assert!(!running.has("exec-ok"));
    }

    #[tokio::test(start_paused = true)]
    async fn finish_only_keeps_timed_out_registration_when_late_cancel_is_reachable() {
        let running = RunningQueries::default();
        let timeout = Result::<(), _>::Err(crate::query::QueryExecutionError::Timeout("t".into()));

        let registered = running.register("exec-internal".to_string());
        registered.finish_with_late_cancel(&timeout, false);
        assert!(!running.has("exec-internal"));

        let registered = running.register("exec-client".to_string());
        registered.finish_with_late_cancel(&timeout, true);
        assert!(running.has("exec-client"));
        assert!(running.cancel("exec-client"));
    }

    #[tokio::test]
    async fn cancel_and_wait_requires_the_execution_guard_to_finish() {
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("exec-1".to_string(), Default::default());
        let waiting = {
            let running = running.clone();
            tokio::spawn(async move { running.cancel_and_wait("exec-1", Duration::from_secs(1)).await })
        };

        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        drop(registered);

        let result = waiting.await.unwrap();
        assert!(result.requested);
        assert!(result.terminal);
    }

    #[tokio::test]
    async fn cancel_and_wait_recognizes_a_recently_completed_execution() {
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("exec-1".to_string(), Default::default());
        drop(registered);

        let result = running.cancel_and_wait("exec-1", Duration::from_secs(1)).await;
        assert!(!result.requested);
        assert!(result.terminal);
    }

    #[tokio::test]
    async fn terminal_completion_is_available_after_cancel_wait_times_out() {
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("exec-1".to_string(), Default::default());

        let first = running.cancel_and_wait("exec-1", Duration::from_millis(1)).await;
        assert!(first.requested);
        assert!(!first.terminal);

        drop(registered);
        let later = running.cancel_and_wait("exec-1", Duration::from_secs(1)).await;
        assert!(!later.requested);
        assert!(later.terminal);
    }

    #[tokio::test]
    async fn stale_terminal_completion_is_reclaimed() {
        let running = RunningQueries::default();
        running
            .completed
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert("exec-1".to_string(), (Instant::now() - DETACHED_REGISTRATION_GRACE_PERIOD, false));

        let result = running.cancel_and_wait("exec-1", Duration::from_secs(1)).await;

        assert!(!result.requested);
        assert!(!result.terminal);
        assert!(running.completed.lock().unwrap_or_else(|error| error.into_inner()).is_empty());
    }

    #[test]
    fn stale_registration_drop_does_not_remove_replacement() {
        let running = RunningQueries::default();
        let first = running.register("exec-1".to_string());
        let second = running.register("exec-1".to_string());

        assert!(first.token().is_cancelled());
        drop(first);
        assert!(running.has("exec-1"));
        drop(second);
        assert!(!running.has("exec-1"));
    }

    #[test]
    fn scoped_cancellation_only_cancels_matching_tasks() {
        let running = RunningQueries::default();
        let first = running.register_task(
            "exec-1".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-1".to_string())),
        );
        let second = running.register_task(
            "exec-2".to_string(),
            RunningTaskMetadata::query("conn-2", "main", Some("tab-2".to_string())),
        );

        assert_eq!(running.cancel_connection("conn-1"), 1);
        assert!(first.token().is_cancelled());
        assert!(!second.token().is_cancelled());
        assert_eq!(running.cancel_client_session("tab-2"), 1);
        assert!(second.token().is_cancelled());
    }

    #[test]
    fn query_metadata_derives_stable_owner_scope() {
        let metadata = RunningTaskMetadata::query("conn-1", "main", Some("tab-1:export".to_string()));
        assert_eq!(metadata.owner_scope.as_deref(), Some("tab-1"));
    }

    #[test]
    fn owner_scope_cancellation_matches_related_task_kinds() {
        let running = RunningQueries::default();
        let query = running.register_task(
            "exec-query".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-1".to_string())),
        );
        let export = running.register_task(
            "exec-export".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-1:export".to_string())),
        );

        assert_eq!(running.cancel_owner_scope("tab-1"), 2);
        assert!(query.token().is_cancelled());
        assert!(export.token().is_cancelled());
    }

    #[test]
    fn register_task_tracks_kind_and_pool_activity() {
        let running = RunningQueries::default();
        let registered = running.register_task(
            "exec-1".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-1:export".to_string())),
        );

        running.set_pool_key("exec-1", "conn-1:main:session:tab-1_export");

        assert_eq!(running.task_kind("exec-1"), Some(RunningTaskKind::Export));
        assert!(running.is_pool_active("conn-1:main:session:tab-1_export"));
        drop(registered);
        assert!(!running.is_pool_active("conn-1:main:session:tab-1_export"));
    }

    #[test]
    fn unwind_removes_task_and_interrupt_registrations() {
        let running = RunningQueries::default();
        let unwind_running = running.clone();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _registered = unwind_running.register("exec-unwind".to_string());
            unwind_running.register_interrupt("exec-unwind", || {});
            panic!("simulate driver unwind");
        }));

        assert!(result.is_err());
        assert_eq!(running.registration_counts(), (0, 0));
    }

    #[test]
    fn late_interrupt_registration_after_cancel_runs_immediately_and_does_not_leak() {
        let running = RunningQueries::default();
        let registered = running.register("exec-1".to_string());

        // The user cancels before the driver has a chance to hand over its
        // interrupt handle (e.g. it is still establishing the connection it
        // would issue a KILL QUERY against).
        assert!(running.cancel("exec-1"));

        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = interrupted.clone();
        running.register_interrupt("exec-1", move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        // Nobody will ever call cancel() again for this execution id, so the
        // late registration must run immediately instead of being stored.
        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));

        drop(registered);

        assert_eq!(running.registration_counts(), (0, 0));
    }

    #[test]
    fn late_interrupt_after_tracked_cancel_runs_immediately_but_waits_for_guard_cleanup() {
        let running = RunningQueries::default();
        let registered = running.register_task_for_terminal_confirmation("exec-1".to_string(), Default::default());

        assert!(running.cancel("exec-1"));

        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = interrupted.clone();
        running.register_interrupt("exec-1", move || {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(running.registration_counts(), (1, 0));

        drop(registered);
        assert_eq!(running.registration_counts(), (0, 0));
    }

    #[test]
    fn completion_after_cancel_removes_all_registrations() {
        let running = RunningQueries::default();
        let registered = running.register("exec-cancel".to_string());
        running.register_interrupt("exec-cancel", || {});

        assert!(running.cancel("exec-cancel"));
        drop(registered);

        assert_eq!(running.registration_counts(), (0, 0));
    }

    #[test]
    fn diagnostics_expose_ids_and_scoped_counts_without_query_text() {
        let running = RunningQueries::default();
        let _first = running.register_task(
            "exec-2".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-1".to_string())),
        );
        let _second = running.register_task(
            "exec-1".to_string(),
            RunningTaskMetadata::query("conn-1", "main", Some("tab-2".to_string())),
        );

        let diagnostics = running.diagnostics();

        assert_eq!(diagnostics.active_execution_ids, vec!["exec-1", "exec-2"]);
        assert_eq!(diagnostics.active_by_connection.get("conn-1"), Some(&2));
    }
}
