//! Ordinary bound PL/SQL calls on the existing workload/transaction session.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::pl_debug::PlDebugAccess;
use super::{timeout_for_scope, wait_for_value_opt, StatementScope};
use crate::backend_error::BackendError;
use crate::connection::session_credentials::{current_credential_owner, with_credential_owner};
use crate::connection::{AppState, PoolKind, TxnConnection};
use crate::db::agent_driver::PooledAgentClient;
use crate::models::connection::DatabaseType;

mod results;
pub use results::{page as result_page, PlRoutineResultPage};
#[cfg(test)]
mod tests;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlRoutineRequest {
    pub connection_id: String,
    pub database: String,
    pub client_session_id: String,
    pub target: Value,
    #[serde(default)]
    pub execution_id: Option<String>,
    #[serde(default)]
    pub txn_session_id: Option<String>,
    #[serde(default)]
    pub production_confirmed: bool,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlRoutineCancelScope {
    pub database: String,
    pub client_session_id: String,
    #[serde(default)]
    pub txn_session_id: Option<String>,
}

impl From<&PlRoutineRequest> for PlRoutineCancelScope {
    fn from(request: &PlRoutineRequest) -> Self {
        Self {
            database: request.database.clone(),
            client_session_id: request.client_session_id.clone(),
            txn_session_id: request.txn_session_id.clone(),
        }
    }
}

type ExecutionKey = (String, String, String);

struct EarlyCancel {
    access: PlDebugAccess,
    scope: PlRoutineCancelScope,
}

struct Entry {
    access: PlDebugAccess,
    scope: PlRoutineCancelScope,
    running_task_id: String,
    request: Value,
    snapshot: Value,
    data: Vec<Value>,
    released: bool,
    done: Arc<Notify>,
    completed_at: Option<Instant>,
    last_access: Instant,
}

const RESULT_TTL: Duration = Duration::from_secs(30 * 60);

impl Entry {
    fn release_results(&mut self) {
        self.data = Vec::new();
        self.released = true;
        self.request = Value::Null;
        if let Some(snapshot) = self.snapshot.as_object_mut() {
            snapshot.retain(|name, _| !matches!(name.as_str(), "outParams" | "returnValue" | "output"));
        }
    }
}

// Released calls keep a status receipt for late waiters and replay prevention.
// Only the bounded active set participates in expiry and admission scans.
#[derive(Default)]
struct Executions {
    active: HashMap<ExecutionKey, Entry>,
    receipts: HashMap<String, HashMap<String, Receipt>>,
}

struct Receipt {
    connection: String,
    snapshot: Value,
}

impl Executions {
    fn receipt(&self, (owner, _, execution): &ExecutionKey) -> Option<&Receipt> {
        self.receipts.get(owner)?.get(execution)
    }

    fn expire_results(&mut self) {
        self.active.retain(|(owner, connection, execution), entry| {
            let Some(finished) = entry.completed_at else { return true };
            if !entry.released && (finished.elapsed() < RESULT_TTL || entry.last_access.elapsed() < RESULT_TTL) {
                return true;
            }
            entry.release_results();
            self.receipts
                .entry(owner.clone())
                .or_default()
                .insert(execution.clone(), Receipt { connection: connection.clone(), snapshot: entry.snapshot.take() });
            false
        });
    }
}

pub fn revoke_web_owner(state: &AppState, token: &str) {
    let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
    for entry in entries.active.values_mut().filter(|entry| entry.access.is_web_owner(token)) {
        state.running_queries.cancel(&entry.running_task_id);
        entry.release_results();
    }
    entries.expire_results();
    state
        .pl_routine
        .1
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .retain(|_, pending| !pending.access.is_web_owner(token));
}

#[derive(Default)]
pub struct PlRoutineRegistry(Mutex<Executions>, Mutex<HashMap<ExecutionKey, EarlyCancel>>);

fn key(access: &PlDebugAccess, connection: &str, execution: &str) -> ExecutionKey {
    (access.routine_owner_key(), connection.into(), execution.into())
}

pub fn cancel(
    state: &AppState,
    access: &PlDebugAccess,
    connection: &str,
    execution: &str,
    scope: &PlRoutineCancelScope,
) -> bool {
    if connection.is_empty() || execution.is_empty() || execution.len() > 128 || scope.client_session_id.is_empty() {
        return false;
    }
    let identity = key(access, connection, execution);
    let entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(entry) = entries.active.get(&identity) {
        return &entry.scope == scope && state.running_queries.cancel(&entry.running_task_id);
    }
    if entries.receipt(&identity).is_some() {
        return false;
    }
    let mut pending = state.pl_routine.1.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(entry) = pending.get(&identity) {
        return &entry.scope == scope;
    }
    // Once acknowledged, cancellation remains armed until admission or owner revocation.
    if pending.len() >= 128 {
        return false;
    }
    pending.insert(identity, EarlyCancel { access: access.clone(), scope: scope.clone() });
    true
}

fn validate(request: &PlRoutineRequest) -> Result<(), String> {
    if request.connection_id.is_empty() || request.client_session_id.is_empty() {
        return Err("A connection and client session are required".into());
    }
    let target = request.target.as_object().ok_or("A named routine target is required")?;
    if !matches!(target.get("objectType").and_then(Value::as_str), Some("PROCEDURE" | "FUNCTION"))
        || target.get("objectName").and_then(Value::as_str).is_none_or(str::is_empty)
        || target.keys().any(|key| {
            !matches!(
                key.as_str(),
                "schema" | "objectType" | "objectName" | "packageName" | "params" | "targetSignature"
            )
        })
    {
        return Err("Only named procedures, functions and public package members can be called".into());
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum RoutineTransactionRejection {
    ExpiredOrClosed,
    Busy,
    Foreign,
}

const TRANSACTION_EXPIRED_OR_CLOSED: &str = "expired_or_closed";

impl RoutineTransactionRejection {
    fn message(self) -> &'static str {
        match self {
            Self::ExpiredOrClosed => super::MANUAL_TRANSACTION_SESSION_NOT_FOUND_ERROR,
            Self::Busy => "The original transaction session is busy",
            Self::Foreign => "The transaction session does not belong to this routine workspace",
        }
    }

    fn snapshot(self) -> Value {
        let mut snapshot = not_started(self.message());
        if matches!(self, Self::ExpiredOrClosed) {
            snapshot["transactionSessionEnded"] = json!(true);
            snapshot["transactionSessionEndReason"] = json!(TRANSACTION_EXPIRED_OR_CLOSED);
        }
        snapshot
    }
}

fn check_transaction(
    session: &crate::connection::TransactionSession,
    request: &PlRoutineRequest,
) -> Result<(), RoutineTransactionRejection> {
    if session.connection_id != request.connection_id
        || session.database != request.database
        || session.workspace_client_session_id.as_deref() != Some(request.client_session_id.as_str())
    {
        return Err(RoutineTransactionRejection::Foreign);
    }
    if session.busy {
        return Err(RoutineTransactionRejection::Busy);
    }
    if session.last_activity.elapsed() >= session.idle_timeout {
        return Err(RoutineTransactionRejection::ExpiredOrClosed);
    }
    Ok(())
}

fn transaction_client(connection: &TxnConnection) -> Result<Arc<PooledAgentClient>, String> {
    match connection {
        TxnConnection::Agent { client, .. } => Ok(client.clone()),
        _ => Err("The original transaction does not support typed Oracle routine execution".into()),
    }
}

async fn require_supported_database(state: &AppState, request: &PlRoutineRequest) -> Result<(), String> {
    if matches!(
        super::connection_database_type(state, &request.connection_id).await,
        Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle)
    ) {
        Ok(())
    } else {
        Err("Typed routine calls require Oracle Thin or OceanBase Oracle".into())
    }
}

async fn pool_key(state: &AppState, request: &PlRoutineRequest) -> Result<String, String> {
    state
        .get_or_create_pool_for_session(
            &request.connection_id,
            Some(request.database.as_str()).filter(|value| !value.is_empty()),
            Some(&request.client_session_id),
        )
        .await
}

async fn pool_client(state: &AppState, pool_key: &str) -> Result<Arc<PooledAgentClient>, String> {
    match state.pool_handle(pool_key).await {
        Some(PoolKind::Agent(client)) => Ok(client),
        _ => Err("Typed routine calls require an Oracle Thin or OceanBase Agent connection".into()),
    }
}

pub async fn supports(state: &AppState, connection_id: &str, database: &str) -> Result<bool, String> {
    if !matches!(
        super::connection_database_type(state, connection_id).await,
        Some(DatabaseType::Oracle | DatabaseType::OceanbaseOracle)
    ) {
        return Ok(false);
    }
    if state
        .configs
        .read()
        .await
        .get(connection_id)
        .and_then(|config| config.driver_profile.as_deref())
        .is_some_and(|profile| profile.trim().eq_ignore_ascii_case("oci"))
    {
        return Ok(false);
    }
    let pool_key = state.get_or_create_pool(connection_id, Some(database).filter(|value| !value.is_empty())).await?;
    let _activity = state.pool_activity_touch(&pool_key);
    let Some(PoolKind::Agent(client)) = state.pool_handle(&pool_key).await else { return Ok(false) };
    let client = client.lock().await;
    Ok(client.advertises_ordinary_routines())
}

async fn inspect_on_client(client: Arc<PooledAgentClient>, target: Value) -> Result<Value, String> {
    let mut client = client.lock().await;
    let can_execute = client.supports_ordinary_routines();
    let mut preview: Value = client.inspect_pl_routine(target).await?;
    drop(client);
    super::parameter_defaults::enrich(&mut preview);
    Ok(json!({"connectionRevision":"", "capabilities":{"routineExecute":can_execute}, "targetPreview":preview}))
}

pub async fn inspect(state: &AppState, request: PlRoutineRequest) -> Result<Value, String> {
    validate(&request)?;
    require_supported_database(state, &request).await?;
    if let Some(txn) = request.txn_session_id.as_deref() {
        let (pool_key, connection) = {
            let sessions = state.transaction_sessions.read().await;
            let session = sessions.get(txn).ok_or(RoutineTransactionRejection::ExpiredOrClosed).and_then(|session| {
                check_transaction(session, &request)?;
                Ok(session)
            });
            match session {
                Ok(session) => (session.pool_key.clone(), session.connection.clone()),
                Err(RoutineTransactionRejection::ExpiredOrClosed) => {
                    return Ok(json!({
                        "connectionRevision":"",
                        "capabilities":{},
                        "transactionSessionEndReason":TRANSACTION_EXPIRED_OR_CLOSED,
                        "transactionSessionError":RoutineTransactionRejection::ExpiredOrClosed.message(),
                    }))
                }
                Err(rejection) => return Err(rejection.message().into()),
            }
        };
        let _activity = state.pool_activity_touch(&pool_key);
        let connection = connection.lock().await;
        let client = transaction_client(&connection)?;
        return inspect_on_client(client, request.target).await;
    }
    let pool_key = pool_key(state, &request).await?;
    let _activity = state.pool_activity_touch(&pool_key);
    inspect_on_client(pool_client(state, &pool_key).await?, request.target).await
}

pub async fn execute(
    state: Arc<AppState>,
    access: &PlDebugAccess,
    request: PlRoutineRequest,
) -> Result<Value, BackendError> {
    submit(state, access, request).map_err(|error| *error)?.wait().await
}

pub struct PlRoutineSubmission(RoutineSubmission);

enum RoutineSubmission {
    Existing(Value),
    Running {
        state: Arc<AppState>,
        access: PlDebugAccess,
        identity: ExecutionKey,
        done: Arc<Notify>,
        dispatched: tokio::sync::oneshot::Receiver<tokio::time::Instant>,
    },
}

/// Register synchronously so Web can share its short auth boundary with logout.
pub fn submit(
    state: Arc<AppState>,
    access: &PlDebugAccess,
    request: PlRoutineRequest,
) -> Result<PlRoutineSubmission, Box<BackendError>> {
    let started_at = tokio::time::Instant::now();
    let execution_id = request
        .execution_id
        .as_deref()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .ok_or_else(|| BackendError::from_rejected_before_dispatch("An executionId is required"))?;
    let identity = key(access, &request.connection_id, execution_id);
    let frozen = serde_json::to_value(&request)
        .map_err(|error| BackendError::from_rejected_before_dispatch(&error.to_string()))?;
    let done = Arc::new(Notify::new());
    let (dispatch_started, dispatched) = tokio::sync::oneshot::channel();
    let scope = PlRoutineCancelScope::from(&request);
    let (registered, running_task_id) = {
        let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
        entries.expire_results();
        if entries.receipt(&identity).is_some()
            || entries.active.keys().any(|key| key.0 == identity.0 && key.2 == identity.2 && key.1 != identity.1)
        {
            return Err(
                BackendError::from_legacy_backend("executionId belongs to another original ordinary call").into()
            );
        }
        if let Some(entry) = entries.active.get(&identity) {
            if entry.request != frozen {
                return Err(
                    BackendError::from_legacy_backend("executionId conflicts with the original ordinary call").into()
                );
            }
            return Ok(PlRoutineSubmission(RoutineSubmission::Existing(entry.snapshot.clone())));
        }
        validate(&request).map_err(|error| BackendError::from_rejected_before_dispatch(&error))?;
        // 已释放的身份只用于拒绝业务重放，不占用活动结果额度。
        if entries.active.len() >= 128 {
            return Err(BackendError::from_rejected_before_dispatch(
                "Close unused routine result tabs before starting another call",
            )
            .into());
        }
        let running_task_id = uuid::Uuid::new_v4().to_string();
        let registered = state.running_queries.register_task_for_terminal_confirmation(
            running_task_id.clone(),
            crate::query_cancel::RunningTaskMetadata::query(
                request.connection_id.clone(),
                request.database.clone(),
                Some(request.client_session_id.clone()),
            ),
        );
        let mut early = state.pl_routine.1.lock().unwrap_or_else(|error| error.into_inner());
        if early.remove(&identity).is_some_and(|pending| pending.scope == scope) {
            registered.token().cancel();
        }
        entries.active.insert(
            identity.clone(),
            Entry {
                access: access.clone(),
                scope,
                running_task_id: running_task_id.clone(),
                request: frozen,
                snapshot: json!({"executionId":execution_id,"state":"running","executionOutcome":"unknown"}),
                data: vec![],
                released: false,
                done: done.clone(),
                completed_at: None,
                last_access: Instant::now(),
            },
        );
        (registered, running_task_id)
    };
    let token = registered.token();
    let app = state.clone();
    let id = identity.clone();
    let credential_owner = current_credential_owner();
    tokio::spawn(with_credential_owner(credential_owner, async move {
        let result = call(&app, &request, &running_task_id, token, dispatch_started).await;
        let mut snapshot = match result {
            Ok(value) => value,
            Err(error) => {
                let mut snapshot = json!({
                    "executionOutcome":"unknown",
                    "executionError":error,
                    "connectionSafety":"unverified",
                });
                if request.txn_session_id.is_some() {
                    mark_transaction_connection_unverified(&mut snapshot);
                }
                snapshot
            }
        };
        snapshot["executionId"] = json!(request.execution_id);
        // A failed lookup can retire the auto-commit connection before the routine
        // was invoked. Keep that warning without turning a known outcome into a pending call.
        let not_started = snapshot["executionOutcome"] == "not_started" && request.txn_session_id.is_none();
        let unverified = snapshot["connectionSafety"] == "unverified";
        let terminal = snapshot["executionOutcome"] != "unknown" && (!unverified || not_started);
        snapshot["state"] = json!(if terminal { "ended" } else { "unknown" });
        let data = snapshot
            .as_object_mut()
            .and_then(|object| object.remove("resultData"))
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default();
        if terminal && matches!(snapshot["executionOutcome"].as_str(), Some("succeeded" | "failed" | "cancelled")) {
            snapshot["elapsedMs"] = json!(started_at.elapsed().as_millis() as u64);
        }
        if terminal && !unverified {
            registered.finish_with_database_result::<()>(&Ok(()));
        } else {
            drop(registered);
        }
        {
            let mut entries = app.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
            if let Some(entry) = entries.active.get_mut(&id) {
                if entry.released {
                    snapshot
                        .as_object_mut()
                        .expect("snapshot object")
                        .retain(|name, _| !matches!(name.as_str(), "outParams" | "returnValue" | "output"));
                } else {
                    entry.data = data;
                }
                entry.snapshot = snapshot;
                entry.completed_at = Some(Instant::now());
                entry.done.notify_one();
            }
        }
    }));
    Ok(PlRoutineSubmission(RoutineSubmission::Running { state, access: access.clone(), identity, done, dispatched }))
}

impl PlRoutineSubmission {
    pub async fn wait(self) -> Result<Value, BackendError> {
        let (state, access, identity, done, dispatched) = match self.0 {
            RoutineSubmission::Existing(snapshot) => return Ok(snapshot),
            RoutineSubmission::Running { state, access, identity, done, dispatched } => {
                (state, access, identity, done, dispatched)
            }
        };
        let notified = done.notified();
        let write_secs =
            state.configs.read().await.get(&identity.1).and_then(|config| config.effective_write_timeout_secs());
        let wait = timeout_for_scope(StatementScope::Write, None, write_secs).client_wait();
        if let Some(wait) = wait {
            let Ok(sent_at) = dispatched.await else {
                notified.await;
                return status(&state, &access, &identity.1, &identity.2)
                    .map_err(|error| BackendError::from_legacy_backend(&error));
            };
            let timed_out = tokio::time::timeout_at(sent_at + wait, notified).await.is_err();
            if timed_out {
                let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
                if let Some(entry) = entries.active.get_mut(&identity).filter(|entry| entry.completed_at.is_none()) {
                    entry.snapshot["waitExpired"] = json!(true);
                    return Ok(entry.snapshot.clone());
                }
            }
        } else {
            notified.await;
        }
        status(&state, &access, &identity.1, &identity.2).map_err(|error| BackendError::from_legacy_backend(&error))
    }
}

fn not_started(error: impl AsRef<str>) -> Value {
    json!({"executionOutcome":"not_started","executionError":error.as_ref()})
}

async fn call(
    state: &AppState,
    request: &PlRoutineRequest,
    running_task_id: &str,
    token: CancellationToken,
    dispatched: tokio::sync::oneshot::Sender<tokio::time::Instant>,
) -> Result<Value, String> {
    if token.is_cancelled() {
        return Ok(not_started(super::QUERY_CANCELED));
    }
    if let Err(error) = require_supported_database(state, request).await {
        return Ok(not_started(error));
    }
    if token.is_cancelled() {
        return Ok(not_started(super::QUERY_CANCELED));
    }
    if let Some(txn) = request.txn_session_id.as_deref() {
        let (pool_key, connection) = {
            let mut sessions = state.transaction_sessions.write().await;
            let Some(session) = sessions.get_mut(txn) else {
                return Ok(RoutineTransactionRejection::ExpiredOrClosed.snapshot());
            };
            if let Err(rejection) = check_transaction(session, request) {
                return Ok(rejection.snapshot());
            }
            session.busy = true;
            session.last_activity = Instant::now();
            (session.pool_key.clone(), session.connection.clone())
        };
        let mut busy_guard = super::ManualTransactionBusyGuard::new(state, txn);
        let transaction = match wait_for_value_opt(Some(token.clone()), None, connection.lock()).await {
            Ok(transaction) => transaction,
            Err(error) => {
                busy_guard.complete().await;
                return Ok(not_started(error));
            }
        };
        let client = match transaction_client(&transaction) {
            Ok(client) => client,
            Err(error) => {
                busy_guard.complete().await;
                return Ok(not_started(error));
            }
        };
        let mut result = dispatch(state, &pool_key, client.clone(), request, running_task_id, token, dispatched).await;
        if routine_session_unverified(&result) {
            state.transaction_sessions.write().await.remove(txn);
            state.invalidate_agent_pool_if_current(&pool_key, &client).await;
            if let Ok(snapshot) = &mut result {
                mark_transaction_connection_unverified(snapshot);
            }
        } else if let Some(session) = state.transaction_sessions.write().await.get_mut(txn) {
            if result.as_ref().is_ok_and(|snapshot| snapshot["executionOutcome"] != "not_started") {
                session.snapshot_rotation_safe = false;
            }
        }
        busy_guard.complete().await;
        return result;
    }
    let pool_key = match wait_for_value_opt(Some(token.clone()), None, pool_key(state, request)).await {
        Ok(Ok(pool_key)) => pool_key,
        Err(error) | Ok(Err(error)) => return Ok(not_started(error)),
    };
    let _activity = state.pool_activity_touch(&pool_key);
    let client = match pool_client(state, &pool_key).await {
        Ok(client) => client,
        Err(error) => return Ok(not_started(error)),
    };
    let result = dispatch(state, &pool_key, client.clone(), request, running_task_id, token, dispatched).await;
    if routine_session_unverified(&result) {
        state.invalidate_agent_pool_if_current(&pool_key, &client).await;
    }
    result
}

fn routine_session_unverified(result: &Result<Value, String>) -> bool {
    result.as_ref().map_or(true, |snapshot| snapshot["connectionSafety"] == "unverified")
}

fn mark_transaction_connection_unverified(snapshot: &mut Value) {
    snapshot["transactionSessionEnded"] = json!(true);
    snapshot["transactionSessionEndReason"] = json!("connection_unverified");
}

async fn dispatch(
    state: &AppState,
    pool_key: &str,
    client: Arc<PooledAgentClient>,
    request: &PlRoutineRequest,
    running_task_id: &str,
    token: CancellationToken,
    dispatched: tokio::sync::oneshot::Sender<tokio::time::Instant>,
) -> Result<Value, String> {
    state.running_queries.set_pool_key(running_task_id, pool_key);
    let _activity = state.pool_activity_touch(pool_key);
    let mut client = match wait_for_value_opt(Some(token.clone()), None, client.lock()).await {
        Ok(client) => client,
        Err(error) => return Ok(not_started(error)),
    };
    // A function's return type does not establish that the call is read-only.
    if let Some(name) = super::connection_readonly_name(state, &request.connection_id).await {
        return Ok(not_started(format!("Connection '{name}' is read-only; unlock writes before running the routine")));
    }
    {
        let configs = state.configs.read().await;
        let Some(config) = configs.get(&request.connection_id) else {
            return Ok(not_started("The original connection no longer exists"));
        };
        let marked = |scope: &str| crate::production_safety::is_production_database(config, scope);
        let explicit_owner = request.target["schema"].as_str().filter(|owner| !owner.trim().is_empty());
        let signature_owner = request.target["targetSignature"]["schema"].as_str();
        let protected_owner = match explicit_owner {
            Some(owner) => marked(owner),
            None => config.default_schema.as_deref().is_some_and(marked) || marked(&config.username),
        };
        if !request.production_confirmed
            && (marked(&request.database) || protected_owner || signature_owner.is_some_and(marked))
        {
            return Ok(not_started("Production execution requires confirmation for the original routine request"));
        }
    }
    match client.execute_ordinary_routine(request.target.clone(), token, dispatched).await {
        Ok(value) => Ok(value),
        Err(error) if error.operation_outcome() == crate::db::agent_driver::AgentOperationOutcome::NotStarted => {
            Ok(not_started(error.into_legacy_string()))
        }
        Err(error) => Err(error.into_legacy_string()),
    }
}

pub fn status(
    state: &AppState,
    access: &PlDebugAccess,
    connection_id: &str,
    execution_id: &str,
) -> Result<Value, String> {
    let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
    entries.expire_results();
    let identity = key(access, connection_id, execution_id);
    if let Some(entry) = entries.active.get_mut(&identity) {
        entry.last_access = Instant::now();
        return Ok(entry.snapshot.clone());
    }
    entries
        .receipt(&identity)
        .filter(|receipt| receipt.connection == connection_id)
        .map(|receipt| receipt.snapshot.clone())
        .ok_or_else(|| "The original ordinary execution is not available".into())
}

pub fn release(
    state: &AppState,
    access: &PlDebugAccess,
    connection_id: &str,
    execution_id: &str,
) -> Result<(), String> {
    let mut entries = state.pl_routine.0.lock().unwrap_or_else(|error| error.into_inner());
    let identity = key(access, connection_id, execution_id);
    if entries.receipt(&identity).is_some_and(|receipt| receipt.connection == connection_id) {
        return Ok(());
    }
    let entry = entries.active.get_mut(&identity).ok_or("The original ordinary execution is not available")?;
    entry.release_results();
    entries.expire_results();
    Ok(())
}
