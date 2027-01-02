use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::agent_manager::AGENT_JAVA_TOO_OLD_MESSAGE;
use crate::agent_recovery::{RecoveryDecision, RecoveryPolicy, RecoveryScope};
use crate::models::connection::DatabaseConnectionInfo;
use crate::startup_cleanup::{StartupChildExit, StartupCleanupGuard};

type PendingAgentResponse = tokio::sync::oneshot::Sender<Result<Value, String>>;

// Borrow large parameter batches instead of rebuilding the entire JSON tree for the envelope.
fn serialize_agent_request(id: u64, method: &str, params: &Value) -> serde_json::Result<String> {
    #[derive(Serialize)]
    struct Request<'a> {
        jsonrpc: &'static str,
        id: u64,
        method: &'a str,
        params: &'a Value,
    }
    serde_json::to_string(&Request { jsonrpc: "2.0", id, method, params })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RuntimeCallPolicy {
    CancelSession,
    PlDebug,
}

/// The read that failed, without its reason: the reason is [`AGENT_STARTUP_EOF_TAIL`].
const AGENT_STARTUP_EOF_PREFIX: &str = "Failed to read startup line from agent: ";
/// How long the retry veto waits for the stderr collector thread, mirroring the
/// grace the rendered report gives the process.
const AGENT_STDERR_DRAIN_GRACE_MS: u64 = 1_000;
/// The half of the premature-EOF wording both the producer and the classifier use.
const AGENT_STARTUP_EOF_TAIL: &str = "end of stream";

const PL_DEBUG_REQUEST_QUEUED: u8 = 0;
const PL_DEBUG_REQUEST_SENDING: u8 = 1;
const PL_DEBUG_REQUEST_ABANDONED: u8 = 2;
const PL_DEBUG_MAX_IN_FLIGHT: usize = 8;

struct RuntimeRequestGuard {
    id: u64,
    pending: Arc<Mutex<HashMap<u64, PendingAgentResponse>>>,
    dispatch: Arc<AtomicU8>,
}

impl RuntimeRequestGuard {
    fn abandon(&self) -> AgentOperationOutcome {
        match self.dispatch.swap(PL_DEBUG_REQUEST_ABANDONED, Ordering::AcqRel) {
            PL_DEBUG_REQUEST_QUEUED => AgentOperationOutcome::NotStarted,
            _ => AgentOperationOutcome::Unknown,
        }
    }
}

impl Drop for RuntimeRequestGuard {
    fn drop(&mut self) {
        self.abandon();
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&self.id);
        }
    }
}

#[derive(Clone)]
struct CachedAgentQuery {
    key: String,
    expires_at: Instant,
    result: Result<Value, String>,
}

pub struct AgentRuntimeClient {
    child: Arc<Mutex<Child>>,
    child_reaper_started: Arc<AtomicBool>,
    child_reaped: Arc<AtomicBool>,
    process_exit_confirmed: AtomicBool,
    startup_exit: Option<StartupChildExit>,
    stdin: Arc<tokio::sync::Mutex<BufWriter<ChildStdin>>>,
    pending: Arc<Mutex<HashMap<u64, PendingAgentResponse>>>,
    stderr_tail: Arc<Mutex<StderrTail>>,
    next_id: AtomicU64,
    active_sessions: AtomicU64,
    failed: Arc<AtomicBool>,
    handshake: AgentHandshake,
    pl_debug_in_flight: Arc<tokio::sync::Semaphore>,
}

mod ordinary_routine;

pub(crate) enum AgentRuntimeStartupError {
    Startup(String),
    UnsupportedProtocol(String),
}

impl From<String> for AgentRuntimeStartupError {
    fn from(message: String) -> Self {
        Self::Startup(message)
    }
}

impl From<AgentRuntimeStartupError> for String {
    fn from(error: AgentRuntimeStartupError) -> Self {
        match error {
            AgentRuntimeStartupError::Startup(message) | AgentRuntimeStartupError::UnsupportedProtocol(message) => {
                message
            }
        }
    }
}

impl AgentRuntimeStartupError {
    fn unsupported_protocol(launch: &AgentLaunchSpec) -> Self {
        Self::UnsupportedProtocol(with_launch_command(
            "Agent runtime does not support multi_session protocol v2".to_owned(),
            &launch_display(launch),
        ))
    }
}

impl AgentRuntimeClient {
    pub async fn spawn(launch: AgentLaunchSpec, app_version: &str) -> Result<Arc<Self>, String> {
        Self::spawn_classified(launch, app_version).await.map_err(Into::into)
    }

    pub(crate) async fn spawn_classified(
        launch: AgentLaunchSpec,
        app_version: &str,
    ) -> Result<Arc<Self>, AgentRuntimeStartupError> {
        Self::spawn_internal(launch, app_version, None, None).await
    }

    pub async fn spawn_before(
        launch: AgentLaunchSpec,
        app_version: &str,
        deadline: Instant,
    ) -> Result<Arc<Self>, String> {
        Self::spawn_internal(launch, app_version, Some(deadline), None).await.map_err(Into::into)
    }

    pub(crate) async fn spawn_before_observed(
        launch: AgentLaunchSpec,
        app_version: &str,
        deadline: Instant,
        startup: &StartupCleanupGuard,
    ) -> Result<Arc<Self>, String> {
        Self::spawn_internal(launch, app_version, Some(deadline), Some(startup)).await.map_err(Into::into)
    }

    async fn spawn_internal(
        launch: AgentLaunchSpec,
        app_version: &str,
        deadline: Option<Instant>,
        startup: Option<&StartupCleanupGuard>,
    ) -> Result<Arc<Self>, AgentRuntimeStartupError> {
        let ReadyAgentProcess { child, stdin, stdout, stderr_tail, startup_exit } = match deadline {
            Some(deadline) => spawn_ready_agent_process_before(&launch, deadline, startup)
                .await
                .map_err(|error| with_agent_startup_trust_hint(error, &launch))?,
            None => spawn_ready_agent_process(&launch)
                .await
                .map_err(|error| with_agent_startup_trust_hint(error, &launch))?,
        };

        let runtime = Arc::new(Self {
            child: Arc::new(Mutex::new(child)),
            child_reaper_started: Arc::new(AtomicBool::new(false)),
            child_reaped: Arc::new(AtomicBool::new(false)),
            process_exit_confirmed: AtomicBool::new(false),
            startup_exit,
            stdin: Arc::new(tokio::sync::Mutex::new(stdin)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            stderr_tail,
            next_id: AtomicU64::new(0),
            active_sessions: AtomicU64::new(0),
            failed: Arc::new(AtomicBool::new(false)),
            handshake: AgentHandshake {
                protocol_version: 0,
                agent_protocol_version: 0,
                capabilities: Vec::new(),
                pl_debug: None,
            },
            pl_debug_in_flight: Arc::new(tokio::sync::Semaphore::new(PL_DEBUG_MAX_IN_FLIGHT)),
        });
        let mut startup_guard = RuntimeStartupGuard(deadline.map(|_| runtime.clone()));
        runtime.start_response_reader(stdout);
        let handshake_timeout = match deadline {
            Some(deadline) => startup_remaining(deadline)
                .map_err(|cause| with_launch_command(cause, &launch_display(&launch)))?
                .min(Duration::from_secs(RPC_TIMEOUT_SECS)),
            None => Duration::from_secs(RPC_TIMEOUT_SECS),
        };
        let handshake = match runtime
            .call_typed::<AgentHandshake>(
                AgentMethod::Handshake.as_str(),
                agent_handshake_params(app_version),
                Some(handshake_timeout),
                None,
            )
            .await
        {
            Ok(handshake) => handshake,
            Err(AgentCallError::Structured { message, .. } | AgentCallError::Legacy { message, .. })
                if is_unsupported_handshake_error(&message) =>
            {
                runtime.kill();
                return Err(AgentRuntimeStartupError::unsupported_protocol(&launch));
            }
            Err(error) => {
                runtime.kill();
                return Err(with_launch_command(error.into_legacy_string(), &launch_display(&launch)).into());
            }
        };
        if handshake.protocol_version < 2 || !handshake.supports(AgentCapability::MultiSession) {
            runtime.kill();
            return Err(AgentRuntimeStartupError::unsupported_protocol(&launch));
        }
        if let Some(deadline) = deadline {
            startup_remaining(deadline).map_err(|cause| with_launch_command(cause, &launch_display(&launch)))?;
        }
        startup_guard.0.take();
        let runtime = Arc::try_unwrap(runtime).map_err(|runtime| {
            runtime.kill();
            with_launch_command(
                "Agent runtime initialization is still referenced".to_string(),
                &launch_display(&launch),
            )
        })?;
        Ok(Arc::new(Self { handshake, ..runtime }))
    }

    fn start_response_reader(self: &Arc<Self>, mut stdout: BufReader<ChildStdout>) {
        let pending = self.pending.clone();
        let failed = self.failed.clone();
        let child = self.child.clone();
        let child_reaper_started = self.child_reaper_started.clone();
        let child_reaped = self.child_reaped.clone();
        let startup_exit = self.startup_exit.clone();
        std::thread::spawn(move || loop {
            let response = match read_agent_json_response(&mut stdout) {
                Ok((_, response)) => response,
                Err(err) => {
                    failed.store(true, Ordering::Release);
                    fail_pending_requests(&pending, err);
                    terminate_and_reap_shared_agent(child, child_reaper_started, child_reaped, startup_exit);
                    return;
                }
            };
            let Some(id) = response.get("id").and_then(Value::as_u64) else {
                continue;
            };
            if let Some(sender) = pending.lock().expect("agent pending response lock poisoned").remove(&id) {
                let _ = sender.send(Ok(response));
            }
        });
    }

    pub async fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.call_typed(method, params, timeout_duration, cancel_token)
            .await
            .map_err(AgentCallError::into_legacy_string)
    }

    pub async fn call_typed<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_policy(method, params, timeout_duration, cancel_token, RuntimeCallPolicy::CancelSession)
            .await
    }

    pub(crate) async fn call_pl_debug_typed<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        timeout_duration: Duration,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_policy(method, params, Some(timeout_duration), cancel_token, RuntimeCallPolicy::PlDebug)
            .await
    }

    async fn call_typed_with_policy<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
        policy: RuntimeCallPolicy,
    ) -> Result<T, AgentCallError> {
        let started = Instant::now();
        if self.failed.load(Ordering::Acquire) {
            return Err(AgentCallError::Transport { message: "Agent runtime is unavailable".to_string() });
        }
        let permit = if policy == RuntimeCallPolicy::PlDebug {
            if cancel_token.as_ref().is_some_and(CancellationToken::is_cancelled) {
                return Err(AgentCallError::Canceled {
                    stage: agent_error_stage(method),
                    operation_outcome: AgentOperationOutcome::NotStarted,
                });
            }
            Some(Arc::new(self.pl_debug_in_flight.clone().try_acquire_owned().map_err(|_| AgentCallError::Legacy {
                rpc_code: None,
                message: "The debugger request channel is busy".to_string(),
                hints: LegacyAgentHints {
                    category: Some(AgentErrorCategory::Resource),
                    retryable: Some(false),
                    session_disposition: Some(AgentSessionDisposition::Keep),
                    stage: Some(AgentErrorStage::Request),
                    operation_outcome: Some(AgentOperationOutcome::NotStarted),
                    agent_session_id: params.get("agentSessionId").and_then(Value::as_str).map(str::to_owned),
                },
            })?))
        } else {
            None
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let request_line = serialize_agent_request(id, method, &params)
            .map_err(|e| AgentCallError::Transport { message: format!("Failed to serialize JSON-RPC request: {e}") })?;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.pending
            .lock()
            .map_err(|_| AgentCallError::Transport { message: "Agent pending response lock poisoned".to_string() })?
            .insert(id, sender);
        let request = RuntimeRequestGuard {
            id,
            pending: self.pending.clone(),
            dispatch: Arc::new(AtomicU8::new(PL_DEBUG_REQUEST_QUEUED)),
        };
        let deadline = timeout_duration.map(|duration| started + duration);
        let stage = agent_error_stage(method);
        let write = {
            let dispatch = request.dispatch.clone();
            let token = cancel_token.clone();
            let permit = permit.clone();
            async move {
                let mut writer = self.stdin.clone().lock_owned().await;
                tokio::task::spawn_blocking(move || {
                    // A write in progress owns the pipe and its admission permit
                    // until the frame is flushed, even if the response waiter leaves.
                    let _permit = permit;
                    if policy == RuntimeCallPolicy::PlDebug
                        && deadline.is_some_and(|deadline| Instant::now() >= deadline)
                    {
                        return Err(AgentCallError::Timeout {
                            stage,
                            operation_outcome: AgentOperationOutcome::NotStarted,
                        });
                    }
                    if token.as_ref().is_some_and(CancellationToken::is_cancelled)
                        || dispatch
                            .compare_exchange(
                                PL_DEBUG_REQUEST_QUEUED,
                                PL_DEBUG_REQUEST_SENDING,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            )
                            .is_err()
                    {
                        return Err(AgentCallError::Canceled {
                            stage,
                            operation_outcome: AgentOperationOutcome::NotStarted,
                        });
                    }
                    write_runtime_request(&mut writer, &request_line)
                        .map_err(|message| AgentCallError::Transport { message })
                })
                .await
                .map_err(|error| AgentCallError::Transport { message: format!("Agent write task failed: {error}") })?
            }
        };

        let receive = async {
            receiver
                .await
                .map_err(|_| AgentCallError::Transport { message: "Agent response channel closed".to_string() })?
                .map_err(|message| AgentCallError::Transport { message })
        };
        // A cleanup request must reach the Agent even if another session is
        // writing a large frame. Its acknowledgment budget starts after flush.
        let cancel_session = method == AgentMethod::CancelSession.as_str();
        let receive = async {
            write.await?;
            if cancel_session {
                if let Some(duration) = timeout_duration {
                    return tokio::time::timeout(duration, receive).await.map_err(|_| AgentCallError::Timeout {
                        stage,
                        operation_outcome: AgentOperationOutcome::Unknown,
                    })?;
                }
            }
            receive.await
        };
        let wait_duration = if cancel_session {
            None
        } else if policy == RuntimeCallPolicy::PlDebug {
            timeout_duration.map(|duration| duration.saturating_sub(started.elapsed()))
        } else {
            timeout_duration
        };
        let wait_outcome = || {
            let outcome = request.abandon();
            let sent = outcome != AgentOperationOutcome::NotStarted;
            let classified =
                if !sent || policy == RuntimeCallPolicy::PlDebug { outcome } else { agent_operation_outcome(method) };
            (classified, sent)
        };
        let response = match (wait_duration, cancel_token) {
            (Some(duration), Some(token)) => tokio::select! {
                _ = token.cancelled() => {
                    let (operation_outcome, sent) = wait_outcome();
                    self.cancel_session_request_for_method(method, &params, policy, sent).await;
                    Err(AgentCallError::Canceled {
                        stage: agent_error_stage(method),
                        operation_outcome,
                    })
                },
                result = tokio::time::timeout(duration, receive) => match result {
                    Ok(result) => result,
                    Err(_) => {
                        let (operation_outcome, sent) = wait_outcome();
                        self.cancel_session_request_for_method(method, &params, policy, sent).await;
                        Err(AgentCallError::Timeout {
                            stage: agent_error_stage(method),
                            operation_outcome,
                        })
                    }
                },
            },
            (Some(duration), None) => match tokio::time::timeout(duration, receive).await {
                Ok(result) => result,
                Err(_) => {
                    let (operation_outcome, sent) = wait_outcome();
                    self.cancel_session_request_for_method(method, &params, policy, sent).await;
                    Err(AgentCallError::Timeout { stage: agent_error_stage(method), operation_outcome })
                }
            },
            (None, Some(token)) => tokio::select! {
                _ = token.cancelled() => {
                    let (operation_outcome, sent) = wait_outcome();
                    self.cancel_session_request_for_method(method, &params, policy, sent).await;
                    Err(AgentCallError::Canceled {
                        stage: agent_error_stage(method),
                        operation_outcome,
                    })
                },
                result = receive => result,
            },
            (None, None) => receive.await,
        };
        let response = response?;
        if policy == RuntimeCallPolicy::PlDebug && method.starts_with("pl_debug_") {
            if let Some(error) = response.get("error") {
                return Err(parse_pl_debug_call_error(
                    error,
                    self.handshake.supports(AgentCapability::StructuredErrorV1),
                    params.get("agentSessionId").and_then(Value::as_str),
                ));
            }
        }
        decode_agent_response(
            response,
            self.handshake.supports(AgentCapability::StructuredErrorV1),
            params.get("agentSessionId").and_then(Value::as_str),
        )
    }

    async fn cancel_session_request_for_method(
        &self,
        method: &str,
        params: &Value,
        policy: RuntimeCallPolicy,
        sent: bool,
    ) {
        if sent && policy == RuntimeCallPolicy::CancelSession && method != AgentMethod::CancelSession.as_str() {
            self.cancel_session_request(params).await;
        }
    }

    async fn cancel_session_request(&self, params: &Value) {
        let Some(agent_session_id) = params.get("agentSessionId").and_then(Value::as_str) else {
            return;
        };
        let _ = Box::pin(self.call_typed::<Value>(
            AgentMethod::CancelSession.as_str(),
            serde_json::json!({ "agentSessionId": agent_session_id }),
            Some(Duration::from_secs(5)),
            None,
        ))
        .await;
    }

    pub fn handshake(&self) -> &AgentHandshake {
        &self.handshake
    }

    pub fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub fn active_session_count(&self) -> u64 {
        self.active_sessions.load(Ordering::Acquire)
    }

    pub fn increment_session_count(&self) {
        self.active_sessions.fetch_add(1, Ordering::AcqRel);
    }

    pub fn decrement_session_count(runtime: &Arc<Self>) -> u64 {
        let previous = runtime
            .active_sessions
            .try_update(Ordering::AcqRel, Ordering::Acquire, |value| Some(value.saturating_sub(1)))
            .unwrap_or_default();
        let remaining = previous.saturating_sub(1);
        if previous <= 1 {
            let runtime = runtime.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(SHARED_RUNTIME_IDLE_GRACE_SECS)).await;
                if runtime.active_session_count() == 0 {
                    runtime.kill();
                }
            });
        }
        remaining
    }

    pub fn kill(&self) {
        self.failed.store(true, Ordering::Release);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
        }
        start_shared_agent_reaper(
            self.child.clone(),
            self.child_reaper_started.clone(),
            self.child_reaped.clone(),
            self.startup_exit.clone(),
        );
        fail_pending_requests(&self.pending, "Agent runtime terminated".to_string());
    }

    /// Observe a graceful exit without holding the child lock across a wait;
    /// a dedicated-runtime watchdog must remain able to kill the same child.
    pub(crate) async fn wait_for_exit(&self, timeout_duration: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout_duration;
        loop {
            if self.process_exit_confirmed.load(Ordering::Acquire)
                || self.startup_exit.as_ref().is_some_and(StartupChildExit::is_confirmed)
            {
                return true;
            }
            if let Ok(mut child) = self.child.try_lock() {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    // The reaper flag also records failed waits; cache only a confirmed child status.
                    self.process_exit_confirmed.store(true, Ordering::Release);
                    self.child_reaped.store(true, Ordering::Release);
                    if let Some(exit) = &self.startup_exit {
                        exit.wait_finished(true);
                    }
                    return true;
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep_until((tokio::time::Instant::now() + Duration::from_millis(10)).min(deadline)).await;
        }
    }

    pub async fn kill_and_wait(&self) {
        self.failed.store(true, Ordering::Release);
        fail_pending_requests(&self.pending, "Agent runtime terminated".to_string());
        if self.child_reaper_started.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            wait_for_shared_agent_reaper(self.child_reaped.clone()).await;
            return;
        }
        let child = self.child.clone();
        let child_reaped = self.child_reaped.clone();
        let startup_exit = self.startup_exit.clone();
        let result = tokio::task::spawn_blocking(move || {
            let result =
                child.lock().map_err(|_| "Shared agent process lock poisoned".to_string()).and_then(|mut child| {
                    let _ = child.kill();
                    child.wait().map(|_| ()).map_err(|err| format!("Failed to wait for shared agent runtime: {err}"))
                });
            child_reaped.store(true, Ordering::Release);
            if let Some(exit) = startup_exit {
                exit.wait_finished(result.is_ok());
            }
            result
        })
        .await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(err)) => log::warn!("{err}"),
            Err(err) => log::warn!("Failed to join shared agent shutdown task: {err}"),
        }
    }
}

struct RuntimeStartupGuard(Option<Arc<AgentRuntimeClient>>);

impl Drop for RuntimeStartupGuard {
    fn drop(&mut self) {
        if let Some(runtime) = self.0.take() {
            runtime.kill();
        }
    }
}

fn write_runtime_request(writer: &mut BufWriter<ChildStdin>, request_line: &str) -> Result<(), String> {
    writer
        .write_all(request_line.as_bytes())
        .and_then(|_| writer.write_all(b"\n"))
        .and_then(|_| writer.flush())
        .map_err(|error| format!("Failed to write agent request: {error}"))
}

fn terminate_and_reap_shared_agent(
    child: Arc<Mutex<Child>>,
    child_reaper_started: Arc<AtomicBool>,
    child_reaped: Arc<AtomicBool>,
    startup_exit: Option<StartupChildExit>,
) {
    if let Ok(mut child) = child.lock() {
        let _ = child.kill();
    }
    start_shared_agent_reaper(child, child_reaper_started, child_reaped, startup_exit);
}

fn start_shared_agent_reaper(
    child: Arc<Mutex<Child>>,
    child_reaper_started: Arc<AtomicBool>,
    child_reaped: Arc<AtomicBool>,
    startup_exit: Option<StartupChildExit>,
) {
    if child_reaper_started.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    std::thread::spawn(move || {
        let result =
            child.lock().map_err(|_| "Shared agent process lock poisoned".to_string()).and_then(|mut child| {
                child.wait().map(|_| ()).map_err(|err| format!("Failed to wait for shared agent runtime: {err}"))
            });
        child_reaped.store(true, Ordering::Release);
        if let Some(exit) = startup_exit {
            exit.wait_finished(result.is_ok());
        }
        match result {
            Ok(()) => {}
            Err(err) => log::warn!("{err}"),
        }
    });
}

async fn wait_for_shared_agent_reaper(child_reaped: Arc<AtomicBool>) {
    while !child_reaped.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn take_agent_result(mut response: Value) -> Option<Value> {
    response.get_mut("result").map(Value::take)
}

fn emit_agent_error_query_messages(error: &Value) {
    let Some(messages) = error.pointer("/data/queryMessages").and_then(Value::as_array) else {
        return;
    };
    let Some(sink) = dbx_driver_support::query_messages::current_query_message_sink() else {
        return;
    };
    for message in messages {
        if let Ok(message) = serde_json::from_value::<dbx_driver_support::types::QueryMessage>(message.clone()) {
            sink(message);
        }
    }
}

fn decode_agent_response<T: DeserializeOwned>(
    response: Value,
    strict_structured_errors: bool,
    expected_session_id: Option<&str>,
) -> Result<T, AgentCallError> {
    if let Some(err) = response.get("error") {
        let error = parse_agent_call_error(err, strict_structured_errors, expected_session_id);
        if matches!(error, AgentCallError::Structured { .. }) {
            emit_agent_error_query_messages(err);
        }
        return Err(error);
    }
    let result = take_agent_result(response).ok_or_else(|| AgentCallError::ContractViolation {
        rpc_code: None,
        message: "Agent response missing both 'result' and 'error'".to_string(),
        reason: ContractViolationReason::MissingResultOrError,
    })?;
    serde_json::from_value(result).map_err(|e| AgentCallError::ContractViolation {
        rpc_code: None,
        message: format!("Failed to deserialize agent result: {e}"),
        reason: ContractViolationReason::InvalidResult,
    })
}

const AGENT_RPC_ERROR_DATA_MARKER: &str = "\nDBX_AGENT_ERROR_DATA:";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentSessionDisposition {
    Keep,
    Quarantine,
    ReplaceRuntime,
}

impl AgentSessionDisposition {
    fn as_str(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Quarantine => "quarantine",
            Self::ReplaceRuntime => "replace_runtime",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentErrorCategory {
    Connection,
    Sql,
    Resource,
    Protocol,
    Timeout,
    Canceled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentErrorStage {
    Request,
    Checkout,
    Connect,
    Validate,
    Execute,
    Fetch,
    Cancel,
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentOperationOutcome {
    NotStarted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentErrorContext {
    pub contract_version: u8,
    pub category: AgentErrorCategory,
    pub retryable: bool,
    pub session_disposition: AgentSessionDisposition,
    pub stage: AgentErrorStage,
    pub operation_outcome: AgentOperationOutcome,
    #[serde(default)]
    pub agent_session_id: Option<String>,
    #[serde(default)]
    pub sql_state: Option<String>,
    #[serde(default)]
    pub vendor_code: Option<i32>,
    #[serde(default)]
    pub exception_class: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LegacyAgentHints {
    pub category: Option<AgentErrorCategory>,
    pub retryable: Option<bool>,
    pub session_disposition: Option<AgentSessionDisposition>,
    pub stage: Option<AgentErrorStage>,
    pub operation_outcome: Option<AgentOperationOutcome>,
    pub agent_session_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContractViolationReason {
    MissingContractVersion,
    UnsupportedContractVersion,
    InvalidDataShape,
    InvalidSessionId,
    InvalidCombination,
    MissingResultOrError,
    InvalidResult,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentCallError {
    Structured { rpc_code: i64, message: String, context: AgentErrorContext },
    Legacy { rpc_code: Option<i64>, message: String, hints: LegacyAgentHints },
    ContractViolation { rpc_code: Option<i64>, message: String, reason: ContractViolationReason },
    Transport { message: String },
    Timeout { stage: AgentErrorStage, operation_outcome: AgentOperationOutcome },
    Canceled { stage: AgentErrorStage, operation_outcome: AgentOperationOutcome },
}

/// Decode an already-stringified Agent failure at the compatibility boundary.
///
/// Business modules must use this adapter instead of inspecting the legacy
/// `DBX_AGENT_ERROR_DATA` marker themselves. Callers must only use it after the
/// owning pool has been identified as an Agent pool.
pub fn agent_error_from_legacy(error: &str, expected_session_id: Option<&str>) -> AgentCallError {
    if error == "Query canceled" {
        return AgentCallError::Canceled {
            stage: AgentErrorStage::Cancel,
            operation_outcome: AgentOperationOutcome::Unknown,
        };
    }
    let lower = error.to_ascii_lowercase();
    if lower.starts_with("agent rpc call timed out") {
        return AgentCallError::Timeout {
            stage: AgentErrorStage::Execute,
            operation_outcome: AgentOperationOutcome::Unknown,
        };
    }
    legacy_agent_call_error(error.to_string(), expected_session_id)
}

/// Returns a typed error only when a mixed legacy path can prove the string
/// originated from the Agent call corridor.
pub fn try_agent_error_from_legacy(error: &str) -> Option<AgentCallError> {
    let lower = error.to_ascii_lowercase();
    let is_local_agent_failure = error == "Query canceled"
        || lower.starts_with("agent rpc call timed out")
        || lower.contains("agent stdin not available")
        || lower.contains("agent stdout not available")
        || lower.contains("agent runtime terminated")
        || lower.contains("agent runtime is unavailable")
        || lower.contains("agent runtime unavailable")
        || lower.contains("failed to write to agent stdin")
        || lower.contains("failed to flush agent stdin")
        || lower.contains("agent rpc task failed");
    (is_agent_rpc_response_error(error) || is_local_agent_failure).then(|| agent_error_from_legacy(error, None))
}

pub fn agent_recovery_decision(error: &str, scope: RecoveryScope) -> RecoveryDecision {
    RecoveryPolicy::decide(&agent_error_from_legacy(error, None), scope)
}

impl AgentCallError {
    pub fn into_legacy_string(self) -> String {
        match self {
            Self::Structured { rpc_code, message, context } => {
                let data = serde_json::json!({
                    "contractVersion": context.contract_version,
                    "category": category_name(context.category),
                    "retryable": context.retryable,
                    "sessionDisposition": context.session_disposition.as_str(),
                    "stage": stage_name(context.stage),
                    "operationOutcome": outcome_name(context.operation_outcome),
                    "agentSessionId": context.agent_session_id,
                    "sqlState": context.sql_state,
                    "vendorCode": context.vendor_code,
                    "exceptionClass": context.exception_class,
                });
                format_agent_rpc_error_parts(rpc_code, &message, Some(&data))
            }
            Self::Legacy { rpc_code, message, hints } => {
                let data = serde_json::json!({
                    "category": hints.category.map(category_name),
                    "retryable": hints.retryable,
                    "sessionDisposition": hints.session_disposition.map(|value| value.as_str()),
                    "stage": hints.stage.map(stage_name),
                    "operationOutcome": hints.operation_outcome.map(outcome_name),
                    "agentSessionId": hints.agent_session_id,
                });
                format_agent_rpc_error_parts(rpc_code.unwrap_or(-1), &message, Some(&data))
            }
            Self::ContractViolation { rpc_code, message, .. } => format_agent_rpc_error_parts(
                rpc_code.unwrap_or(-1),
                &message,
                Some(&serde_json::json!({ "contractVersion": 1 })),
            ),
            Self::Transport { message } => message,
            Self::Timeout { stage, .. } => format!("Agent RPC call timed out at {}", stage_name(stage)),
            Self::Canceled { .. } => "Query canceled".to_string(),
        }
    }

    fn into_legacy_string_with_session_id(self, agent_session_id: Option<&str>) -> String {
        let has_session_id = self.session_id().is_some();
        let message = self.into_legacy_string();
        match (has_session_id, agent_session_id) {
            (false, Some(agent_session_id)) => append_legacy_agent_session_id(&message, agent_session_id),
            _ => message,
        }
    }

    pub fn session_id(&self) -> Option<&str> {
        match self {
            Self::Structured { context, .. } => context.agent_session_id.as_deref(),
            Self::Legacy { hints, .. } => hints.agent_session_id.as_deref(),
            _ => None,
        }
    }

    pub fn session_disposition(&self) -> Option<AgentSessionDisposition> {
        match self {
            Self::Structured { context, .. } => Some(context.session_disposition),
            Self::Legacy { hints, .. } => hints.session_disposition,
            _ => None,
        }
    }

    pub fn category(&self) -> Option<AgentErrorCategory> {
        match self {
            Self::Structured { context, .. } => Some(context.category),
            Self::Legacy { hints, .. } => hints.category,
            Self::Timeout { .. } => Some(AgentErrorCategory::Timeout),
            Self::Canceled { .. } => Some(AgentErrorCategory::Canceled),
            Self::ContractViolation { .. } | Self::Transport { .. } => None,
        }
    }

    pub fn operation_outcome(&self) -> AgentOperationOutcome {
        match self {
            Self::Structured { context, .. } => context.operation_outcome,
            Self::Legacy { hints, .. } => hints.operation_outcome.unwrap_or(AgentOperationOutcome::Unknown),
            Self::Timeout { operation_outcome, .. } | Self::Canceled { operation_outcome, .. } => *operation_outcome,
            Self::ContractViolation { .. } | Self::Transport { .. } => AgentOperationOutcome::Unknown,
        }
    }

    fn with_legacy_session_id(mut self, agent_session_id: Option<&str>) -> Self {
        if let (Self::Legacy { hints, .. }, Some(agent_session_id)) = (&mut self, agent_session_id) {
            hints.agent_session_id.get_or_insert_with(|| agent_session_id.to_string());
        }
        self
    }
}

fn append_legacy_agent_session_id(error: &str, agent_session_id: &str) -> String {
    if let Some((header, data)) = error.rsplit_once(AGENT_RPC_ERROR_DATA_MARKER) {
        if let Some((mut data, suffix)) = parse_legacy_agent_error_data(data) {
            if let Some(object) = data.as_object_mut() {
                object.insert("agentSessionId".to_string(), Value::String(agent_session_id.to_string()));
                return format!("{header}{AGENT_RPC_ERROR_DATA_MARKER}{data}{suffix}");
            }
        }
    }
    format!("{error}{AGENT_RPC_ERROR_DATA_MARKER}{}", serde_json::json!({ "agentSessionId": agent_session_id }))
}

impl fmt::Display for AgentCallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Structured { message, .. } | Self::Legacy { message, .. } => f.write_str(message),
            Self::ContractViolation { message, .. } => write!(f, "Agent error contract violation: {message}"),
            Self::Transport { message } => f.write_str(message),
            Self::Timeout { stage, .. } => write!(f, "Agent RPC call timed out at {}", stage_name(*stage)),
            Self::Canceled { .. } => f.write_str("Query canceled"),
        }
    }
}

impl From<AgentCallError> for String {
    fn from(error: AgentCallError) -> Self {
        error.into_legacy_string()
    }
}

impl From<String> for AgentCallError {
    fn from(message: String) -> Self {
        Self::Transport { message }
    }
}

impl From<&str> for AgentCallError {
    fn from(message: &str) -> Self {
        Self::Transport { message: message.to_string() }
    }
}

fn parse_agent_call_error(
    error: &Value,
    strict_structured_errors: bool,
    expected_session_id: Option<&str>,
) -> AgentCallError {
    let rpc_code = error.get("code").and_then(Value::as_i64);
    let message = error.get("message").and_then(Value::as_str).unwrap_or("Unknown agent error").to_string();
    let data = error.get("data");

    if !strict_structured_errors {
        return AgentCallError::Legacy { rpc_code, message, hints: data.map(legacy_agent_hints).unwrap_or_default() };
    }

    let Some(data) = data.filter(|value| value.is_object()) else {
        return AgentCallError::ContractViolation {
            rpc_code,
            message,
            reason: ContractViolationReason::MissingContractVersion,
        };
    };
    match parse_structured_error_context(data, expected_session_id) {
        Ok(context) => AgentCallError::Structured { rpc_code: rpc_code.unwrap_or(-1), message, context },
        Err(reason) => AgentCallError::ContractViolation { rpc_code, message, reason },
    }
}

fn parse_pl_debug_call_error(
    error: &Value,
    strict_structured_errors: bool,
    expected_session_id: Option<&str>,
) -> AgentCallError {
    let classified = parse_agent_call_error(error, strict_structured_errors, expected_session_id);
    // This Java/OB extension is scoped to the fixed debugger channel. Ordinary
    // query recovery must keep rejecting resource/keep/unknown combinations.
    if let AgentCallError::ContractViolation {
        rpc_code,
        message,
        reason: ContractViolationReason::InvalidCombination,
    } = &classified
    {
        if let Some(context) =
            error.get("data").and_then(|data| serde_json::from_value::<AgentErrorContext>(data.clone()).ok())
        {
            if context.category == AgentErrorCategory::Resource
                && !context.retryable
                && context.session_disposition == AgentSessionDisposition::Keep
                && context.stage == AgentErrorStage::Execute
                && context.operation_outcome == AgentOperationOutcome::Unknown
                && context.sql_state.as_deref() == Some("HY001")
                && valid_agent_error_diagnostics(&context)
            {
                return AgentCallError::Structured {
                    rpc_code: rpc_code.unwrap_or(-1),
                    message: message.clone(),
                    context,
                };
            }
        }
    }
    classified
}

fn parse_structured_error_context(
    data: &Value,
    expected_session_id: Option<&str>,
) -> Result<AgentErrorContext, ContractViolationReason> {
    let Some(contract_version_value) = data.get("contractVersion") else {
        return Err(ContractViolationReason::MissingContractVersion);
    };
    let Some(contract_version) = contract_version_value.as_u64() else {
        return Err(ContractViolationReason::InvalidDataShape);
    };
    if contract_version != 1 {
        return Err(ContractViolationReason::UnsupportedContractVersion);
    }
    let context = serde_json::from_value::<AgentErrorContext>(data.clone())
        .map_err(|_| ContractViolationReason::InvalidDataShape)?;
    if context.contract_version != 1 {
        return Err(ContractViolationReason::UnsupportedContractVersion);
    }
    if let Some(expected_session_id) = expected_session_id {
        if context.agent_session_id.as_deref() != Some(expected_session_id) {
            return Err(ContractViolationReason::InvalidSessionId);
        }
    }
    if !valid_agent_error_combination(&context) {
        return Err(ContractViolationReason::InvalidCombination);
    }
    Ok(context)
}

fn legacy_agent_hints(data: &Value) -> LegacyAgentHints {
    LegacyAgentHints {
        category: data.get("category").and_then(|value| serde_json::from_value(value.clone()).ok()),
        retryable: data.get("retryable").and_then(Value::as_bool),
        session_disposition: match data.get("sessionDisposition").and_then(Value::as_str) {
            Some("keep") => Some(AgentSessionDisposition::Keep),
            Some("quarantine") => Some(AgentSessionDisposition::Quarantine),
            Some("replace_runtime") => Some(AgentSessionDisposition::ReplaceRuntime),
            _ => None,
        },
        stage: data.get("stage").and_then(|value| serde_json::from_value(value.clone()).ok()),
        operation_outcome: data.get("operationOutcome").and_then(|value| serde_json::from_value(value.clone()).ok()),
        agent_session_id: data.get("agentSessionId").and_then(Value::as_str).map(str::to_string),
    }
}

pub fn valid_agent_error_combination(context: &AgentErrorContext) -> bool {
    let expected_outcome = match context.stage {
        AgentErrorStage::Request | AgentErrorStage::Checkout | AgentErrorStage::Connect | AgentErrorStage::Validate => {
            AgentOperationOutcome::NotStarted
        }
        AgentErrorStage::Execute | AgentErrorStage::Fetch | AgentErrorStage::Cancel | AgentErrorStage::Close => {
            AgentOperationOutcome::Unknown
        }
    };
    if context.operation_outcome != expected_outcome {
        return false;
    }
    let valid_disposition = match context.category {
        AgentErrorCategory::Connection => context.session_disposition != AgentSessionDisposition::ReplaceRuntime,
        AgentErrorCategory::Sql => {
            matches!(
                context.stage,
                AgentErrorStage::Execute | AgentErrorStage::Fetch | AgentErrorStage::Cancel | AgentErrorStage::Close
            ) && context.session_disposition != AgentSessionDisposition::ReplaceRuntime
        }
        AgentErrorCategory::Resource => {
            context.session_disposition == AgentSessionDisposition::ReplaceRuntime
                || context.operation_outcome == AgentOperationOutcome::NotStarted
        }
        AgentErrorCategory::Protocol => {
            context.session_disposition != AgentSessionDisposition::ReplaceRuntime
                || context.operation_outcome == AgentOperationOutcome::Unknown
        }
        AgentErrorCategory::Timeout | AgentErrorCategory::Canceled => {
            context.session_disposition == AgentSessionDisposition::Quarantine
        }
    };
    if !valid_disposition {
        return false;
    }
    valid_agent_error_diagnostics(context)
}

fn valid_agent_error_diagnostics(context: &AgentErrorContext) -> bool {
    valid_ascii_diagnostic(context.sql_state.as_deref(), 16)
        && valid_ascii_diagnostic(context.exception_class.as_deref(), 160)
        && context.agent_session_id.as_deref().is_none_or(valid_ascii_identifier)
}

fn valid_ascii_diagnostic(value: Option<&str>, max_length: usize) -> bool {
    value.is_none_or(|value| {
        !value.is_empty() && value.len() <= max_length && value.bytes().all(|byte| byte.is_ascii_graphic())
    })
}

fn valid_ascii_identifier(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic())
}

pub fn category_name(category: AgentErrorCategory) -> &'static str {
    match category {
        AgentErrorCategory::Connection => "connection",
        AgentErrorCategory::Sql => "sql",
        AgentErrorCategory::Resource => "resource",
        AgentErrorCategory::Protocol => "protocol",
        AgentErrorCategory::Timeout => "timeout",
        AgentErrorCategory::Canceled => "canceled",
    }
}

pub fn stage_name(stage: AgentErrorStage) -> &'static str {
    match stage {
        AgentErrorStage::Request => "request",
        AgentErrorStage::Checkout => "checkout",
        AgentErrorStage::Connect => "connect",
        AgentErrorStage::Validate => "validate",
        AgentErrorStage::Execute => "execute",
        AgentErrorStage::Fetch => "fetch",
        AgentErrorStage::Cancel => "cancel",
        AgentErrorStage::Close => "close",
    }
}

pub fn outcome_name(outcome: AgentOperationOutcome) -> &'static str {
    match outcome {
        AgentOperationOutcome::NotStarted => "not_started",
        AgentOperationOutcome::Unknown => "unknown",
    }
}

fn agent_error_stage(method: &str) -> AgentErrorStage {
    match method {
        "handshake" => AgentErrorStage::Request,
        "connect" | "open_session" | "test_connection" => AgentErrorStage::Connect,
        "validate_connection" | "validate_session" => AgentErrorStage::Validate,
        "cancel_session" => AgentErrorStage::Cancel,
        "close_session" | "disconnect" | "shutdown" | "close_query_session" | "close_table_read_session" => {
            AgentErrorStage::Close
        }
        "fetch_query_page" | "fetch_table_read_page" => AgentErrorStage::Fetch,
        _ => AgentErrorStage::Execute,
    }
}

fn agent_operation_outcome(method: &str) -> AgentOperationOutcome {
    match agent_error_stage(method) {
        AgentErrorStage::Request | AgentErrorStage::Checkout | AgentErrorStage::Connect | AgentErrorStage::Validate => {
            AgentOperationOutcome::NotStarted
        }
        _ => AgentOperationOutcome::Unknown,
    }
}

fn format_agent_rpc_error(error: &Value) -> String {
    let message = error.get("message").and_then(Value::as_str).unwrap_or("Unknown agent error");
    let code = error.get("code").and_then(Value::as_i64).unwrap_or(-1);
    format_agent_rpc_error_parts(code, message, error.get("data").filter(|data| data.is_object()))
}

fn format_agent_rpc_error_parts(code: i64, message: &str, data: Option<&Value>) -> String {
    let mut formatted = format!("Agent RPC error ({code}): {message}");
    if let Some(data) = data {
        formatted.push_str(AGENT_RPC_ERROR_DATA_MARKER);
        formatted.push_str(&data.to_string());
    }
    formatted
}

fn deserialize_cached_agent_result<T: DeserializeOwned>(result: Result<Value, String>) -> Result<T, String> {
    result
        .and_then(|value| serde_json::from_value(value).map_err(|e| format!("Failed to deserialize agent result: {e}")))
}

fn fail_pending_requests(pending: &Arc<Mutex<HashMap<u64, PendingAgentResponse>>>, error: String) {
    let requests = std::mem::take(&mut *pending.lock().expect("agent pending response lock poisoned"));
    for (_, sender) in requests {
        let _ = sender.send(Err(error.clone()));
    }
}

pub const AGENT_PROTOCOL_VERSION: u32 = 2;
/// Internal marker appended to startup failures that security software may cause.
/// Desktop clients strip it and render a localized hint with the directory path.
pub const AGENT_STARTUP_TRUST_DIR_MARKER: &str = "DBX_AGENT_STARTUP_TRUST_DIR:";
const RPC_TIMEOUT_SECS: u64 = 30;
const STARTUP_TIMEOUT_SECS: u64 = 15;
const STDERR_TAIL_LINES: usize = 20;
const MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES: usize = 8;
const AGENT_STDOUT_NOISE_SAMPLE_LINES: usize = 3;
const AGENT_STDOUT_NOISE_SAMPLE_CHARS: usize = 160;
const MAX_AGENT_RESPONSE_BYTES: usize = 512 * 1024 * 1024;
const AGENT_EXIT_DIAGNOSTIC_WAIT_MS: u64 = 1_000;
const AGENT_EXIT_DIAGNOSTIC_POLL_MS: u64 = 10;
const AGENT_STARTUP_RETRY_DELAY_MS: u64 = 100;
const SHARED_RUNTIME_IDLE_GRACE_SECS: u64 = 30;
const AGENT_JAVA_OPTS_ENV: &str = "DBX_AGENT_JAVA_OPTS";

fn agent_json_rpc_response_id(response: &Value) -> Option<u64> {
    if response.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || (response.get("result").is_none() && response.get("error").is_none())
    {
        return None;
    }
    response.get("id").and_then(Value::as_u64)
}

/// Hierarchy scope of a table listing request.
#[derive(Debug, Default, Clone, Copy)]
pub struct AgentTableScope<'a> {
    /// Return only root tables (no partitions / child tables).
    pub page_table_roots: bool,
    /// Return only the child tables of this parent table.
    pub parent_name: Option<&'a str>,
}

pub struct AgentDriverClient {
    child: Option<Child>,
    stdin: Option<BufWriter<ChildStdin>>,
    stdout: Option<BufReader<ChildStdout>>,
    stderr_tail: Arc<Mutex<StderrTail>>,
    handshake: Option<AgentHandshake>,
    session_exact_metadata_identity: Option<bool>,
    next_id: u64,
    shared_runtime: Option<Arc<AgentRuntimeClient>>,
    agent_session_id: Option<String>,
    cached_query: Option<CachedAgentQuery>,
    connected_compatibility_mode: Option<String>,
    /// Driver-reported identifier quoting, captured once after connect.
    /// Keeping this on the client avoids a connection-info RPC on every query.
    identifier_quote: Option<String>,
    dedicated_transaction_query_cancel: bool,
}

/// Keeps serialized session RPC access separate from the process-level fail-stop handle.
/// A stuck RPC may hold `client` indefinitely, but it must never prevent terminating the
/// shared Agent runtime after the pool has been removed from routing.
pub struct PooledAgentClient {
    client: tokio::sync::Mutex<AgentDriverClient>,
    _tunnel_listener: Option<tokio_util::sync::DropGuard>,
    shared_runtime: Option<Arc<AgentRuntimeClient>>,
    agent_session_id: Option<String>,
    identifier_quote: Option<String>,
    compatibility_mode: Option<String>,
}

impl PooledAgentClient {
    pub fn new(client: AgentDriverClient) -> Self {
        let shared_runtime = client.shared_runtime.clone();
        let agent_session_id = client.agent_session_id.clone();
        let identifier_quote = client.identifier_quote.clone();
        Self {
            client: tokio::sync::Mutex::new(client),
            _tunnel_listener: None,
            shared_runtime,
            agent_session_id,
            identifier_quote,
            compatibility_mode: None,
        }
    }

    #[doc(hidden)]
    pub fn with_tunnel_listener(mut self, listener: Option<tokio_util::sync::DropGuard>) -> Self {
        self._tunnel_listener = listener;
        self
    }

    pub fn with_compatibility_mode(mut self, mode: Option<String>) -> Self {
        self.compatibility_mode = mode.filter(|value| !value.trim().is_empty());
        self
    }

    pub fn compatibility_mode(&self) -> Option<&str> {
        self.compatibility_mode.as_deref()
    }

    pub fn identifier_quote(&self) -> Option<&str> {
        self.identifier_quote.as_deref()
    }

    pub async fn lock(&self) -> tokio::sync::MutexGuard<'_, AgentDriverClient> {
        self.client.lock().await
    }

    pub fn try_lock(&self) -> Result<tokio::sync::MutexGuard<'_, AgentDriverClient>, tokio::sync::TryLockError> {
        self.client.try_lock()
    }

    pub fn shares_runtime_with(&self, other: &Self) -> bool {
        match (&self.shared_runtime, &other.shared_runtime) {
            (Some(runtime), Some(other_runtime)) => Arc::ptr_eq(runtime, other_runtime),
            _ => false,
        }
    }

    pub fn uses_runtime(&self, runtime: &Arc<AgentRuntimeClient>) -> bool {
        self.shared_runtime.as_ref().is_some_and(|current| Arc::ptr_eq(current, runtime))
    }

    pub fn matches_session_id(&self, session_id: &str) -> bool {
        self.agent_session_id.as_deref() == Some(session_id)
    }

    pub fn is_runtime_available(&self) -> bool {
        self.shared_runtime.as_ref().is_none_or(|runtime| !runtime.is_failed())
    }

    /// True when this client is attached to a multi-session shared agent process.
    pub fn uses_shared_runtime(&self) -> bool {
        self.shared_runtime.is_some()
    }

    /// Terminates a protocol-v2 shared runtime without waiting for the logical session lock.
    /// Legacy single-session clients can only be killed immediately when they are not busy.
    pub fn fail_stop(&self) -> bool {
        if let Some(runtime) = &self.shared_runtime {
            runtime.kill();
            return true;
        }
        match self.client.try_lock() {
            Ok(mut client) => {
                client.kill();
                true
            }
            Err(_) => false,
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq, Hash)]
pub struct AgentLaunchSpec {
    pub program: PathBuf,
    args: Vec<String>,
    // Only the Java builder knows which arguments DBX produced. Generic
    // launches are opaque, including values that look like a JAR or JVM flag.
    configured_java_args: Option<std::ops::Range<usize>>,
    pub working_dir: Option<PathBuf>,
    /// Extra environment variables handed to the agent process.
    ///
    /// This is part of the launch *identity*, not just the launch mechanics:
    /// [`crate::agent_runtime::shared_runtime_key`] includes it, so two launches
    /// that differ only in `env` get separate agent processes. That is what
    /// makes process-scoped Oracle Client settings (`NLS_LANG`) safe to set per
    /// connection instead of leaking across connections that share a process.
    pub env: Vec<(String, String)>,
}

impl fmt::Debug for AgentLaunchSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("AgentLaunchSpec").field(&launch_display(self)).finish()
    }
}

/// The Java launcher cannot open a jar through a verbatim path: `java -jar
/// \\?\D:\...\agent.jar` exits with "Could not find or load main class"
/// (#15318). A portable profile hits this because Windows `canonicalize`
/// answers with such a path and the agent directory is derived from it.
///
/// Return the plain spelling when the path has one. A `\\?\Volume{GUID}\...`
/// path has none, and a path past the legacy limit needs the prefix, so both
/// come back untouched.
#[cfg(target_os = "windows")]
fn java_compatible_path(path: &Path) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    /// Windows' legacy path limit, without the terminating NUL.
    const MAX_PLAIN_PATH_LEN: usize = 259;
    const VERBATIM_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const UNC_PREFIX: &[u16] = &[b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];

    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let Some(rest) = wide.strip_prefix(VERBATIM_PREFIX) else {
        return path.to_path_buf();
    };
    let plain = if let Some(unc) = rest.strip_prefix(UNC_PREFIX) {
        // `\\?\UNC\server\share` is the verbatim spelling of `\\server\share`.
        let mut plain = vec![b'\\' as u16, b'\\' as u16];
        plain.extend_from_slice(unc);
        plain
    } else if is_drive_path(rest) {
        rest.to_vec()
    } else {
        return path.to_path_buf();
    };
    // A non-verbatim path can normalize trailing dots and spaces to a
    // different directory. Preserve the original spelling in that case.
    let has_ambiguous_component = plain
        .split(|unit| *unit == u16::from(b'\\'))
        .any(|component| matches!(component.last(), Some(0x0020 | 0x002e)));
    if plain.len() > MAX_PLAIN_PATH_LEN || has_ambiguous_component {
        return path.to_path_buf();
    }
    PathBuf::from(OsString::from_wide(&plain))
}

/// `D:\...`: the only verbatim form besides UNC with a plain equivalent.
#[cfg(target_os = "windows")]
fn is_drive_path(wide: &[u16]) -> bool {
    wide.len() > 2 && matches!(wide[0], 0x41..=0x5A | 0x61..=0x7A) && wide[1] == b':' as u16 && wide[2] == b'\\' as u16
}

#[cfg(not(target_os = "windows"))]
fn java_compatible_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

impl AgentLaunchSpec {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self { program: program.into(), ..Self::default() }
    }

    pub fn java_jar(java_path: impl Into<PathBuf>, jar_path: impl AsRef<Path>) -> Self {
        Self::java_jar_with_extra_args(java_path, jar_path, &[])
    }

    pub fn java_jar_with_extra_args(
        java_path: impl Into<PathBuf>,
        jar_path: impl AsRef<Path>,
        extra_java_args: &[String],
    ) -> Self {
        let jar_path = jar_path.as_ref();
        let launch_jar_path = java_compatible_path(jar_path);
        let (args, configured_java_args) = build_agent_java_args(
            &launch_jar_path.to_string_lossy(),
            std::env::var(AGENT_JAVA_OPTS_ENV).ok().as_deref(),
            extra_java_args,
        );
        Self {
            program: java_path.into(),
            args,
            configured_java_args: Some(configured_java_args),
            working_dir: java_agent_working_dir(jar_path),
            env: Vec::new(),
        }
    }

    pub fn with_args(mut self, args: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.args = args.into_iter().map(Into::into).collect();
        self.configured_java_args = None;
        self
    }

    pub(crate) fn args(&self) -> &[String] {
        &self.args
    }

    pub fn with_working_dir(mut self, working_dir: impl Into<PathBuf>) -> Self {
        self.working_dir = Some(working_dir.into());
        self
    }

    /// Appends `env` after any entries already present.
    ///
    /// Later entries win when [`Self::env`] is applied to the child process,
    /// so callers can layer connection-level overrides on top of defaults.
    pub fn with_env(mut self, env: impl IntoIterator<Item = (String, String)>) -> Self {
        self.env.extend(env);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandshake {
    pub protocol_version: u32,
    pub agent_protocol_version: u32,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub pl_debug: Option<NativePlDebugContract>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlDebugContract {
    pub contract_version: u32,
    pub helper_objects: bool,
    #[serde(default)]
    pub set_value_operation_status: bool,
    #[serde(default)]
    pub execute_operation_status: bool,
    #[serde(default)]
    pub breakpoint_operation_status: bool,
}

impl AgentHandshake {
    pub fn supports(&self, capability: AgentCapability) -> bool {
        self.capabilities.iter().any(|value| value == capability.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentCapability {
    ZooKeeperEndpointRoutes,
    ExactMetadataIdentityV1,
    BlobBindStatementsV1,
    PlRoutineInspectV1,
    PlRoutineExecuteV2,
    Connect,
    TestConnection,
    Metadata,
    Query,
    PagedQuery,
    Transaction,
    Ddl,
    Kv,
    KvTtl,
    KvCas,
    KvListValues,
    KvStatus,
    KvHistory,
    EtcdCompaction,
    EtcdDefrag,
    EtcdWatch,
    EtcdLease,
    EtcdAuth,
    MongoDropDatabase,
    MongoCloneCollection,
    MongoRunCommand,
    MongoInsertDocuments,
    MongoReplaceDocument,
    MongoBulkWrite,
    MongoRenameCollection,
    MongoFindCursor,
    NativeJobLegacyV1,
    NativeJobSessionV1,
    NativeJobLegacyObV1,
    DatapumpV1,
    QueryPageBytesV1,
    MultiSession,
    StructuredErrorV1,
}

pub fn legacy_agent_call_error(error: String, agent_session_id: Option<&str>) -> AgentCallError {
    if !is_agent_rpc_response_error(&error) {
        return AgentCallError::Transport { message: error };
    }
    let (header, data, suffix) =
        error.rsplit_once(AGENT_RPC_ERROR_DATA_MARKER).map_or((error.as_str(), None, ""), |(header, data)| {
            match parse_legacy_agent_error_data(data) {
                Some((data, suffix)) => (header, Some(data), suffix),
                None => (header, None, ""),
            }
        });
    let header_with_suffix = (!suffix.is_empty()).then(|| format!("{header}{suffix}"));
    let header = header_with_suffix.as_deref().unwrap_or(header);
    let (rpc_code, message) = parse_agent_rpc_error_header(header);
    if let Some(data) = data.as_ref().filter(|data| data.get("contractVersion").is_some()) {
        return match parse_structured_error_context(data, agent_session_id) {
            Ok(context) => AgentCallError::Structured { rpc_code: rpc_code.unwrap_or(-1), message, context },
            Err(reason) => AgentCallError::ContractViolation { rpc_code, message, reason },
        };
    }
    let mut hints = data.as_ref().map(legacy_agent_hints).unwrap_or_default();
    if hints.category.is_none() && is_legacy_connection_message(&message) {
        hints.category = Some(AgentErrorCategory::Connection);
        hints.session_disposition.get_or_insert(AgentSessionDisposition::Quarantine);
    }
    AgentCallError::Legacy { rpc_code, message, hints }.with_legacy_session_id(agent_session_id)
}

fn parse_legacy_agent_error_data(data: &str) -> Option<(Value, &str)> {
    let mut values = serde_json::Deserializer::from_str(data).into_iter::<Value>();
    let value = values.next()?.ok()?;
    Some((value, &data[values.byte_offset()..]))
}

pub fn append_legacy_error_context(error: &str, context: &str) -> String {
    if error.contains(context) {
        return error.to_string();
    }
    if let Some((header, data)) = error.rsplit_once(AGENT_RPC_ERROR_DATA_MARKER) {
        return format!("{header}\n{context}{AGENT_RPC_ERROR_DATA_MARKER}{data}");
    }
    format!("{error}\n{context}")
}

fn is_legacy_connection_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "connection lost",
        "connection reset",
        "broken pipe",
        "communications link failure",
        "sqlrecoverableexception",
        "sqlnontransientconnectionexception",
        "sqltransientconnectionexception",
        "network communication",
        "网络通信异常",
        "通信异常",
        "关闭的连接",
        "连接已关闭",
        "not connected",
        "end of stream",
        "end-of-file",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn parse_agent_rpc_error_header(header: &str) -> (Option<i64>, String) {
    let Some(rest) = header.strip_prefix("Agent RPC error (") else {
        return (None, header.to_string());
    };
    let Some((code, message)) = rest.split_once("): ") else {
        return (None, header.to_string());
    };
    (code.parse().ok(), message.to_string())
}

impl AgentCapability {
    pub const ALL: [Self; 38] = [
        Self::ZooKeeperEndpointRoutes,
        Self::Connect,
        Self::TestConnection,
        Self::Metadata,
        Self::Query,
        Self::PagedQuery,
        Self::Transaction,
        Self::Ddl,
        Self::Kv,
        Self::KvTtl,
        Self::KvCas,
        Self::KvListValues,
        Self::KvStatus,
        Self::KvHistory,
        Self::EtcdCompaction,
        Self::EtcdDefrag,
        Self::EtcdWatch,
        Self::EtcdLease,
        Self::EtcdAuth,
        Self::MongoDropDatabase,
        Self::MongoCloneCollection,
        Self::MongoRunCommand,
        Self::MongoInsertDocuments,
        Self::MongoReplaceDocument,
        Self::MongoBulkWrite,
        Self::MongoRenameCollection,
        Self::MongoFindCursor,
        Self::NativeJobLegacyV1,
        Self::NativeJobSessionV1,
        Self::ExactMetadataIdentityV1,
        Self::DatapumpV1,
        Self::QueryPageBytesV1,
        Self::PlRoutineInspectV1,
        Self::PlRoutineExecuteV2,
        Self::MultiSession,
        Self::StructuredErrorV1,
        Self::BlobBindStatementsV1,
        Self::NativeJobLegacyObV1,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ZooKeeperEndpointRoutes => "zookeeper_endpoint_routes",
            Self::ExactMetadataIdentityV1 => "exact_metadata_identity_v1",
            Self::BlobBindStatementsV1 => "blob_bind_statements_v1",
            Self::PlRoutineInspectV1 => "pl_routine_inspect_v1",
            Self::PlRoutineExecuteV2 => "pl_routine_execute_v2",
            Self::NativeJobLegacyV1 => "native_job_legacy_v1",
            Self::NativeJobSessionV1 => "native_job_session_v1",
            Self::NativeJobLegacyObV1 => "native_job_legacy_ob_v1",
            Self::DatapumpV1 => "datapump_v1",
            Self::QueryPageBytesV1 => "query_page_bytes_v1",
            Self::Connect => "connect",
            Self::TestConnection => "test_connection",
            Self::Metadata => "metadata",
            Self::Query => "query",
            Self::PagedQuery => "paged_query",
            Self::Transaction => "transaction",
            Self::Ddl => "ddl",
            Self::Kv => "kv",
            Self::KvTtl => "kv_ttl",
            Self::KvCas => "kv_cas",
            Self::KvListValues => "kv_list_values",
            Self::KvStatus => "kv_status",
            Self::KvHistory => "kv_history",
            Self::EtcdCompaction => "etcd_compaction",
            Self::EtcdDefrag => "etcd_defrag",
            Self::EtcdWatch => "etcd_watch",
            Self::EtcdLease => "etcd_lease",
            Self::EtcdAuth => "etcd_auth",
            Self::MongoDropDatabase => "mongo_drop_database",
            Self::MongoCloneCollection => "mongo_clone_collection",
            Self::MongoRunCommand => "mongo_run_command",
            Self::MongoInsertDocuments => "mongo_insert_documents",
            Self::MongoReplaceDocument => "mongo_replace_document",
            Self::MongoBulkWrite => "mongo_bulk_write",
            Self::MongoRenameCollection => "mongo_rename_collection",
            Self::MongoFindCursor => "mongo_find_cursor",
            Self::MultiSession => "multi_session",
            Self::StructuredErrorV1 => "structured_error_v1",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMethod {
    Handshake,
    Connect,
    OpenSession,
    CloseSession,
    ValidateSession,
    CancelSession,
    TestConnection,
    ChangeExpiredPassword,
    ValidateConnection,
    ConnectionInfo,
    ListDatabases,
    ListSchemas,
    ListTables,
    ListObjects,
    ListDataTypes,
    ListXuguTablespaces,
    CompletionAssistantSearchV1,
    GetObjectSource,
    GetColumns,
    GetCustomTypeDetails,
    PlRoutineInspect,
    PlRoutineExecute,
    PlRoutineCancel,
    PlDebugInspect,
    ListIndexes,
    ListForeignKeys,
    ListTriggers,
    ListConstraints,
    ListPartitions,
    ListSubpartitions,
    GetTablePartitionStatus,
    GetTablePartitioning,
    GetTableDdl,
    ExecuteQuery,
    ExecuteQueryPage,
    FetchQueryPage,
    CloseQuerySession,
    ReadLargeValueChunk,
    ReleaseLargeValue,
    StartTableRead,
    FetchTableReadPage,
    CloseTableReadSession,
    GetExplainInfo,
    ExecuteBatch,
    ExecuteTransaction,
    BeginManualTransaction,
    CommitManualTransaction,
    RollbackManualTransaction,
    OracleDatapumpStart,
    OracleDatapumpStatus,
    OracleDatapumpStop,
    OracleDatapumpClose,
    Disconnect,
    Shutdown,
}

impl AgentMethod {
    pub const ALL: [Self; 48] = [
        Self::Handshake,
        Self::Connect,
        Self::OpenSession,
        Self::CloseSession,
        Self::ValidateSession,
        Self::CancelSession,
        Self::TestConnection,
        Self::ChangeExpiredPassword,
        Self::ValidateConnection,
        Self::ConnectionInfo,
        Self::ListDatabases,
        Self::ListSchemas,
        Self::ListTables,
        Self::ListObjects,
        Self::ListDataTypes,
        Self::CompletionAssistantSearchV1,
        Self::GetObjectSource,
        Self::GetTableDdl,
        Self::GetColumns,
        Self::ListIndexes,
        Self::ListForeignKeys,
        Self::ListTriggers,
        Self::ListConstraints,
        Self::ListPartitions,
        Self::ListSubpartitions,
        Self::GetTablePartitionStatus,
        Self::GetTablePartitioning,
        Self::ExecuteQuery,
        Self::ExecuteQueryPage,
        Self::FetchQueryPage,
        Self::CloseQuerySession,
        Self::ReadLargeValueChunk,
        Self::ReleaseLargeValue,
        Self::StartTableRead,
        Self::FetchTableReadPage,
        Self::CloseTableReadSession,
        Self::GetExplainInfo,
        Self::ExecuteBatch,
        Self::ExecuteTransaction,
        Self::BeginManualTransaction,
        Self::CommitManualTransaction,
        Self::RollbackManualTransaction,
        Self::OracleDatapumpStart,
        Self::OracleDatapumpStatus,
        Self::OracleDatapumpStop,
        Self::OracleDatapumpClose,
        Self::Disconnect,
        Self::Shutdown,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Handshake => "handshake",
            Self::Connect => "connect",
            Self::OpenSession => "open_session",
            Self::CloseSession => "close_session",
            Self::ValidateSession => "validate_session",
            Self::CancelSession => "cancel_session",
            Self::TestConnection => "test_connection",
            Self::ChangeExpiredPassword => "change_expired_password",
            Self::ValidateConnection => "validate_connection",
            Self::ConnectionInfo => "connection_info",
            Self::ListDatabases => "list_databases",
            Self::ListSchemas => "list_schemas",
            Self::ListTables => "list_tables",
            Self::ListObjects => "list_objects",
            Self::ListDataTypes => "list_data_types",
            Self::ListXuguTablespaces => "list_xugu_tablespaces",
            Self::CompletionAssistantSearchV1 => "completion_assistant_search_v1",
            Self::GetObjectSource => "get_object_source",
            Self::GetTableDdl => "get_table_ddl",
            Self::GetColumns => "get_columns",
            Self::GetCustomTypeDetails => "get_type_details",
            Self::PlRoutineInspect => "pl_routine_inspect",
            Self::PlRoutineExecute => "pl_routine_execute",
            Self::PlRoutineCancel => "pl_routine_cancel",
            Self::PlDebugInspect => "pl_debug_inspect",
            Self::ListIndexes => "list_indexes",
            Self::ListForeignKeys => "list_foreign_keys",
            Self::ListTriggers => "list_triggers",
            Self::ListConstraints => "list_constraints",
            Self::ListPartitions => "list_partitions",
            Self::ListSubpartitions => "list_subpartitions",
            Self::GetTablePartitionStatus => "get_table_partition_status",
            Self::GetTablePartitioning => "get_table_partitioning",
            Self::ExecuteQuery => "execute_query",
            Self::ExecuteQueryPage => "execute_query_page",
            Self::FetchQueryPage => "fetch_query_page",
            Self::CloseQuerySession => "close_query_session",
            Self::StartTableRead => "start_table_read",
            Self::FetchTableReadPage => "fetch_table_read_page",
            Self::CloseTableReadSession => "close_table_read_session",
            Self::ReadLargeValueChunk => "read_large_value_chunk",
            Self::ReleaseLargeValue => "release_large_value",
            Self::GetExplainInfo => "get_explain_info",
            Self::ExecuteBatch => "execute_batch",
            Self::ExecuteTransaction => "execute_transaction",
            Self::BeginManualTransaction => "begin_manual_transaction",
            Self::CommitManualTransaction => "commit_manual_transaction",
            Self::RollbackManualTransaction => "rollback_manual_transaction",
            Self::OracleDatapumpStart => "oracle_datapump_start",
            Self::OracleDatapumpStatus => "oracle_datapump_status",
            Self::OracleDatapumpStop => "oracle_datapump_stop",
            Self::OracleDatapumpClose => "oracle_datapump_close",
            Self::Disconnect => "disconnect",
            Self::Shutdown => "shutdown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConnectionInfo {
    #[serde(default)]
    pub identifier_quote: String,
    #[serde(default)]
    pub compatibility_mode: Option<String>,
    #[serde(default)]
    pub database_info: Option<DatabaseConnectionInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTableReadStartParams {
    pub sql: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub page_size: usize,
    pub max_rows: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetch_size: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTableReadPageParams {
    pub session_id: String,
    pub page_size: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTableReadCloseParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MongoAgentMethod {
    ListDatabases,
    ListCollections,
    FindDocuments,
    FindOne,
    ExplainFind,
    AggregateDocuments,
    FindDocumentsExtendedJson,
    CountDocuments,
    ServerVersion,
    CreateIndex,
    CreateUser,
    DropIndexes,
    DropCollection,
    CloneCollection,
    DropDatabase,
    InsertDocument,
    InsertDocuments,
    UpdateDocument,
    UpdateDocuments,
    ReplaceDocument,
    BulkWrite,
    RenameCollection,
    DeleteDocument,
    DeleteDocuments,
    RunCommand,
    StartFindCursor,
    FetchFindCursor,
    CloseFindCursor,
}

impl MongoAgentMethod {
    pub const ALL: [Self; 28] = [
        Self::ListDatabases,
        Self::ListCollections,
        Self::FindDocuments,
        Self::FindOne,
        Self::ExplainFind,
        Self::AggregateDocuments,
        Self::FindDocumentsExtendedJson,
        Self::CountDocuments,
        Self::ServerVersion,
        Self::CreateIndex,
        Self::CreateUser,
        Self::DropIndexes,
        Self::DropCollection,
        Self::CloneCollection,
        Self::DropDatabase,
        Self::InsertDocument,
        Self::InsertDocuments,
        Self::UpdateDocument,
        Self::UpdateDocuments,
        Self::ReplaceDocument,
        Self::BulkWrite,
        Self::RenameCollection,
        Self::DeleteDocument,
        Self::DeleteDocuments,
        Self::RunCommand,
        Self::StartFindCursor,
        Self::FetchFindCursor,
        Self::CloseFindCursor,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ListDatabases => "list_databases",
            Self::ListCollections => "list_collections",
            Self::FindDocuments => "find_documents",
            Self::FindOne => "find_one",
            Self::ExplainFind => "explain_find",
            Self::AggregateDocuments => "aggregate_documents",
            Self::FindDocumentsExtendedJson => "find_documents_extended_json",
            Self::CountDocuments => "count_documents",
            Self::ServerVersion => "server_version",
            Self::CreateIndex => "create_index",
            Self::CreateUser => "create_user",
            Self::DropIndexes => "drop_indexes",
            Self::DropCollection => "drop_collection",
            Self::CloneCollection => "clone_collection",
            Self::DropDatabase => "drop_database",
            Self::InsertDocument => "insert_document",
            Self::InsertDocuments => "insert_documents",
            Self::UpdateDocument => "update_document",
            Self::UpdateDocuments => "update_documents",
            Self::ReplaceDocument => "replace_document",
            Self::BulkWrite => "bulk_write",
            Self::RenameCollection => "rename_collection",
            Self::DeleteDocument => "delete_document",
            Self::DeleteDocuments => "delete_documents",
            Self::RunCommand => "run_command",
            Self::StartFindCursor => "start_find_cursor",
            Self::FetchFindCursor => "fetch_find_cursor",
            Self::CloseFindCursor => "close_find_cursor",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentKvMethod {
    ListPrefix,
    Get,
    Put,
    Delete,
    Rename,
    History,
    Status,
    Compact,
    Defrag,
    WatchStart,
    WatchPoll,
    WatchStop,
    LeaseList,
    LeaseGet,
    LeaseGrant,
    LeaseKeepalive,
    LeaseRevoke,
    AuthUserList,
    AuthUserGet,
    AuthUserAdd,
    AuthUserDelete,
    AuthUserChangePassword,
    AuthUserGrantRole,
    AuthUserRevokeRole,
    AuthRoleList,
    AuthRoleGet,
    AuthRoleAdd,
    AuthRoleDelete,
    AuthRoleGrantPermission,
    AuthRoleRevokePermission,
}

impl AgentKvMethod {
    pub const ALL: [Self; 30] = [
        Self::ListPrefix,
        Self::Get,
        Self::Put,
        Self::Delete,
        Self::Rename,
        Self::History,
        Self::Status,
        Self::Compact,
        Self::Defrag,
        Self::WatchStart,
        Self::WatchPoll,
        Self::WatchStop,
        Self::LeaseList,
        Self::LeaseGet,
        Self::LeaseGrant,
        Self::LeaseKeepalive,
        Self::LeaseRevoke,
        Self::AuthUserList,
        Self::AuthUserGet,
        Self::AuthUserAdd,
        Self::AuthUserDelete,
        Self::AuthUserChangePassword,
        Self::AuthUserGrantRole,
        Self::AuthUserRevokeRole,
        Self::AuthRoleList,
        Self::AuthRoleGet,
        Self::AuthRoleAdd,
        Self::AuthRoleDelete,
        Self::AuthRoleGrantPermission,
        Self::AuthRoleRevokePermission,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ListPrefix => "kv_list_prefix",
            Self::Get => "kv_get",
            Self::Put => "kv_put",
            Self::Delete => "kv_delete",
            Self::Rename => "kv_rename",
            Self::History => "kv_history",
            Self::Status => "kv_status",
            Self::Compact => "etcd_compact",
            Self::Defrag => "etcd_defrag",
            Self::WatchStart => "etcd_watch_start",
            Self::WatchPoll => "etcd_watch_poll",
            Self::WatchStop => "etcd_watch_stop",
            Self::LeaseList => "etcd_lease_list",
            Self::LeaseGet => "etcd_lease_get",
            Self::LeaseGrant => "etcd_lease_grant",
            Self::LeaseKeepalive => "etcd_lease_keepalive_once",
            Self::LeaseRevoke => "etcd_lease_revoke",
            Self::AuthUserList => "etcd_auth_user_list",
            Self::AuthUserGet => "etcd_auth_user_get",
            Self::AuthUserAdd => "etcd_auth_user_add",
            Self::AuthUserDelete => "etcd_auth_user_delete",
            Self::AuthUserChangePassword => "etcd_auth_user_change_password",
            Self::AuthUserGrantRole => "etcd_auth_user_grant_role",
            Self::AuthUserRevokeRole => "etcd_auth_user_revoke_role",
            Self::AuthRoleList => "etcd_auth_role_list",
            Self::AuthRoleGet => "etcd_auth_role_get",
            Self::AuthRoleAdd => "etcd_auth_role_add",
            Self::AuthRoleDelete => "etcd_auth_role_delete",
            Self::AuthRoleGrantPermission => "etcd_auth_role_grant_permission",
            Self::AuthRoleRevokePermission => "etcd_auth_role_revoke_permission",
        }
    }
}

struct StderrTail {
    lines: VecDeque<String>,
    capacity: usize,
    finished: bool,
}

impl Default for StderrTail {
    fn default() -> Self {
        Self::with_capacity(STDERR_TAIL_LINES)
    }
}

impl StderrTail {
    fn with_capacity(capacity: usize) -> Self {
        Self { lines: VecDeque::with_capacity(capacity), capacity, finished: false }
    }

    /// Marks the tail as drained: the collector reached EOF, so no line can
    /// arrive later and a snapshot is final.
    fn mark_finished(&mut self) {
        self.finished = true;
    }

    fn finished(&self) -> bool {
        self.finished
    }

    fn push_line(&mut self, line: String) {
        if self.capacity == 0 {
            return;
        }
        while self.lines.len() >= self.capacity {
            self.lines.pop_front();
        }
        self.lines.push_back(line.trim_end().to_string());
    }

    fn snapshot(&self) -> String {
        self.lines.iter().filter(|line| !line.trim().is_empty()).cloned().collect::<Vec<_>>().join("\n")
    }
}

struct ReadyAgentProcess {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<Mutex<StderrTail>>,
    startup_exit: Option<StartupChildExit>,
}

struct ChildStartupGuard {
    child: Option<Child>,
    armed: bool,
    startup_exit: Option<StartupChildExit>,
}

impl std::ops::Deref for ChildStartupGuard {
    type Target = Child;

    fn deref(&self) -> &Child {
        self.child.as_ref().expect("startup child already transferred")
    }
}

impl std::ops::DerefMut for ChildStartupGuard {
    fn deref_mut(&mut self) -> &mut Child {
        self.child.as_mut().expect("startup child already transferred")
    }
}

impl Drop for ChildStartupGuard {
    fn drop(&mut self) {
        if self.armed {
            if let Some(child) = self.child.take() {
                terminate_and_reap_shared_agent(
                    Arc::new(Mutex::new(child)),
                    Arc::new(AtomicBool::new(false)),
                    Arc::new(AtomicBool::new(false)),
                    self.startup_exit.take(),
                );
            }
        }
    }
}

impl ChildStartupGuard {
    fn startup_error(&mut self, error: String, stderr_tail: &Arc<Mutex<StderrTail>>) -> String {
        if self.armed {
            let status = child_exit_status(self);
            format_agent_process_error(&error, status, &stderr_tail_snapshot(stderr_tail))
        } else {
            clean_up_failed_agent_startup(error, self, stderr_tail)
        }
    }
}

fn startup_remaining(deadline: Instant) -> Result<Duration, String> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(|| "Agent startup deadline exceeded".to_string())
}

async fn spawn_ready_agent_process_before(
    launch: &AgentLaunchSpec,
    deadline: Instant,
    startup: Option<&StartupCleanupGuard>,
) -> Result<ReadyAgentProcess, String> {
    startup_remaining(deadline).map_err(|cause| with_launch_command(cause, &launch_display(launch)))?;
    match spawn_ready_agent_process_once_internal(launch, Some(deadline), startup).await {
        Ok(process) => Ok(process),
        Err(failure) if failure.retryable => {
            let delay = Duration::from_millis(AGENT_STARTUP_RETRY_DELAY_MS);
            if startup_remaining(deadline).map_err(|cause| with_launch_command(cause, &launch_display(launch)))?
                <= delay
            {
                return Err(with_launch_command(
                    "Agent startup deadline exceeded".to_string(),
                    &launch_display(launch),
                ));
            }
            tokio::time::sleep(delay).await;
            startup_remaining(deadline).map_err(|cause| with_launch_command(cause, &launch_display(launch)))?;
            spawn_ready_agent_process_once_internal(launch, Some(deadline), startup)
                .await
                .map_err(|failure| failure.message)
        }
        Err(failure) => Err(failure.message),
    }
}

async fn spawn_ready_agent_process(launch: &AgentLaunchSpec) -> Result<ReadyAgentProcess, String> {
    match spawn_ready_agent_process_once(launch).await {
        Ok(process) => Ok(process),
        Err(failure) if failure.retryable => {
            log::warn!("[agent] process exited before startup handshake; retrying once: {}", failure.message);
            tokio::time::sleep(Duration::from_millis(AGENT_STARTUP_RETRY_DELAY_MS)).await;
            spawn_ready_agent_process_once(launch).await.map_err(|failure| failure.message)
        }
        Err(failure) => Err(failure.message),
    }
}

async fn spawn_ready_agent_process_once(launch: &AgentLaunchSpec) -> Result<ReadyAgentProcess, AgentStartupFailure> {
    spawn_ready_agent_process_once_internal(launch, None, None).await
}

async fn spawn_ready_agent_process_once_internal(
    launch: &AgentLaunchSpec,
    deadline: Option<Instant>,
    startup: Option<&StartupCleanupGuard>,
) -> Result<ReadyAgentProcess, AgentStartupFailure> {
    if let Some(deadline) = deadline {
        startup_remaining(deadline).map_err(|cause| startup_deadline_failure(cause, launch))?;
    }
    let mut child = ChildStartupGuard {
        child: Some(spawn_agent_process(launch)?),
        armed: deadline.is_some(),
        startup_exit: startup.map(StartupCleanupGuard::child_started),
    };
    let child_stdin = child.stdin.take().ok_or("Failed to capture agent stdin")?;
    let child_stdout = child.stdout.take().ok_or("Failed to capture agent stdout")?;
    let child_stderr = child.stderr.take().ok_or("Failed to capture agent stderr")?;
    let stderr_tail = Arc::new(Mutex::new(StderrTail::default()));
    start_stderr_collector(child_stderr, stderr_tail.clone());

    let startup_timeout = match deadline {
        Some(deadline) => startup_remaining(deadline)
            .map_err(|cause| startup_deadline_failure(cause, launch))?
            .min(Duration::from_secs(STARTUP_TIMEOUT_SECS)),
        None => Duration::from_secs(STARTUP_TIMEOUT_SECS),
    };
    let mut stdout = BufReader::new(child_stdout);
    let startup_result = tokio::time::timeout(
        startup_timeout,
        tokio::task::spawn_blocking(move || loop {
            let line = read_agent_line(&mut stdout, "startup line")?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(value) if value.get("ready") == Some(&Value::Bool(true)) => return Ok(stdout),
                Ok(_) => return Err(format!("Agent did not send ready signal, got: {line}")),
                Err(_) => log::warn!("[agent:stdout] ignoring non-JSON line during startup: {trimmed}"),
            }
        }),
    )
    .await;

    let stdout = match startup_result {
        Ok(Ok(Ok(stdout))) => stdout,
        Ok(Ok(Err(cause))) => {
            // Drain first: the veto and the report must read the same tail, and
            // `startup_error` only waits for the collector when no deadline is
            // armed.
            let retryable = agent_startup_is_retryable_after_draining(&cause, &stderr_tail, deadline).await;
            let message = child.startup_error(cause, &stderr_tail);
            return Err(startup_failure(retryable, message, launch));
        }
        Ok(Err(error)) => {
            let message = child.startup_error(format!("Agent startup task failed: {error}"), &stderr_tail);
            return Err(startup_failure(false, message, launch));
        }
        Err(_) => {
            let message = child.startup_error(
                if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    "Agent startup deadline exceeded".to_string()
                } else {
                    format!("Agent startup timed out ({STARTUP_TIMEOUT_SECS}s)")
                },
                &stderr_tail,
            );
            return Err(startup_failure(false, message, launch));
        }
    };

    if let Some(deadline) = deadline {
        startup_remaining(deadline).map_err(|cause| startup_deadline_failure(cause, launch))?;
    }
    Ok(ReadyAgentProcess {
        child: child.child.take().expect("startup child already transferred"),
        stdin: BufWriter::new(child_stdin),
        stdout,
        stderr_tail,
        startup_exit: child.startup_exit.take(),
    })
}

fn clean_up_failed_agent_startup(error: String, child: &mut Child, stderr_tail: &Arc<Mutex<StderrTail>>) -> String {
    let error = format_agent_startup_error(&error, child, stderr_tail);
    if matches!(child.try_wait(), Ok(None)) {
        let _ = child.kill();
    }
    let _ = child.wait();
    error
}

fn is_retryable_agent_startup_error(error: &str) -> bool {
    // Anchored to the producer's own wording: a cause such as `Agent did not send
    // ready signal, got: {"detail": "… end of stream"}` embeds agent output and
    // must not read as a premature EOF.
    error.strip_prefix(AGENT_STARTUP_EOF_PREFIX).is_some_and(|rest| rest.starts_with(AGENT_STARTUP_EOF_TAIL))
}

/// Decides whether one more spawn could succeed.
///
/// The cause decides: only a premature EOF may be retried. The stderr tail can
/// veto that decision when it names a deterministic failure (an old runtime),
/// but it can never turn a non-retryable cause into a retry — the tail, like the
/// rendered command, is text the agent process controls.
fn agent_startup_is_retryable(cause: &str, stderr_tail: &Arc<Mutex<StderrTail>>) -> bool {
    if !is_retryable_agent_startup_error(cause) {
        return false;
    }
    agent_process_error_hint(&stderr_tail_snapshot(stderr_tail).snapshot()).is_none()
}

/// Decides whether one more spawn could succeed, after the stderr collector
/// has finished filling the tail.
///
/// `start_stderr_collector` owns its own thread and `startup_error` waits for it
/// only when no deadline is armed — and the retry path always arms one. Without
/// this bounded wait a deterministic failure (an old runtime) would be classified
/// from a tail that is still empty and retried once, which is exactly what the
/// veto exists to prevent. The collector marks the tail finished at EOF, so this
/// waits for that signal rather than for a fixed grace period, and yields to the
/// executor while it waits.
async fn agent_startup_is_retryable_after_draining(
    cause: &str,
    stderr_tail: &Arc<Mutex<StderrTail>>,
    deadline: Option<Instant>,
) -> bool {
    // A cause that can never be retried does not need the tail: a live agent keeps
    // its stderr open, so waiting would burn the whole grace period for a `false`
    // that is already known.
    if !is_retryable_agent_startup_error(cause) {
        return false;
    }
    let grace_deadline = Instant::now() + Duration::from_millis(AGENT_STDERR_DRAIN_GRACE_MS);
    // A child can close stdout while keeping stderr open. The diagnostic
    // grace period must share the caller's budget with startup and retries.
    let drain_deadline = deadline.map_or(grace_deadline, |end| end.min(grace_deadline));
    while !stderr_tail_finished(stderr_tail) {
        let remaining = drain_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        tokio::time::sleep(remaining.min(Duration::from_millis(10))).await;
    }
    agent_startup_is_retryable(cause, stderr_tail)
}

/// A startup failure, classified before any diagnostic text is appended.
///
/// The cause is the only thing that can *grant* a retry: the rendered command
/// contains argv that a custom `agent-launch.json` controls, so a path that
/// happens to read "end of stream" must not decide whether the agent is
/// respawned. The stderr tail may still veto a retry it can prove pointless.
struct AgentStartupFailure {
    message: String,
    retryable: bool,
}

/// A startup failure is only actionable when the report says which program and
/// which jar actually ran: a stale jar, a custom launch config and a second data
/// directory all look identical from the stderr tail alone.
fn startup_failure(retryable: bool, message: String, launch: &AgentLaunchSpec) -> AgentStartupFailure {
    AgentStartupFailure { retryable, message: with_launch_command(message, &launch_display(launch)) }
}

/// A deadline miss is never retried, but it still names the command that ran.
fn startup_deadline_failure(cause: String, launch: &AgentLaunchSpec) -> AgentStartupFailure {
    AgentStartupFailure { retryable: false, message: with_launch_command(cause, &launch_display(launch)) }
}

impl From<String> for AgentStartupFailure {
    fn from(message: String) -> Self {
        Self { retryable: false, message }
    }
}

impl From<&str> for AgentStartupFailure {
    fn from(message: &str) -> Self {
        Self { retryable: false, message: message.to_string() }
    }
}

/// Outcome of one blocking agent RPC read: the restored stdout reader, the
/// deserialized result (or error) and the JSON-RPC id the reply carried.
type AgentResponseOutcome<T> = (BufReader<ChildStdout>, Result<T, String>, Option<u64>);

impl AgentDriverClient {
    /// Spawn an agent process and wait for it to signal readiness.
    ///
    /// Agents can be Java JARs, native executables, or script runtimes as long as
    /// they speak the DBX stdin/stdout JSON-RPC protocol.
    /// Blocks (async) until the agent writes `{"ready":true}` to stdout.
    pub async fn spawn(launch: AgentLaunchSpec) -> Result<Self, String> {
        let ReadyAgentProcess { child, stdin, stdout, stderr_tail, .. } = spawn_ready_agent_process(&launch).await?;

        Ok(Self {
            child: Some(child),
            stdin: Some(stdin),
            stdout: Some(stdout),
            stderr_tail,
            handshake: None,
            session_exact_metadata_identity: None,
            next_id: 0,
            shared_runtime: None,
            agent_session_id: None,
            cached_query: None,
            connected_compatibility_mode: None,
            identifier_quote: None,
            dedicated_transaction_query_cancel: false,
        })
    }

    pub fn shared_session(runtime: Arc<AgentRuntimeClient>, agent_session_id: String) -> Self {
        Self {
            child: None,
            stdin: None,
            stdout: None,
            stderr_tail: runtime.stderr_tail.clone(),
            handshake: Some(runtime.handshake().clone()),
            session_exact_metadata_identity: None,
            next_id: 0,
            shared_runtime: Some(runtime),
            agent_session_id: Some(agent_session_id),
            cached_query: None,
            connected_compatibility_mode: None,
            identifier_quote: None,
            dedicated_transaction_query_cancel: false,
        }
    }

    /// Send a JSON-RPC 2.0 request and wait for the response.
    pub async fn call<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<T, String> {
        let agent_session_id = self.agent_session_id.clone();
        self.call_typed(method, params)
            .await
            .map_err(|error| error.into_legacy_string_with_session_id(agent_session_id.as_deref()))
    }

    pub async fn call_typed<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_timeout(method, params, Some(Duration::from_secs(RPC_TIMEOUT_SECS))).await
    }

    /// Send a JSON-RPC 2.0 request and wait for the response.
    /// `None` disables the client-side RPC timeout for long-running query calls.
    pub async fn call_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let agent_session_id = self.agent_session_id.clone();
        self.call_typed_with_timeout(method, params, timeout_duration)
            .await
            .map_err(|error| error.into_legacy_string_with_session_id(agent_session_id.as_deref()))
    }

    pub async fn call_typed_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_timeout_and_cancel(method, params, timeout_duration, None).await
    }

    /// Send a JSON-RPC 2.0 request and wait for the response.
    /// If cancellation happens while a response is pending, kill the agent
    /// process because the stdio stream cannot safely skip that response.
    pub async fn call_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        let agent_session_id = self.agent_session_id.clone();
        self.call_typed_with_timeout_and_cancel(method, params, timeout_duration, cancel_token)
            .await
            .map_err(|error| error.into_legacy_string_with_session_id(agent_session_id.as_deref()))
    }

    pub async fn call_typed_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: &str,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        if matches!(method, "connect" | "open_session" | "disconnect" | "close_session" | "shutdown") {
            self.identifier_quote = None;
            self.connected_compatibility_mode = None;
        }
        validate_zookeeper_route_capability(self.handshake.as_ref(), method, &params)?;
        if let Some(runtime) = &self.shared_runtime {
            let agent_session_id = self.agent_session_id.clone();
            let mut params = params;
            if method != AgentMethod::Handshake.as_str()
                && method != AgentMethod::TestConnection.as_str()
                && method != AgentMethod::Shutdown.as_str()
            {
                let session_id = agent_session_id.as_ref().ok_or("Shared Agent session id is missing")?;
                params
                    .as_object_mut()
                    .ok_or_else(|| "Agent RPC parameters must be an object".to_string())?
                    .insert("agentSessionId".to_string(), Value::String(session_id.clone()));
            }
            return runtime
                .call_typed(method, params, timeout_duration, cancel_token)
                .await
                .map_err(|error| error.with_legacy_session_id(agent_session_id.as_deref()));
        }
        // A caller can drop a call before its response arrives (query cancellation). The
        // response reader left with that call never comes back, so a request written now
        // would be served while nothing reads its reply. Only an abandoned call leaves
        // stdin open without a reader; kill() and shutdown() both close stdin first.
        if self.stdin.is_some() && self.stdout.is_none() {
            self.kill();
            return Err(AgentCallError::Transport {
                message: "Agent call was canceled before its response arrived".to_string(),
            });
        }
        self.next_id += 1;
        let id = self.next_id;

        let request_line = serialize_agent_request(id, method, &params)
            .map_err(|e| format!("Failed to serialize JSON-RPC request: {e}"))?;

        // A dedicated SQL Server query must remain cancellable even before
        // the Agent consumes its JSON request. Keep other clients unchanged.
        let mut timeout_duration = timeout_duration;
        let write_result = if self.dedicated_transaction_query_cancel && method == AgentMethod::ExecuteQuery.as_str() {
            if cancel_token.as_ref().is_some_and(CancellationToken::is_cancelled) {
                self.kill();
                return Err(AgentCallError::Canceled {
                    stage: agent_error_stage(method),
                    operation_outcome: agent_operation_outcome(method),
                });
            }
            let started = Instant::now();
            let mut writer = self.stdin.take().ok_or("Agent stdin not available")?;
            let mut write_task = tokio::task::spawn_blocking(move || {
                let result = writer
                    .write_all(request_line.as_bytes())
                    .and_then(|_| writer.write_all(b"\n"))
                    .and_then(|_| writer.flush())
                    .map_err(|e| format!("Failed to write to agent stdin: {e}"));
                (writer, result)
            });
            let result = tokio::select! {
                // If the entire request is known to have been sent, restore the
                // writer so cancellation can use JDBC cancel_session below.
                biased;
                result = &mut write_task => result,
                _ = async {
                    if let Some(token) = &cancel_token { token.cancelled().await; }
                    else { std::future::pending::<()>().await; }
                } => {
                    // A partial JSON frame cannot be followed by another RPC.
                    self.kill();
                    return Err(AgentCallError::Canceled {
                        stage: agent_error_stage(method), operation_outcome: agent_operation_outcome(method),
                    });
                },
                _ = async {
                    if let Some(duration) = timeout_duration { tokio::time::sleep(duration).await; }
                    else { std::future::pending::<()>().await; }
                } => {
                    self.kill();
                    return Err(AgentCallError::Timeout {
                        stage: agent_error_stage(method), operation_outcome: agent_operation_outcome(method),
                    });
                },
            };
            let (writer, result) = match result {
                Ok(result) => result,
                Err(error) => {
                    self.kill();
                    return Err(AgentCallError::Transport { message: format!("Agent write task failed: {error}") });
                }
            };
            self.stdin = Some(writer);
            // Sending and receiving share one deadline, without granting a
            // second timeout after a slow but successful write.
            timeout_duration = timeout_duration.map(|duration| duration.saturating_sub(started.elapsed()));
            result
        } else {
            let writer = self.stdin.as_mut().ok_or("Agent stdin not available")?;
            writer
                .write_all(request_line.as_bytes())
                .map_err(|e| format!("Failed to write to agent stdin: {e}"))
                .and_then(|_| {
                    writer.write_all(b"\n").map_err(|e| format!("Failed to write newline to agent stdin: {e}"))
                })
                .and_then(|_| writer.flush().map_err(|e| format!("Failed to flush agent stdin: {e}")))
        };
        if let Err(e) = write_result {
            return Err(AgentCallError::Transport { message: self.format_agent_process_error(&e) });
        }

        // Read response from stdout (blocking, with timeout)
        let mut reader = self.stdout.take().ok_or("Agent stdout not available")?;

        let mut response_task = tokio::task::spawn_blocking(move || {
            let (line, resp) = match read_agent_json_response(&mut reader) {
                Ok(response) => response,
                Err(e) => return (reader, Err(e), None),
            };

            let response_id = agent_json_rpc_response_id(&resp);
            let result = if let Some(err) = resp.get("error") {
                Err(format_agent_rpc_error(err))
            } else if let Some(result_val) = take_agent_result(resp) {
                serde_json::from_value::<T>(result_val).map_err(|e| format!("Failed to deserialize agent result: {e}"))
            } else {
                Err(format!("Agent response missing both 'result' and 'error': {line}"))
            };

            (reader, result, response_id)
        });
        let (returned_reader, result, _) = match (timeout_duration, cancel_token) {
            (Some(duration), Some(token)) => {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => {
                        self.kill_after_dedicated_transaction_query_cancel(method, id, &mut response_task).await;
                        return Err(AgentCallError::Canceled {
                            stage: agent_error_stage(method),
                            operation_outcome: agent_operation_outcome(method),
                        });
                    }
                    result = tokio::time::timeout(duration, &mut response_task) => match result {
                        Ok(result) => result,
                        Err(_) => {
                            self.kill_after_dedicated_transaction_query_cancel(method, id, &mut response_task).await;
                            return Err(AgentCallError::Timeout {
                                stage: agent_error_stage(method),
                                operation_outcome: agent_operation_outcome(method),
                            });
                        }
                    },
                }
            }
            (Some(duration), None) => match tokio::time::timeout(duration, &mut response_task).await {
                Ok(result) => result,
                Err(_) => {
                    self.kill_after_dedicated_transaction_query_cancel(method, id, &mut response_task).await;
                    return Err(AgentCallError::Timeout {
                        stage: agent_error_stage(method),
                        operation_outcome: agent_operation_outcome(method),
                    });
                }
            },
            (None, Some(token)) => {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => {
                        self.kill_after_dedicated_transaction_query_cancel(method, id, &mut response_task).await;
                        return Err(AgentCallError::Canceled {
                            stage: agent_error_stage(method),
                            operation_outcome: agent_operation_outcome(method),
                        });
                    }
                    result = &mut response_task => result,
                }
            }
            (None, None) => response_task.await,
        }
        .map_err(|e| AgentCallError::Transport { message: format!("Agent RPC task failed: {e}") })?;

        let _ = self.stdout.insert(returned_reader);
        result
            .map_err(
                |error| {
                    if is_agent_rpc_response_error(&error) {
                        error
                    } else {
                        self.format_agent_process_error(&error)
                    }
                },
            )
            .map_err(|error| legacy_agent_call_error(error, self.agent_session_id.as_deref()))
    }

    /// Opt in only for isolated transaction clients using the v2 JDBC server.
    /// Ordinary clients keep their existing immediate fail-stop behavior.
    pub fn enable_dedicated_transaction_query_cancellation(&mut self) {
        self.dedicated_transaction_query_cancel = true;
    }

    async fn kill_after_dedicated_transaction_query_cancel<T: Send + 'static>(
        &mut self,
        method: &str,
        query_id: u64,
        response_task: &mut tokio::task::JoinHandle<AgentResponseOutcome<T>>,
    ) {
        if self.dedicated_transaction_query_cancel
            && method == AgentMethod::ExecuteQuery.as_str()
            && self.handshake.as_ref().is_some_and(|handshake| {
                handshake.protocol_version >= 2 && handshake.supports(AgentCapability::MultiSession)
            })
        {
            self.next_id += 1;
            let cancel_id = self.next_id;
            // MultiSessionJsonRpcServer routes connect() clients to this singleton
            // session. Its cancellation path does not acquire the executing RPC lock.
            let request = serde_json::json!({
                "jsonrpc": "2.0", "id": cancel_id, "method": "cancel_session",
                "params": { "agentSessionId": "__legacy__" },
            });
            if let Some(mut writer) = self.stdin.take() {
                // Moving the writer lets the independent child handle force kill
                // even if a full stdin pipe blocks the write. Never restore stdin.
                let _ = tokio::time::timeout(Duration::from_secs(5), async {
                    let writer = tokio::task::spawn_blocking(move || {
                        writeln!(writer, "{request}").and_then(|_| writer.flush())?;
                        Ok::<_, std::io::Error>(writer)
                    })
                    .await
                    .map_err(|_| ())?
                    .map_err(|_| ())?;
                    // Keep stdin open until the replies arrive: EOF can make the
                    // Agent exit before JDBC cancellation reaches the server.
                    let (mut reader, _, first_id) = (&mut *response_task).await.map_err(|_| ())?;
                    tokio::task::spawn_blocking(move || {
                        let mut query_seen = first_id == Some(query_id);
                        let mut cancel_seen = first_id == Some(cancel_id);
                        while !query_seen || !cancel_seen {
                            let (_, response) = read_agent_json_response(&mut reader)?;
                            match agent_json_rpc_response_id(&response) {
                                Some(id) if id == query_id => query_seen = true,
                                Some(id) if id == cancel_id => cancel_seen = true,
                                _ => {} // JSON logs and duplicate/unrelated ACKs cannot end the grace.
                            }
                        }
                        Ok::<(), String>(())
                    })
                    .await
                    .map_err(|_| ())?
                    .map_err(|_| ())?;
                    drop(writer);
                    Ok::<(), ()>(())
                })
                .await;
            }
        }
        // Cancellation always discards this connection, even after both replies.
        // On an unresponsive Agent, killing also unblocks the stdio worker tasks.
        self.kill();
    }

    pub async fn call_method<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
    ) -> Result<T, String> {
        self.call(method.as_str(), params).await
    }

    pub async fn call_method_typed<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
    ) -> Result<T, AgentCallError> {
        self.call_typed(method.as_str(), params).await
    }

    pub async fn call_method_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_with_timeout(method.as_str(), params, timeout_duration).await
    }

    pub async fn call_method_typed_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_timeout(method.as_str(), params, timeout_duration).await
    }

    pub async fn call_method_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.call_with_timeout_and_cancel(method.as_str(), params, timeout_duration, cancel_token).await
    }

    pub async fn call_method_typed_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentMethod,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.call_typed_with_timeout_and_cancel(method.as_str(), params, timeout_duration, cancel_token).await
    }

    pub async fn connect(&mut self, params: Value) -> Result<Value, String> {
        let result = self.call_method(AgentMethod::Connect, params).await?;
        self.apply_connect_result(&result);
        Ok(result)
    }

    pub(crate) fn apply_connect_result(&mut self, result: &Value) {
        self.session_exact_metadata_identity = result.get("exactMetadataIdentity").and_then(Value::as_bool);
        self.set_identifier_quote(result.get("identifierQuote").and_then(Value::as_str).map(str::to_owned));
        self.connected_compatibility_mode = result
            .get("compatibilityMode")
            .and_then(Value::as_str)
            .filter(|mode| !mode.trim().is_empty())
            .map(str::to_owned);
    }

    pub async fn open_session(&mut self, agent_session_id: &str, mut params: Value) -> Result<Value, String> {
        params
            .as_object_mut()
            .ok_or_else(|| "Agent session parameters must be an object".to_string())?
            .insert("agentSessionId".to_string(), Value::String(agent_session_id.to_string()));
        self.call_method(AgentMethod::OpenSession, params).await
    }

    pub async fn close_session(&mut self, agent_session_id: &str) -> Result<Value, String> {
        self.call_method(AgentMethod::CloseSession, serde_json::json!({ "agentSessionId": agent_session_id })).await
    }

    pub async fn validate_session(
        &mut self,
        agent_session_id: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<Value, String> {
        self.call_method_with_timeout(
            AgentMethod::ValidateSession,
            serde_json::json!({ "agentSessionId": agent_session_id }),
            timeout_duration,
        )
        .await
    }

    pub async fn test_connection(&mut self, params: Value) -> Result<Value, String> {
        self.call_method(AgentMethod::TestConnection, params).await
    }

    pub async fn validate_connection(&mut self, timeout_duration: Option<Duration>) -> Result<Value, String> {
        self.call_method_with_timeout(AgentMethod::ValidateConnection, serde_json::json!({}), timeout_duration).await
    }

    pub async fn validate_connection_typed(
        &mut self,
        timeout_duration: Option<Duration>,
    ) -> Result<Value, AgentCallError> {
        self.call_method_typed_with_timeout(AgentMethod::ValidateConnection, serde_json::json!({}), timeout_duration)
            .await
    }

    pub async fn connection_info(&mut self, timeout_duration: Option<Duration>) -> Result<AgentConnectionInfo, String> {
        self.call_method_with_timeout(AgentMethod::ConnectionInfo, serde_json::json!({}), timeout_duration).await
    }

    /// Identifier quoting is fixed when the agent opens the session.
    pub fn identifier_quote(&self) -> Option<&str> {
        self.identifier_quote.as_deref()
    }

    pub fn connected_compatibility_mode(&self) -> Option<&str> {
        self.connected_compatibility_mode.as_deref()
    }

    pub fn set_identifier_quote(&mut self, identifier_quote: Option<String>) {
        self.identifier_quote = identifier_quote.filter(|quote| !quote.trim().is_empty());
    }

    pub async fn disconnect(&mut self) -> Result<Value, String> {
        self.invalidate_cached_query();
        if self.shared_runtime.is_some() {
            // A manual transaction can close its session before the detached
            // pool finishes cleanup. Closing it again must not be reported as
            // a runtime failure and terminate unrelated shared sessions.
            let Some(session_id) = self.agent_session_id.clone() else {
                return Ok(Value::Null);
            };
            let result =
                self.call_method(AgentMethod::CloseSession, serde_json::json!({ "agentSessionId": session_id })).await;
            if result.is_ok() {
                if let Some(runtime) = &self.shared_runtime {
                    AgentRuntimeClient::decrement_session_count(runtime);
                }
                self.agent_session_id = None;
            }
            return result;
        }
        self.call_method(AgentMethod::Disconnect, serde_json::json!({})).await
    }

    pub async fn list_databases<T: DeserializeOwned + Send + 'static>(
        &mut self,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(AgentMethod::ListDatabases, serde_json::json!({}), timeout_duration).await
    }

    pub async fn list_schemas<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_schemas_filtered(database, None, false, timeout_duration).await
    }

    pub async fn list_schemas_filtered<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        visible_schemas: Option<&[String]>,
        show_system_schemas: bool,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = serde_json::json!({ "database": database });
        if let Some(visible_schemas) = visible_schemas {
            params["visible_schemas"] = serde_json::json!(visible_schemas);
        }
        if show_system_schemas {
            params["show_system_schemas"] = serde_json::Value::Bool(true);
        }
        self.call_method_with_timeout(AgentMethod::ListSchemas, params, timeout_duration).await
    }

    pub async fn list_tables<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_tables_filtered(database, schema, None, timeout_duration).await
    }

    pub async fn list_tables_filtered<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        object_types: Option<&[String]>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_tables_constrained(database, schema, None, None, None, object_types, timeout_duration).await
    }

    pub async fn list_tables_constrained<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        filter: Option<&str>,
        limit: Option<usize>,
        offset: Option<usize>,
        object_types: Option<&[String]>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_tables_scoped(
            database,
            schema,
            filter,
            limit,
            offset,
            object_types,
            AgentTableScope::default(),
            timeout_duration,
        )
        .await
    }

    /// `list_tables_constrained` plus a hierarchy scope. Agents that do not know a
    /// scope field ignore it and return the unscoped list, so callers must be able
    /// to cope with (and post-filter) that answer.
    pub async fn list_tables_scoped<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        filter: Option<&str>,
        limit: Option<usize>,
        offset: Option<usize>,
        object_types: Option<&[String]>,
        scope: AgentTableScope<'_>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = agent_schema_params(database, schema);
        if scope.page_table_roots {
            params["page_table_roots"] = serde_json::json!(true);
        }
        if let Some(parent_name) = scope.parent_name.map(str::trim).filter(|name| !name.is_empty()) {
            params["parent_name"] = serde_json::json!(parent_name);
        }
        if let Some(filter) = filter.map(str::trim).filter(|filter| !filter.is_empty()) {
            params["filter"] = serde_json::json!(filter);
        }
        if let Some(limit) = limit {
            params["limit"] = serde_json::json!(limit);
        }
        if let Some(offset) = offset {
            params["offset"] = serde_json::json!(offset);
        }
        if let Some(object_types) = object_types {
            params["object_types"] = serde_json::json!(object_types);
            // Agent drivers (hive-go, oracle-go, etc.) read the object-type
            // filter from a camelCase field; keep both spellings so existing
            // agents don't need a coordinated rollout.
            params["objectTypes"] = serde_json::json!(object_types);
        }
        self.call_method_with_timeout(AgentMethod::ListTables, params, timeout_duration).await
    }

    pub async fn list_objects<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_objects_constrained(database, schema, None, None, None, None, timeout_duration).await
    }

    pub async fn list_objects_constrained<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        filter: Option<&str>,
        limit: Option<usize>,
        offset: Option<usize>,
        object_types: Option<&[String]>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_objects_with_options(
            database,
            schema,
            filter,
            limit,
            offset,
            object_types,
            &Default::default(),
            timeout_duration,
        )
        .await
    }

    pub async fn list_objects_with_options<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        filter: Option<&str>,
        limit: Option<usize>,
        offset: Option<usize>,
        object_types: Option<&[String]>,
        options: &dbx_types::oracle_trigger::MetadataReadOptions,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = agent_schema_params(database, schema);
        if let Some(filter) = filter.map(str::trim).filter(|filter| !filter.is_empty()) {
            params["filter"] = serde_json::json!(filter);
        }
        if let Some(limit) = limit {
            params["limit"] = serde_json::json!(limit);
        }
        if let Some(offset) = offset {
            params["offset"] = serde_json::json!(offset);
        }
        if let Some(object_types) = object_types {
            params["object_types"] = serde_json::json!(object_types);
            params["objectTypes"] = serde_json::json!(object_types);
        }
        options.apply_to(&mut params);
        self.call_method_with_timeout(AgentMethod::ListObjects, params, timeout_duration).await
    }

    pub async fn list_data_types<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListDataTypes,
            serde_json::json!({ "database": database }),
            timeout_duration,
        )
        .await
    }

    pub async fn list_xugu_tablespaces<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let params = database
            .filter(|database| !database.trim().is_empty())
            .map(|database| serde_json::json!({ "database": database }))
            .unwrap_or_else(|| serde_json::json!({}));
        self.call_method_with_timeout(AgentMethod::ListXuguTablespaces, params, timeout_duration).await
    }

    pub async fn completion_assistant_search<T: DeserializeOwned + Send + 'static>(
        &mut self,
        request: &crate::types::CompletionAssistantRequest,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::CompletionAssistantSearchV1,
            serde_json::to_value(request).map_err(|e| e.to_string())?,
            timeout_duration,
        )
        .await
    }

    pub async fn get_object_source<T: DeserializeOwned + Send + 'static, K: Serialize>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &K,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.get_object_source_for_relation(database, schema, name, object_type, None, timeout_duration).await
    }

    pub async fn get_object_source_for_relation<T: DeserializeOwned + Send + 'static, K: Serialize>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &K,
        relation_name: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.get_object_source_with_identity(database, schema, name, object_type, None, relation_name, timeout_duration)
            .await
    }

    pub async fn get_object_source_with_identity<T: DeserializeOwned + Send + 'static, K: Serialize>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &K,
        signature: Option<&str>,
        relation_name: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::GetObjectSource,
            agent_object_source_params_with_identity(database, schema, name, object_type, signature, relation_name),
            timeout_duration,
        )
        .await
    }

    pub async fn get_object_source_with_options<T: DeserializeOwned + Send + 'static, K: Serialize>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &K,
        signature: Option<&str>,
        relation_name: Option<&str>,
        options: &dbx_types::oracle_trigger::MetadataReadOptions,
        include_source_origin: bool,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params =
            agent_object_source_params_with_identity(database, schema, name, object_type, signature, relation_name);
        options.apply_to(&mut params);
        if include_source_origin {
            params["include_source_origin"] = serde_json::json!(true);
        }
        self.call_method_with_timeout(AgentMethod::GetObjectSource, params, timeout_duration).await
    }

    pub async fn get_object_source_with_origin<T: DeserializeOwned + Send + 'static, K: Serialize>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        object_type: &K,
        signature: Option<&str>,
        relation_name: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.get_object_source_with_options(
            database,
            schema,
            name,
            object_type,
            signature,
            relation_name,
            &dbx_types::oracle_trigger::MetadataReadOptions::default(),
            true,
            timeout_duration,
        )
        .await
    }

    pub async fn get_columns<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.get_columns_in_context(database, schema, table, None, timeout_duration).await
    }

    pub async fn get_columns_in_context<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        current_schema: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = agent_schema_table_params(database, schema, table);
        if let Some(current_schema) = current_schema {
            params["current_schema"] = serde_json::json!(current_schema);
        }
        self.call_method_with_timeout(AgentMethod::GetColumns, params, timeout_duration).await
    }

    pub async fn get_custom_type_details<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        name: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::GetCustomTypeDetails,
            agent_type_details_params(database, schema, name),
            timeout_duration,
        )
        .await
    }

    pub async fn get_table_comment<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_with_timeout(
            "get_table_comment",
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn list_indexes<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListIndexes,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn list_foreign_keys<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListForeignKeys,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn list_triggers<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.list_triggers_with_options(database, schema, table, &Default::default(), timeout_duration).await
    }

    pub async fn list_triggers_with_options<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        options: &dbx_types::oracle_trigger::MetadataReadOptions,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = agent_schema_table_params(database, schema, table);
        options.apply_to(&mut params);
        self.call_method_with_timeout(AgentMethod::ListTriggers, params, timeout_duration).await
    }

    pub async fn list_constraints<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListConstraints,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn list_partitions<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListPartitions,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn list_subpartitions<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::ListSubpartitions,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn get_table_partition_status<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::GetTablePartitionStatus,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn get_table_partitioning<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(
            AgentMethod::GetTablePartitioning,
            agent_schema_table_params(database, schema, table),
            timeout_duration,
        )
        .await
    }

    pub async fn get_table_ddl<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.get_table_ddl_with_options(database, schema, table, false, timeout_duration).await
    }

    pub async fn get_table_ddl_with_options<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
        schema: &str,
        table: &str,
        portable: bool,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let mut params = agent_schema_table_params(database, schema, table);
        params["portable"] = serde_json::json!(portable);
        self.call_method_with_timeout(AgentMethod::GetTableDdl, params, timeout_duration).await
    }

    pub async fn execute_query<T: DeserializeOwned + Send + 'static>(&mut self, params: Value) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::ExecuteQuery, params).await
    }

    pub async fn execute_query_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout(AgentMethod::ExecuteQuery, params, timeout_duration).await
    }

    pub async fn execute_query_typed_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        self.invalidate_cached_query();
        self.call_method_typed_with_timeout(AgentMethod::ExecuteQuery, params, timeout_duration).await
    }

    pub async fn execute_query_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout_and_cancel(AgentMethod::ExecuteQuery, params, timeout_duration, cancel_token)
            .await
    }

    pub async fn execute_query_typed_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.invalidate_cached_query();
        self.call_method_typed_with_timeout_and_cancel(
            AgentMethod::ExecuteQuery,
            params,
            timeout_duration,
            cancel_token,
        )
        .await
    }

    pub async fn execute_query_cached_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        cache_key: String,
        cache_ttl: Duration,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        let now = Instant::now();
        if let Some(cached) = self.cached_query.as_ref() {
            if cached.key == cache_key && cached.expires_at > now {
                return deserialize_cached_agent_result(cached.result.clone());
            }
        }

        self.cached_query = None;
        let result = self.call_method_with_timeout::<Value>(AgentMethod::ExecuteQuery, params, timeout_duration).await;
        self.cached_query =
            Some(CachedAgentQuery { key: cache_key, expires_at: Instant::now() + cache_ttl, result: result.clone() });
        deserialize_cached_agent_result(result)
    }

    pub async fn execute_query_page<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::ExecuteQueryPage, params).await
    }

    pub async fn execute_query_page_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout(AgentMethod::ExecuteQueryPage, params, timeout_duration).await
    }

    pub async fn execute_query_page_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout_and_cancel(AgentMethod::ExecuteQueryPage, params, timeout_duration, cancel_token)
            .await
    }

    pub async fn execute_query_page_typed_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.invalidate_cached_query();
        self.call_method_typed_with_timeout_and_cancel(
            AgentMethod::ExecuteQueryPage,
            params,
            timeout_duration,
            cancel_token,
        )
        .await
    }

    pub async fn fetch_query_page<T: DeserializeOwned + Send + 'static>(&mut self, params: Value) -> Result<T, String> {
        self.call_method(AgentMethod::FetchQueryPage, params).await
    }

    pub async fn fetch_query_page_with_timeout<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.call_method_with_timeout(AgentMethod::FetchQueryPage, params, timeout_duration).await
    }

    pub async fn fetch_query_page_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.call_method_with_timeout_and_cancel(AgentMethod::FetchQueryPage, params, timeout_duration, cancel_token)
            .await
    }

    pub async fn fetch_query_page_typed_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, AgentCallError> {
        self.call_method_typed_with_timeout_and_cancel(
            AgentMethod::FetchQueryPage,
            params,
            timeout_duration,
            cancel_token,
        )
        .await
    }

    pub async fn get_explain_info<T: DeserializeOwned + Send + 'static>(&mut self, params: Value) -> Result<T, String> {
        self.call_method(AgentMethod::GetExplainInfo, params).await
    }

    /// Estimated-plan RPC with the same session cancellation contract as queries.
    pub async fn get_explain_info_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.call_method_with_timeout_and_cancel(AgentMethod::GetExplainInfo, params, timeout_duration, cancel_token)
            .await
    }

    pub async fn close_query_session<T: DeserializeOwned + Send + 'static>(
        &mut self,
        session_id: &str,
    ) -> Result<T, String> {
        self.call_method(AgentMethod::CloseQuerySession, agent_close_query_session_params(session_id)).await
    }

    pub async fn start_table_read<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: AgentTableReadStartParams,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::StartTableRead, serde_json::to_value(params).map_err(|e| e.to_string())?).await
    }

    pub async fn start_table_read_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: AgentTableReadStartParams,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout_and_cancel(
            AgentMethod::StartTableRead,
            serde_json::to_value(params).map_err(|e| e.to_string())?,
            timeout_duration,
            cancel_token,
        )
        .await
    }

    pub async fn fetch_table_read_page<T: DeserializeOwned + Send + 'static>(
        &mut self,
        session_id: &str,
        page_size: usize,
    ) -> Result<T, String> {
        self.call_method(
            AgentMethod::FetchTableReadPage,
            serde_json::to_value(AgentTableReadPageParams { session_id: session_id.to_string(), page_size })
                .map_err(|e| e.to_string())?,
        )
        .await
    }

    pub async fn fetch_table_read_page_with_timeout_and_cancel<T: DeserializeOwned + Send + 'static>(
        &mut self,
        session_id: &str,
        page_size: usize,
        timeout_duration: Option<Duration>,
        cancel_token: Option<CancellationToken>,
    ) -> Result<T, String> {
        self.call_method_with_timeout_and_cancel(
            AgentMethod::FetchTableReadPage,
            serde_json::to_value(AgentTableReadPageParams { session_id: session_id.to_string(), page_size })
                .map_err(|e| e.to_string())?,
            timeout_duration,
            cancel_token,
        )
        .await
    }

    pub async fn close_table_read_session<T: DeserializeOwned + Send + 'static>(
        &mut self,
        session_id: &str,
    ) -> Result<T, String> {
        self.call_method(
            AgentMethod::CloseTableReadSession,
            serde_json::to_value(AgentTableReadCloseParams { session_id: session_id.to_string() })
                .map_err(|e| e.to_string())?,
        )
        .await
    }

    pub async fn execute_transaction<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        statements: &[String],
        schema: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout(
            AgentMethod::ExecuteTransaction,
            agent_statements_with_timeout_params(database, statements, schema, timeout_duration),
            timeout_duration,
        )
        .await
    }

    pub async fn execute_transaction_typed<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        statements: &[String],
        schema: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        self.invalidate_cached_query();
        self.call_method_typed_with_timeout(
            AgentMethod::ExecuteTransaction,
            agent_statements_with_timeout_params(database, statements, schema, timeout_duration),
            timeout_duration,
        )
        .await
    }

    pub async fn begin_manual_transaction<T: DeserializeOwned + Send + 'static>(
        &mut self,
        schema: Option<&str>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::BeginManualTransaction, agent_manual_transaction_params(schema)).await
    }

    pub async fn commit_manual_transaction<T: DeserializeOwned + Send + 'static>(&mut self) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::CommitManualTransaction, serde_json::json!({})).await
    }

    pub async fn rollback_manual_transaction<T: DeserializeOwned + Send + 'static>(&mut self) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method(AgentMethod::RollbackManualTransaction, serde_json::json!({})).await
    }

    pub async fn execute_batch<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        statements: &[String],
        schema: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, String> {
        self.invalidate_cached_query();
        self.call_method_with_timeout(
            AgentMethod::ExecuteBatch,
            agent_statements_with_timeout_params(database, statements, schema, timeout_duration),
            timeout_duration,
        )
        .await
    }

    pub async fn execute_batch_typed<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        statements: &[String],
        schema: Option<&str>,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        self.invalidate_cached_query();
        self.call_method_typed_with_timeout(
            AgentMethod::ExecuteBatch,
            agent_statements_with_timeout_params(database, statements, schema, timeout_duration),
            timeout_duration,
        )
        .await
    }

    pub async fn execute_blob_bound_typed<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: Option<&str>,
        previews: &[String],
        bound: &[dbx_types::types::BlobBoundStatement],
        schema: Option<&str>,
        use_transaction: bool,
        timeout_duration: Option<Duration>,
    ) -> Result<T, AgentCallError> {
        dbx_types::types::validate_blob_bound_statements(previews, bound)?;
        if !self.handshake.as_ref().is_some_and(|handshake| handshake.supports(AgentCapability::BlobBindStatementsV1)) {
            return Err("This Agent does not support bound BLOB saves; update the Agent before saving.".into());
        }
        self.invalidate_cached_query();
        let mut params = agent_transaction_params(database, previews, schema);
        params["boundStatements"] = serde_json::to_value(bound).map_err(|error| error.to_string())?;
        params["queryTimeoutSecs"] =
            serde_json::json!(timeout_duration.map(|duration| duration.as_secs().max(1)).unwrap_or(30));
        self.call_method_typed_with_timeout(
            if use_transaction { AgentMethod::ExecuteTransaction } else { AgentMethod::ExecuteBatch },
            params,
            timeout_duration,
        )
        .await
    }

    fn invalidate_cached_query(&mut self) {
        self.cached_query = None;
    }

    pub async fn call_mongo_method<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: MongoAgentMethod,
        params: Value,
    ) -> Result<T, String> {
        self.call(method.as_str(), params).await
    }

    pub async fn call_kv_method<T: DeserializeOwned + Send + 'static>(
        &mut self,
        method: AgentKvMethod,
        params: Value,
    ) -> Result<T, String> {
        self.call(method.as_str(), params).await
    }

    pub async fn mongo_list_databases<T: DeserializeOwned + Send + 'static>(&mut self) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::ListDatabases, serde_json::json!({})).await
    }

    pub async fn mongo_list_collections<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::ListCollections, mongo_database_params(database)).await
    }

    /// Request collection metadata while accepting old Agents that still
    /// return the historical string array and ignore `include_types`.
    pub async fn mongo_list_collection_specs<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
    ) -> Result<T, String> {
        self.call_mongo_method(
            MongoAgentMethod::ListCollections,
            serde_json::json!({ "database": database, "include_types": true }),
        )
        .await
    }

    pub async fn mongo_find_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::FindDocuments, params).await
    }

    pub async fn mongo_find_one<T: DeserializeOwned + Send + 'static>(&mut self, params: Value) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::FindOne, params).await
    }

    pub async fn mongo_explain_find<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::ExplainFind, params).await
    }

    pub async fn mongo_aggregate_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::AggregateDocuments, params).await
    }

    /// Calls the Mongo agent read method that returns MongoDB relaxed Extended JSON.
    pub async fn mongo_find_documents_extended_json<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::FindDocumentsExtendedJson, params).await
    }

    pub async fn mongo_count_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::CountDocuments, params).await
    }

    pub async fn mongo_server_version<T: DeserializeOwned + Send + 'static>(
        &mut self,
        database: &str,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::ServerVersion, mongo_database_params(database)).await
    }

    pub async fn mongo_run_command<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::RunCommand, params).await
    }

    pub async fn mongo_create_index<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::CreateIndex, params).await
    }

    pub async fn mongo_create_user<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::CreateUser, params).await
    }

    pub async fn mongo_drop_indexes<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::DropIndexes, params).await
    }

    pub async fn mongo_drop_collection<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::DropCollection, params).await
    }

    pub async fn mongo_clone_collection<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::CloneCollection, params).await
    }

    pub async fn mongo_drop_database<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::DropDatabase, params).await
    }

    pub async fn mongo_insert_document<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::InsertDocument, params).await
    }

    pub async fn mongo_insert_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::InsertDocuments, params).await
    }

    pub async fn mongo_start_find_cursor<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::StartFindCursor, params).await
    }

    pub async fn mongo_fetch_find_cursor<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::FetchFindCursor, params).await
    }

    pub async fn mongo_close_find_cursor<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::CloseFindCursor, params).await
    }

    pub async fn mongo_update_document<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::UpdateDocument, params).await
    }

    pub async fn mongo_update_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::UpdateDocuments, params).await
    }

    pub async fn mongo_replace_document<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::ReplaceDocument, params).await
    }

    pub async fn mongo_bulk_write<T: DeserializeOwned + Send + 'static>(&mut self, params: Value) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::BulkWrite, params).await
    }

    pub async fn mongo_rename_collection<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::RenameCollection, params).await
    }

    pub async fn mongo_delete_document<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::DeleteDocument, params).await
    }

    pub async fn mongo_delete_documents<T: DeserializeOwned + Send + 'static>(
        &mut self,
        params: Value,
    ) -> Result<T, String> {
        self.call_mongo_method(MongoAgentMethod::DeleteDocuments, params).await
    }

    pub async fn try_optional_handshake(&mut self, app_version: &str) -> Option<AgentHandshake> {
        match self.call_method::<AgentHandshake>(AgentMethod::Handshake, agent_handshake_params(app_version)).await {
            Ok(handshake) => {
                log::info!(
                    "[agent] handshake complete: protocol={}, agent_protocol={}, capabilities={:?}",
                    handshake.protocol_version,
                    handshake.agent_protocol_version,
                    handshake.capabilities
                );
                self.handshake = Some(handshake.clone());
                Some(handshake)
            }
            Err(err) if is_unsupported_handshake_error(&err) => {
                log::info!("[agent] handshake unsupported by this driver; continuing with legacy protocol");
                None
            }
            Err(err) => {
                log::warn!("[agent] handshake failed; continuing with legacy protocol: {err}");
                None
            }
        }
    }

    pub fn handshake(&self) -> Option<&AgentHandshake> {
        self.handshake.as_ref()
    }

    pub fn supports_capability(&self, capability: AgentCapability) -> bool {
        agent_supports_capability(self.handshake.as_ref(), capability)
            && (capability != AgentCapability::ExactMetadataIdentityV1
                || self.session_exact_metadata_identity != Some(false))
    }

    pub async fn inspect_pl_routine(&mut self, target: Value) -> Result<Value, String> {
        if !self.supports_capability(AgentCapability::PlRoutineInspectV1) {
            return Err("This agent does not support ordinary routine signature inspection".into());
        }
        self.call_with_timeout(
            "pl_routine_inspect",
            serde_json::json!({ "target": target }),
            Some(Duration::from_secs(30)),
        )
        .await
    }

    /// Send a shutdown message to the agent and wait for the process to exit.
    pub async fn shutdown(&mut self) {
        if self.shared_runtime.is_some() {
            let _ = self.disconnect().await;
            return;
        }
        // Try to send a shutdown RPC; ignore errors if the agent is already gone
        let shutdown_result: Result<Value, String> = self.call_method(AgentMethod::Shutdown, Value::Null).await;
        if let Err(e) = &shutdown_result {
            log::warn!("Agent shutdown RPC failed: {e}");
        }

        // Drop stdin to signal EOF
        self.stdin.take();

        // Wait for the child to exit
        let Some(child) = self.child.as_mut() else { return };
        match child.wait() {
            Ok(status) => log::info!("Agent process exited with {status}"),
            Err(e) => log::warn!("Failed to wait for agent process: {e}"),
        }
    }

    /// Forcefully kill the agent process.
    pub fn kill(&mut self) {
        if let Some(runtime) = &self.shared_runtime {
            runtime.kill();
            return;
        }
        self.stdin.take();
        self.stdout.take();
        let Some(child) = self.child.as_mut() else { return };
        if let Err(e) = child.kill() {
            log::warn!("Failed to kill agent process: {e}");
        }
        // Reap the child to avoid zombie processes.
        // Use try_wait() with a timeout instead of blocking wait() to avoid
        // hanging in Drop during async cleanup. Poll up to 100ms for the
        // process to exit after kill().
        for _ in 0..10 {
            match child.try_wait() {
                Ok(Some(_status)) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(e) => {
                    log::warn!("Failed to wait for agent process: {e}");
                    return;
                }
            }
        }
        // Final blocking wait as a last resort
        if let Err(e) = child.wait() {
            log::warn!("Final wait failed for agent process: {e}");
        }
    }

    pub fn pid(&self) -> u32 {
        if let Some(runtime) = &self.shared_runtime {
            return runtime.child.lock().map(|child| child.id()).unwrap_or_default();
        }
        self.child.as_ref().map(Child::id).unwrap_or_default()
    }

    pub fn protocol_mode(&self) -> &'static str {
        if self.shared_runtime.is_some() {
            "multi_session"
        } else {
            "legacy"
        }
    }

    pub fn active_session_count(&self) -> u64 {
        self.shared_runtime.as_ref().map(|runtime| runtime.active_session_count()).unwrap_or(1)
    }

    pub fn stderr_tail_snapshot(&self) -> String {
        self.stderr_tail.lock().map(|tail| tail.snapshot()).unwrap_or_default()
    }
}

pub fn agent_handshake_params(app_version: &str) -> Value {
    serde_json::json!({
        "appVersion": app_version,
        "supportedProtocolVersions": [AGENT_PROTOCOL_VERSION],
    })
}

pub fn is_unsupported_handshake_error(error: &str) -> bool {
    error.contains("Unknown method: handshake")
        || error.contains("Method not found: handshake")
        || error.contains("method not found: handshake")
}

fn validate_zookeeper_route_capability(
    handshake: Option<&AgentHandshake>,
    method: &str,
    params: &Value,
) -> Result<(), String> {
    if matches!(method, "connect" | "test_connection" | "open_session")
        && params.get("zookeeper_endpoint_routes").is_some()
        && !agent_supports_capability(handshake, AgentCapability::ZooKeeperEndpointRoutes)
    {
        return Err("The installed ZooKeeper driver does not support tunneled ensemble routing. Update the ZooKeeper driver and reconnect.".to_owned());
    }
    Ok(())
}

pub fn agent_supports_capability(handshake: Option<&AgentHandshake>, capability: AgentCapability) -> bool {
    if matches!(
        capability,
        AgentCapability::ZooKeeperEndpointRoutes
            | AgentCapability::ExactMetadataIdentityV1
            | AgentCapability::BlobBindStatementsV1
            | AgentCapability::PlRoutineInspectV1
            | AgentCapability::PlRoutineExecuteV2
            | AgentCapability::Kv
            | AgentCapability::KvTtl
            | AgentCapability::KvCas
            | AgentCapability::KvListValues
            | AgentCapability::KvStatus
            | AgentCapability::KvHistory
            | AgentCapability::EtcdCompaction
            | AgentCapability::EtcdDefrag
            | AgentCapability::EtcdWatch
            | AgentCapability::EtcdLease
            | AgentCapability::EtcdAuth
            | AgentCapability::MongoDropDatabase
            | AgentCapability::MongoCloneCollection
            | AgentCapability::MongoRunCommand
            | AgentCapability::MongoInsertDocuments
            | AgentCapability::MongoReplaceDocument
            | AgentCapability::MongoBulkWrite
            | AgentCapability::MongoRenameCollection
            | AgentCapability::MongoFindCursor
            | AgentCapability::DatapumpV1
            | AgentCapability::QueryPageBytesV1
    ) {
        return handshake.map(|value| value.supports(capability)).unwrap_or(false);
    }
    handshake.map(|value| value.supports(capability)).unwrap_or(true)
}

pub fn agent_schema_params(database: &str, schema: &str) -> Value {
    serde_json::json!({ "database": database, "schema": schema })
}

pub fn agent_schema_table_params(database: &str, schema: &str, table: &str) -> Value {
    serde_json::json!({ "database": database, "schema": schema, "table": table })
}

pub fn agent_object_source_params<K: Serialize>(database: &str, schema: &str, name: &str, object_type: &K) -> Value {
    agent_object_source_params_with_relation(database, schema, name, object_type, None)
}

pub fn agent_object_source_params_with_relation<K: Serialize>(
    database: &str,
    schema: &str,
    name: &str,
    object_type: &K,
    relation_name: Option<&str>,
) -> Value {
    agent_object_source_params_with_identity(database, schema, name, object_type, None, relation_name)
}

pub fn agent_object_source_params_with_identity<K: Serialize>(
    database: &str,
    schema: &str,
    name: &str,
    object_type: &K,
    signature: Option<&str>,
    relation_name: Option<&str>,
) -> Value {
    let mut params =
        serde_json::json!({ "database": database, "schema": schema, "name": name, "object_type": object_type });
    // An empty signature identifies the zero-argument overload; absence means unknown.
    if let Some(signature) = signature {
        params["signature"] = Value::String(signature.to_string());
    }
    if let Some(relation_name) = relation_name.map(str::trim).filter(|value| !value.is_empty()) {
        params["relation_name"] = Value::String(relation_name.to_string());
    }
    params
}

pub fn agent_type_details_params(database: &str, schema: &str, name: &str) -> Value {
    serde_json::json!({ "database": database, "schema": schema, "name": name })
}

pub fn agent_close_query_session_params(session_id: &str) -> Value {
    serde_json::json!({ "sessionId": session_id })
}

pub fn agent_transaction_params(database: Option<&str>, statements: &[String], schema: Option<&str>) -> Value {
    let database = database.map(str::trim).filter(|database| !database.is_empty());
    serde_json::json!({
        "database": database,
        "statements": statements,
        "schema": schema,
    })
}

fn agent_statements_with_timeout_params(
    database: Option<&str>,
    statements: &[String],
    schema: Option<&str>,
    timeout: Option<Duration>,
) -> Value {
    let mut params = agent_transaction_params(database, statements, schema);
    params["timeoutSecs"] =
        serde_json::json!(timeout.map(|value| value.as_secs().clamp(1, i32::MAX as u64)).unwrap_or(0));
    params
}

pub fn agent_manual_transaction_params(schema: Option<&str>) -> Value {
    let schema = schema.map(str::trim).filter(|schema| !schema.is_empty());
    match schema {
        Some(schema) => serde_json::json!({ "schema": schema }),
        None => serde_json::json!({}),
    }
}

pub fn mongo_database_params(database: &str) -> Value {
    serde_json::json!({ "database": database })
}

pub fn mongo_collection_params(database: &str, collection: &str) -> Value {
    serde_json::json!({ "database": database, "collection": collection })
}

pub fn mongo_document_id_params(database: &str, collection: &str, id: &str) -> Value {
    serde_json::json!({ "database": database, "collection": collection, "id": id })
}

#[cfg(test)]
fn agent_java_args(jar_path: &str) -> Vec<String> {
    agent_java_args_with_extra(jar_path, std::env::var(AGENT_JAVA_OPTS_ENV).ok().as_deref())
}

#[cfg(test)]
fn agent_java_args_with_extra(jar_path: &str, extra_opts: Option<&str>) -> Vec<String> {
    agent_java_args_with_extra_opts(jar_path, extra_opts, &[])
}

#[cfg(test)]
fn agent_java_args_with_extra_opts(
    jar_path: &str,
    extra_opts: Option<&str>,
    extra_java_args: &[String],
) -> Vec<String> {
    build_agent_java_args(jar_path, extra_opts, extra_java_args).0
}

pub fn validate_dameng_java_system_properties(options: &[String]) -> Result<(), String> {
    for (index, option) in options.iter().enumerate() {
        let option = option.trim();
        let Some(property) = option.strip_prefix("-D") else {
            return Err(java_system_property_error(index));
        };
        let key = property.split_once('=').map_or(property, |(key, _)| key);
        if key.is_empty() || key.chars().any(char::is_whitespace) || option.contains('"') || option.contains('\'') {
            return Err(java_system_property_error(index));
        }
    }
    Ok(())
}

fn java_system_property_error(index: usize) -> String {
    format!(
        "Dameng JVM option #{} must be a Java system property (-Dkey or -Dkey=value) without shell quotes",
        index + 1
    )
}

fn build_agent_java_args(
    jar_path: &str,
    extra_opts: Option<&str>,
    extra_java_args: &[String],
) -> (Vec<String>, std::ops::Range<usize>) {
    // Java 8 and older reject the module flags below while starting up
    // ("Unrecognized option: --add-opens=..."), so the agent dies before it can
    // load a class and the real diagnosis (agent bytecode needs Java 21) is
    // replaced by a cryptic JVM error. Ignoring unrecognized VM options keeps
    // the start attempt going everywhere: pre-9 runtimes ignore the module
    // flags, Java 9+ still receives them.
    let mut args = vec![
        "-XX:+IgnoreUnrecognizedVMOptions",
        "-Dfile.encoding=UTF-8",
        "-Dsun.stdout.encoding=UTF-8",
        "-Dsun.stderr.encoding=UTF-8",
        "-Djava.net.useSystemProxies=false",
        "-Dhttp.proxyHost=",
        "-Dhttps.proxyHost=",
        "-DsocksProxyHost=",
        "-Doracle.net.disableOob=true",
        "-Doracle.jdbc.javaNetNio=false",
    ]
    .into_iter()
    .map(str::to_string)
    .collect::<Vec<_>>();

    if agent_jar_path_matches_key(jar_path, "informix") {
        args.push("-Djava.net.preferIPv4Stack=true".to_string());
    }

    // Ignite's GridUnsafe/BinaryContext reflect into JDK internals; without these
    // opens every connect fails with ExceptionInInitializerError on JDK 9+.
    if agent_jar_path_matches_key(jar_path, "ignite") {
        args.extend(
            [
                "--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED",
                "--add-opens=java.base/java.nio=ALL-UNNAMED",
                "--add-opens=java.base/sun.nio.ch=ALL-UNNAMED",
                "--add-opens=java.base/java.util=ALL-UNNAMED",
                "--add-opens=java.base/java.lang=ALL-UNNAMED",
                "--add-opens=java.base/java.lang.reflect=ALL-UNNAMED",
            ]
            .into_iter()
            .map(str::to_string),
        );
    }

    // DM's driver reflects into NetworkInterface.index when the host contains '%'
    // (multi-NIC addresses or IPv6 zone suffixes); without this open such connects
    // fail with InaccessibleObjectException on the managed JRE 21.
    if agent_jar_path_matches_key(jar_path, "dameng") {
        args.push("--add-opens=java.base/java.net=ALL-UNNAMED".to_string());
    }

    // Snowflake's driver reads results through its bundled Arrow, whose MemoryUtil
    // reflects into java.nio.Buffer.address; without this open every query fails with
    // "Could not initialize class ...arrow.memory.RootAllocator" on the managed JRE 21.
    if agent_jar_path_matches_key(jar_path, "snowflake") {
        args.push("--add-opens=java.base/java.nio=ALL-UNNAMED".to_string());
    }

    // Hive/Kerberos JDBC drivers read JAAS and krb5 settings during JVM startup,
    // so users need a process-level escape hatch before the agent jar is loaded.
    let configured_start = args.len();
    if let Some(extra) = extra_opts {
        args.extend(parse_agent_java_opts(extra));
    }
    args.extend(extra_java_args.iter().map(|arg| arg.trim()).filter(|arg| !arg.is_empty()).map(str::to_string));
    let configured_end = args.len();

    args.push("--add-opens=java.sql/java.sql=ALL-UNNAMED".to_string());

    args.extend(["-XX:TieredStopAtLevel=1", "-XX:+UseSerialGC", "-jar", jar_path].into_iter().map(str::to_string));

    (args, configured_start..configured_end)
}

fn parse_agent_java_opts(opts: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut chars = opts.chars().peekable();

    while let Some(ch) = chars.next() {
        match (quote, ch) {
            (None, ch) if ch.is_whitespace() => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            (None, '\'' | '"') => quote = Some(ch),
            (Some(q), ch) if ch == q => quote = None,
            (Some('"'), '\\') => {
                if let Some(&next) = chars.peek() {
                    if next == '"' || next == '\\' {
                        current.push(chars.next().unwrap());
                    } else {
                        current.push(ch);
                    }
                } else {
                    current.push(ch);
                }
            }
            _ => current.push(ch),
        }
    }

    if !current.is_empty() {
        args.push(current);
    }

    args
}

fn agent_jar_path_matches_key(jar_path: &str, key: &str) -> bool {
    Path::new(jar_path).components().any(|component| component.as_os_str().to_string_lossy() == key)
}

/// Informix JDBC encodes `System.getProperty("user.dir")` with strict ISO-8859-1
/// during ASF handshake (`Connection.encodeEnvPInfo`), failing with `-23103`
/// before any bytes are sent when the agent working directory contains non-ASCII
/// characters (for example, a CJK Windows user profile). Keep `-jar` pointing at
/// the real jar path and start the JVM from an existing ASCII directory so even
/// previously downloaded Informix agent jars connect cleanly.
fn java_agent_working_dir(jar_path: &Path) -> Option<PathBuf> {
    let parent = jar_path.parent()?;
    if !agent_jar_path_matches_key(&jar_path.to_string_lossy(), "informix") || parent.to_string_lossy().is_ascii() {
        return Some(parent.to_path_buf());
    }
    let plain_parent = java_compatible_path(parent);
    Some(
        ascii_working_dir_fallback(&plain_parent, &ascii_working_dir_candidates())
            .unwrap_or_else(|| parent.to_path_buf()),
    )
}

fn ascii_working_dir_candidates() -> Vec<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let mut candidates = vec![std::env::temp_dir()];
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            candidates.push(PathBuf::from(system_root).join("Temp"));
        }
        candidates
    }
    #[cfg(not(target_os = "windows"))]
    {
        vec![std::env::temp_dir()]
    }
}

fn ascii_working_dir_fallback(parent: &Path, candidates: &[PathBuf]) -> Option<PathBuf> {
    for candidate in candidates {
        if !candidate.as_os_str().is_empty() && candidate.to_string_lossy().is_ascii() && candidate.is_dir() {
            return Some(candidate.clone());
        }
    }
    parent
        .ancestors()
        .find(|ancestor| !ancestor.as_os_str().is_empty() && ancestor.to_string_lossy().is_ascii())
        .map(Path::to_path_buf)
}

/// Renders declared paths and DBX-generated arguments, never arbitrary argv.
fn launch_display(launch: &AgentLaunchSpec) -> String {
    let mut command = quote_launch_argument(&launch.program.to_string_lossy());
    for (index, argument) in launch.args.iter().enumerate() {
        command.push(' ');
        if launch.configured_java_args.as_ref().is_some_and(|configured| !configured.contains(&index)) {
            command.push_str(&quote_launch_argument(argument));
        } else {
            command.push_str("***");
        }
    }
    if let Some(working_dir) = &launch.working_dir {
        use std::fmt::Write as _;
        let _ = write!(command, " (working directory: {})", quote_launch_argument(&working_dir.to_string_lossy()));
    }
    command
}

/// Quotes an argument and escapes control characters so one diagnostic is one line.
fn quote_launch_argument(value: &str) -> String {
    let escaped: String = value
        .chars()
        .map(|character| match character {
            '"' => "\\\"".to_string(),
            '\n' => "\\n".to_string(),
            '\r' => "\\r".to_string(),
            '\t' => "\\t".to_string(),
            character if character.is_control() => format!("\\u{{{:x}}}", character as u32),
            character => character.to_string(),
        })
        .collect();
    let needs_quotes = value.is_empty()
        || value.chars().any(|character| character.is_whitespace() || character.is_control() || character == '"');
    if needs_quotes {
        format!("\"{escaped}\"")
    } else {
        escaped
    }
}

fn spawn_agent_process(launch: &AgentLaunchSpec) -> Result<Child, String> {
    // Record the resolved command even on the happy path: when a user reports a
    // startup failure, this line says which program and which jar were used.
    // Building it is only worth it when the line is actually recorded.
    if log::log_enabled!(log::Level::Debug) {
        log::debug!("[agent] launching {}", launch_display(launch));
    }
    match agent_command(launch).spawn() {
        Ok(child) => Ok(child),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            let repaired = repair_native_agent_execute_permission(&launch.program).map_err(|repair_error| {
                format!(
                    "Failed to spawn agent process {}: {error}; failed to restore executable permission: {repair_error}",
                    launch_display(launch)
                )
            })?;
            if !repaired {
                return Err(format!("Failed to spawn agent process {}: {error}", launch_display(launch)));
            }
            agent_command(launch).spawn().map_err(|retry_error| {
                format!("Failed to spawn agent process {}: {retry_error}", launch_display(launch))
            })
        }
        Err(error) => Err(format!("Failed to spawn agent process {}: {error}", launch_display(launch))),
    }
}

fn agent_command(launch: &AgentLaunchSpec) -> Command {
    let mut command = crate::process::new_std_command(&launch.program);
    command.args(&launch.args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(working_dir) = &launch.working_dir {
        command.current_dir(working_dir);
    }
    remove_agent_proxy_env(&mut command);
    // Applied after the proxy scrub so an explicitly configured variable (for
    // example an Oracle Client path) is never silently dropped.
    command.envs(launch.env.iter().map(|(key, value)| (key.as_str(), value.as_str())));
    command
}

fn repair_native_agent_execute_permission(program: &Path) -> Result<bool, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        if !program.is_absolute() || program.file_name().and_then(|name| name.to_str()) != Some("agent") {
            return Ok(false);
        }
        let metadata = program
            .metadata()
            .map_err(|error| format!("Failed to inspect native agent {}: {error}", program.display()))?;
        if !metadata.is_file() {
            return Ok(false);
        }
        let mut permissions = metadata.permissions();
        let mode = permissions.mode();
        if mode & 0o100 != 0 {
            return Ok(false);
        }
        permissions.set_mode(mode | 0o100);
        std::fs::set_permissions(program, permissions)
            .map_err(|error| format!("Failed to make native agent executable {}: {error}", program.display()))?;
        Ok(true)
    }
    #[cfg(not(unix))]
    {
        let _ = program;
        Ok(false)
    }
}

fn remove_agent_proxy_env(command: &mut Command) {
    for key in agent_proxy_env_vars() {
        command.env_remove(key);
    }
}

fn agent_proxy_env_vars() -> &'static [&'static str] {
    &["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]
}

fn read_agent_line<R: BufRead>(reader: &mut R, context: &str) -> Result<String, String> {
    read_agent_line_with_limit(reader, context, MAX_AGENT_RESPONSE_BYTES)
}

/// The error of a stream that ended before the agent said anything.
fn agent_eof_error(context: &str) -> String {
    format!("Failed to read {context} from agent: {AGENT_STARTUP_EOF_TAIL}")
}

fn read_agent_line_with_limit<R: BufRead>(
    reader: &mut R,
    context: &str,
    maximum_bytes: usize,
) -> Result<String, String> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|e| format!("Failed to read {context} from agent: {e}"))?;
        if available.is_empty() {
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            bytes.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            break;
        }
        bytes.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
        if bytes.len() > maximum_bytes {
            return Err(format!("Agent {context} exceeded maximum size ({maximum_bytes} bytes)"));
        }
    }
    if bytes.is_empty() {
        return Err(agent_eof_error(context));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn read_agent_json_response<R: BufRead>(reader: &mut R) -> Result<(String, Value), String> {
    let mut noise_lines = 0;
    let mut noise_samples = Vec::with_capacity(AGENT_STDOUT_NOISE_SAMPLE_LINES);
    loop {
        let line = read_agent_line(reader, "response").map_err(|error| {
            if noise_samples.is_empty() {
                error
            } else {
                format!("{error}; sampled agent stdout noise: {}", noise_samples.join(" | "))
            }
        })?;
        match serde_json::from_str::<Value>(line.trim()) {
            Ok(response) => return Ok((line, response)),
            Err(parse_error) => {
                noise_lines += 1;
                let sample = sample_agent_stdout_noise(&line);
                log::warn!("[agent:stdout] ignoring non-JSON response line: {sample}");
                if noise_samples.len() < AGENT_STDOUT_NOISE_SAMPLE_LINES {
                    noise_samples.push(sample);
                }
                if noise_lines > MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES {
                    return Err(format!(
                        "Agent response exceeded maximum consecutive stdout noise lines ({MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES}); last JSON error: {parse_error}; sampled agent stdout noise: {}",
                        noise_samples.join(" | ")
                    ));
                }
            }
        }
    }
}

fn sample_agent_stdout_noise(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return "<blank>".to_string();
    }
    let mut chars = trimmed.chars();
    let mut sample = chars.by_ref().take(AGENT_STDOUT_NOISE_SAMPLE_CHARS).collect::<String>();
    if chars.next().is_some() {
        sample.push('…');
    }
    format!("{sample:?}")
}

fn start_stderr_collector(stderr: ChildStderr, stderr_tail: Arc<Mutex<StderrTail>>) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    log::warn!("[agent:stderr] {}", line.trim_end());
                    if let Ok(mut tail) = stderr_tail.lock() {
                        tail.push_line(line.clone());
                    }
                }
                Err(err) => {
                    log::warn!("[agent:stderr] failed to read stderr: {err}");
                    break;
                }
            }
        }
        if let Ok(mut tail) = stderr_tail.lock() {
            tail.mark_finished();
        }
    });
}

/// Reports whether the stderr collector already reached EOF.
fn stderr_tail_finished(stderr_tail: &Arc<Mutex<StderrTail>>) -> bool {
    stderr_tail.lock().map(|tail| tail.finished()).unwrap_or(true)
}

fn child_exit_status(child: &mut Child) -> Option<String> {
    match child.try_wait() {
        Ok(Some(status)) => Some(status.to_string()),
        Ok(None) => None,
        Err(err) => Some(format!("status unavailable: {err}")),
    }
}

fn child_exit_status_after_short_wait(child: &mut Child) -> Option<String> {
    let deadline = Instant::now() + Duration::from_millis(AGENT_EXIT_DIAGNOSTIC_WAIT_MS);
    loop {
        if let Some(status) = child_exit_status(child) {
            return Some(status);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(AGENT_EXIT_DIAGNOSTIC_POLL_MS));
    }
}

fn stderr_tail_snapshot(stderr_tail: &Arc<Mutex<StderrTail>>) -> StderrTail {
    let snapshot = stderr_tail.lock().map(|tail| tail.snapshot()).unwrap_or_default();
    let mut tail = StderrTail::with_capacity(STDERR_TAIL_LINES);
    for line in snapshot.lines() {
        tail.push_line(line.to_string());
    }
    tail
}

fn format_agent_process_error(base: &str, exit_status: Option<String>, stderr_tail: &StderrTail) -> String {
    let stderr = stderr_tail.snapshot();
    let mut parts = Vec::new();
    if let Some(hint) = agent_process_error_hint(&stderr) {
        parts.push(hint.to_string());
        parts.push(format!("details: {base}"));
    } else {
        parts.push(base.to_string());
    }
    if let Some(status) = exit_status {
        parts.push(format!("agent process exited with {status}"));
    }
    if !stderr.is_empty() {
        parts.push(format!("recent stderr:\n{stderr}"));
    }
    parts.join(". ")
}

/// Append the resolved command line to a startup failure.
///
/// The JVM reports "could not find or load main class" without naming the jar or
/// the runtime it was handed, and a driver directory override can change both.
/// Repeating the command line makes the failure self-explanatory.
fn with_launch_command(error: String, command: &str) -> String {
    format!("{error}. launch command: {command}")
}

fn is_agent_rpc_response_error(message: &str) -> bool {
    message.trim_start().starts_with("Agent RPC error (")
}

fn agent_process_error_hint(stderr: &str) -> Option<&'static str> {
    let lower = stderr.to_ascii_lowercase();
    // Any class-version mismatch means the selected runtime is older than the
    // agent bytecode (Java 21 / class file 65). Match the JVM wording variants
    // independently because the stderr tail keeps only the last lines, and a
    // long stack trace can push the exception header out of the sample.
    if lower.contains("unsupportedclassversionerror")
        || lower.contains("only recognizes class file versions up to")
        || lower.contains("class file version 65.0")
    {
        return Some(AGENT_JAVA_TOO_OLD_MESSAGE);
    }
    None
}

fn format_agent_startup_error(base: &str, child: &mut Child, stderr_tail: &Arc<Mutex<StderrTail>>) -> String {
    format_agent_process_error(base, child_exit_status_after_short_wait(child), &stderr_tail_snapshot(stderr_tail))
}

/// Startup failures that can be caused by security software scanning, blocking,
/// or quarantining the agent runtime/driver files while the process is launched.
fn is_agent_startup_interference_error(error: &str) -> bool {
    // Errors that already carry stderr have concrete JVM/driver diagnostics and keep their own hint.
    if error.contains("recent stderr:") {
        return false;
    }
    if error.contains("Agent startup timed out") || error.contains("Failed to spawn agent process") {
        return true;
    }
    // A silent exit before the ready line has no JVM/driver diagnostics to show.
    error.contains("Failed to read startup line from agent: end of stream")
}

/// Launch specs resolved from AgentManager keep their files under `<agents_dir>/drivers/<key>`.
fn agent_store_dir_for_launch(launch: &AgentLaunchSpec) -> Option<PathBuf> {
    let drivers_dir = launch.working_dir.as_deref()?.parent()?;
    if drivers_dir.file_name()? != "drivers" {
        return None;
    }
    drivers_dir.parent().map(Path::to_path_buf)
}

pub(crate) fn with_agent_startup_trust_hint(error: String, launch: &AgentLaunchSpec) -> String {
    if error.contains(AGENT_STARTUP_TRUST_DIR_MARKER) || !is_agent_startup_interference_error(&error) {
        return error;
    }
    let Some(agent_dir) = agent_store_dir_for_launch(launch) else {
        return error;
    };
    format!("{error}\n{AGENT_STARTUP_TRUST_DIR_MARKER}{}", agent_dir.display())
}

impl AgentDriverClient {
    #[cfg(any(test, feature = "test-support"))]
    pub fn test_stub() -> Self {
        Self {
            child: None,
            stdin: None,
            stdout: None,
            stderr_tail: Arc::new(Mutex::new(StderrTail::default())),
            handshake: None,
            session_exact_metadata_identity: None,
            next_id: 0,
            shared_runtime: None,
            agent_session_id: None,
            cached_query: None,
            connected_compatibility_mode: None,
            identifier_quote: None,
            dedicated_transaction_query_cancel: false,
        }
    }

    fn format_agent_process_error(&mut self, base: &str) -> String {
        // Runtime RPC errors are common SQL/driver paths. Do not wait for the
        // child to exit unless startup diagnostics already expect the process to die.
        let exit_status = self.child.as_mut().and_then(child_exit_status);
        format_agent_process_error(base, exit_status, &stderr_tail_snapshot(&self.stderr_tail))
    }
}

impl Drop for AgentDriverClient {
    fn drop(&mut self) {
        // Shared-session clients do not own the runtime process. Session closure
        // is explicit in pool cleanup; dropping one tab must not kill other tabs.
        if let Some(runtime) = &self.shared_runtime {
            if self.agent_session_id.take().is_some() {
                AgentRuntimeClient::decrement_session_count(runtime);
            }
        } else {
            self.kill();
        }
    }
}

#[cfg(test)]
#[path = "pl_debug_runtime_tests.rs"]
mod pl_debug_runtime_tests;

#[cfg(test)]
mod tests {
    #[cfg(target_os = "windows")]
    use super::java_compatible_path;
    use super::{
        agent_close_query_session_params, agent_eof_error, agent_error_from_legacy, agent_handshake_params,
        agent_java_args, agent_java_args_with_extra, agent_java_args_with_extra_opts, agent_object_source_params,
        agent_object_source_params_with_identity, agent_object_source_params_with_relation, agent_process_error_hint,
        agent_proxy_env_vars, agent_schema_params, agent_schema_table_params, agent_startup_is_retryable,
        agent_supports_capability, agent_transaction_params, append_legacy_error_context, decode_agent_response,
        format_agent_process_error, format_agent_startup_error, is_agent_rpc_response_error,
        is_retryable_agent_startup_error, is_unsupported_handshake_error, launch_display, legacy_agent_call_error,
        mongo_collection_params, mongo_database_params, mongo_document_id_params, parse_agent_java_opts,
        read_agent_json_response, read_agent_line, read_agent_line_with_limit, start_stderr_collector,
        stderr_tail_finished, validate_dameng_java_system_properties, with_agent_startup_trust_hint,
        with_launch_command, AgentCallError, AgentCapability, AgentDriverClient, AgentErrorCategory, AgentErrorContext,
        AgentErrorStage, AgentHandshake, AgentKvMethod, AgentLaunchSpec, AgentMethod, AgentOperationOutcome,
        AgentRuntimeClient, AgentSessionDisposition, AgentTableReadCloseParams, AgentTableReadPageParams,
        AgentTableReadStartParams, MongoAgentMethod, StderrTail, AGENT_JAVA_TOO_OLD_MESSAGE, AGENT_PROTOCOL_VERSION,
        AGENT_STARTUP_TRUST_DIR_MARKER, AGENT_STDOUT_NOISE_SAMPLE_CHARS, MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES,
        STDERR_TAIL_LINES,
    };
    use crate::agent_recovery::{RecoveryDecision, RecoveryPolicy, RecoveryScope};
    use std::io::Cursor;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn agent_error_query_messages_reach_the_streaming_sink() {
        use dbx_driver_support::query_messages::{with_query_messages, QueryMessagesCallback};

        let emitted = Arc::new(Mutex::new(Vec::new()));
        let output = emitted.clone();
        let callback: QueryMessagesCallback = Arc::new(move |messages| {
            output.lock().unwrap_or_else(|error| error.into_inner()).extend(messages);
        });
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "error": {
                "code": -1,
                "message": "ORA-20002: boom",
                "data": {
                    "contractVersion": 1,
                    "category": "sql",
                    "retryable": false,
                    "sessionDisposition": "keep",
                    "stage": "execute",
                    "operationOutcome": "unknown",
                    "agentSessionId": "current-session",
                    "queryMessages": [
                        {"severity": "INFO", "message": "before failure"}
                    ]
                }
            }
        });
        let mut invalid_version = response.clone();
        invalid_version["error"]["data"]["contractVersion"] = serde_json::json!(2);
        let mut legacy_error = response.clone();
        legacy_error["error"]["data"].as_object_mut().unwrap().remove("contractVersion");

        with_query_messages(Some(callback), async {
            let wrong_session =
                decode_agent_response::<serde_json::Value>(response.clone(), true, Some("another-session"));
            assert!(matches!(wrong_session, Err(AgentCallError::ContractViolation { .. })));
            let wrong_contract =
                decode_agent_response::<serde_json::Value>(invalid_version, true, Some("current-session"));
            assert!(matches!(wrong_contract, Err(AgentCallError::ContractViolation { .. })));
            let legacy = decode_agent_response::<serde_json::Value>(legacy_error, false, None);
            assert!(matches!(legacy, Err(AgentCallError::Legacy { .. })));
            assert!(emitted.lock().unwrap().is_empty());

            let result = decode_agent_response::<serde_json::Value>(response, true, Some("current-session"));
            assert!(matches!(result, Err(AgentCallError::Structured { .. })));
        })
        .await;
        let emitted = emitted.lock().unwrap_or_else(|error| error.into_inner());
        assert_eq!(emitted.len(), 1, "{emitted:?}");
        assert_eq!(emitted[0].severity, "INFO");
        assert_eq!(emitted[0].message, "before failure");
    }

    #[test]
    fn zookeeper_routing_requires_explicit_agent_capability_before_dispatch() {
        let params = serde_json::json!({"zookeeper_endpoint_routes": {"zk:2181": "127.0.0.1:31001"}});
        let mut handshake = AgentHandshake {
            protocol_version: AGENT_PROTOCOL_VERSION,
            agent_protocol_version: AGENT_PROTOCOL_VERSION,
            capabilities: vec!["connect".into()],
            pl_debug: None,
        };
        for method in ["connect", "test_connection", "open_session"] {
            assert!(super::validate_zookeeper_route_capability(None, method, &params)
                .unwrap_err()
                .contains("Update the ZooKeeper driver"));
            assert!(super::validate_zookeeper_route_capability(Some(&handshake), method, &params).is_err());
        }
        handshake.capabilities.push("zookeeper_endpoint_routes".into());
        assert!(super::validate_zookeeper_route_capability(Some(&handshake), "connect", &params).is_ok());
        assert!(super::validate_zookeeper_route_capability(None, "connect", &serde_json::json!({})).is_ok());
    }

    #[test]
    fn kingbase_connection_info_and_pool_preserve_reported_mode() {
        let info: super::AgentConnectionInfo = serde_json::from_value(serde_json::json!({
            "identifierQuote": "\"", "compatibilityMode": "oracle",
            "databaseInfo": {"productName": "KingbaseES", "compatibilityMode": "oracle"}
        }))
        .unwrap();
        assert_eq!(info.database_info.unwrap().compatibility_mode.as_deref(), Some("oracle"));
        let client = AgentDriverClient {
            child: None,
            stdin: None,
            stdout: None,
            stderr_tail: Arc::new(Mutex::new(StderrTail::default())),
            handshake: None,
            session_exact_metadata_identity: None,
            next_id: 0,
            shared_runtime: None,
            agent_session_id: None,
            cached_query: None,
            connected_compatibility_mode: None,
            identifier_quote: None,
            dedicated_transaction_query_cancel: false,
        };
        let pool = super::PooledAgentClient::new(client).with_compatibility_mode(info.compatibility_mode);
        assert_eq!(pool.compatibility_mode(), Some("oracle"));
        assert!(pool.with_compatibility_mode(Some(" ".into())).compatibility_mode().is_none());
    }

    #[tokio::test]
    async fn connect_narrows_exact_identity_only_for_the_connected_database() {
        let script = std::env::temp_dir().join(format!("dbx-exact-connect-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(&script, r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    params = req.get('params', {})
    if params.get('database') == 'failed':
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'error': {'code': -1, 'message': 'connect failed'}}), flush=True)
        continue
    if req['method'] == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session', 'exact_metadata_identity_v1']}
    else:
        result = {'ok': True}
        if params.get('database') in ('legacy', 'modern'):
            result['exactMetadataIdentity'] = params['database'] == 'modern'
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
"#).unwrap();
        let launch = AgentLaunchSpec::new(test_python()).with_args([script.to_string_lossy().to_string()]);
        let mut client = AgentDriverClient::spawn(launch.clone()).await.unwrap();
        client.try_optional_handshake("test").await.unwrap();
        assert!(client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        client.connect(serde_json::json!({"database": "legacy"})).await.unwrap();
        assert!(!client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        assert!(client.connect(serde_json::json!({"database": "failed"})).await.is_err());
        assert!(!client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        client.connect(serde_json::json!({"database": "modern"})).await.unwrap();
        assert!(client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        client.connect(serde_json::json!({"database": "legacy"})).await.unwrap();
        client.connect(serde_json::json!({"database": "old-response"})).await.unwrap();
        assert!(client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        client.handshake.as_mut().unwrap().capabilities.retain(|capability| capability != "exact_metadata_identity_v1");
        client.connect(serde_json::json!({"database": "modern"})).await.unwrap();
        assert!(!client.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        client.shutdown().await;

        let runtime = AgentRuntimeClient::spawn(launch, "test").await.unwrap();
        let mut legacy = AgentDriverClient::shared_session(runtime.clone(), "legacy".into());
        let mut modern = AgentDriverClient::shared_session(runtime.clone(), "modern".into());
        for (database, session) in [("legacy", &mut legacy), ("modern", &mut modern)] {
            let result = runtime
                .call::<serde_json::Value>(
                    "open_session",
                    serde_json::json!({"database": database, "agentSessionId": database}),
                    Some(Duration::from_secs(2)),
                    None,
                )
                .await
                .unwrap();
            session.apply_connect_result(&result);
        }
        assert!(!legacy.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        assert!(modern.supports_capability(AgentCapability::ExactMetadataIdentityV1));
        assert!(runtime.handshake().supports(AgentCapability::ExactMetadataIdentityV1));
        let ordinary = legacy
            .call::<serde_json::Value>("get_columns", serde_json::json!({"schema": "APP", "table": "T"}))
            .await
            .unwrap();
        assert_eq!(ordinary["ok"], true);
        runtime.kill_and_wait().await;
        std::fs::remove_file(script).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn spawn_repairs_missing_native_execute_permission_after_eacces() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-agent-permission-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let program = dir.join("agent");
        fs::write(&program, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o600)).unwrap();

        let mut child = super::spawn_agent_process(&AgentLaunchSpec::new(&program)).unwrap();
        assert!(child.wait().unwrap().success());
        assert_ne!(fs::metadata(&program).unwrap().permissions().mode() & 0o100, 0);

        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn spawn_keeps_existing_native_execute_permissions() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("dbx-agent-permission-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let program = dir.join("agent");
        fs::write(&program, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();

        let mut child = super::spawn_agent_process(&AgentLaunchSpec::new(&program)).unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(fs::metadata(&program).unwrap().permissions().mode() & 0o777, 0o700);

        fs::remove_dir_all(dir).unwrap();
    }

    fn test_python() -> &'static str {
        if cfg!(windows) {
            "python"
        } else {
            "python3"
        }
    }

    fn test_shell_command(unix_script: &str, windows_script: &str) -> Command {
        if cfg!(windows) {
            let mut command = Command::new("powershell");
            command.args(["-NoProfile", "-Command", windows_script]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", unix_script]);
            command
        }
    }

    #[test]
    fn structured_agent_error_data_survives_legacy_string_boundary() {
        let response = serde_json::json!({
            "error": {
                "code": -1,
                "message": "connection lost",
                "data": {
                    "category": "connection",
                    "retryable": true,
                    "sessionDisposition": "quarantine",
                    "agentSessionId": "session-generation-1",
                    "stage": "execute"
                }
            }
        });

        let error = decode_agent_response::<serde_json::Value>(response, false, None).unwrap_err().into_legacy_string();

        assert!(error.starts_with("Agent RPC error (-1): connection lost"));
        let decoded = agent_error_from_legacy(&error, None);
        assert_eq!(decoded.category(), Some(AgentErrorCategory::Connection));
        assert_eq!(decoded.session_id(), Some("session-generation-1"));
        assert_eq!(decoded.session_disposition(), Some(AgentSessionDisposition::Quarantine));
    }

    #[test]
    fn strict_structured_error_requires_v1_and_preserves_diagnostics() {
        let response = serde_json::json!({
            "error": {
                "code": -6007,
                "message": "connection lost",
                "data": {
                    "contractVersion": 1,
                    "category": "connection",
                    "retryable": false,
                    "sessionDisposition": "quarantine",
                    "stage": "execute",
                    "operationOutcome": "unknown",
                    "agentSessionId": "session-1",
                    "sqlState": "08006",
                    "vendorCode": -6007,
                    "exceptionClass": "java.sql.SQLRecoverableException",
                    "futureField": "allowed"
                }
            }
        });

        let error = decode_agent_response::<serde_json::Value>(response, true, Some("session-1")).unwrap_err();
        match error {
            AgentCallError::Structured { rpc_code, context, .. } => {
                assert_eq!(rpc_code, -6007);
                assert_eq!(context.contract_version, 1);
                assert_eq!(context.category, AgentErrorCategory::Connection);
                assert_eq!(context.stage, AgentErrorStage::Execute);
                assert_eq!(context.operation_outcome, AgentOperationOutcome::Unknown);
                assert_eq!(context.sql_state.as_deref(), Some("08006"));
            }
            other => panic!("expected structured error, got {other:?}"),
        }
    }

    #[test]
    fn strict_structured_error_keeps_identity_across_legacy_api_boundary() {
        let response = serde_json::json!({
            "error": {
                "code": -6007,
                "message": "connection lost",
                "data": {
                    "contractVersion": 1,
                    "category": "connection",
                    "retryable": false,
                    "sessionDisposition": "quarantine",
                    "stage": "execute",
                    "operationOutcome": "unknown",
                    "agentSessionId": "session-1"
                }
            }
        });
        let legacy = decode_agent_response::<serde_json::Value>(response, true, Some("session-1"))
            .unwrap_err()
            .into_legacy_string();
        let legacy = append_legacy_error_context(&legacy, "SQL text omitted");

        assert!(matches!(agent_error_from_legacy(&legacy, Some("session-1")), AgentCallError::Structured { .. }));
    }

    #[test]
    fn contract_violation_keeps_identity_when_legacy_api_adds_session_id() {
        let legacy = AgentCallError::ContractViolation {
            rpc_code: Some(-6007),
            message: "invalid strict error".to_string(),
            reason: super::ContractViolationReason::InvalidDataShape,
        }
        .into_legacy_string_with_session_id(Some("session-1"));

        assert!(matches!(
            agent_error_from_legacy(&legacy, Some("session-1")),
            AgentCallError::ContractViolation { .. }
        ));
        assert_eq!(crate::backend_error::BackendError::from_legacy_string(&legacy).code(), "DBX-JDBC-5002");
    }

    #[test]
    fn legacy_adapter_preserves_strict_identity_when_old_callers_append_context() {
        let structured = AgentCallError::Structured {
            rpc_code: -6007,
            message: "connection lost".to_string(),
            context: AgentErrorContext {
                contract_version: 1,
                category: AgentErrorCategory::Connection,
                retryable: false,
                session_disposition: AgentSessionDisposition::Quarantine,
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
                agent_session_id: Some("session-1".to_string()),
                sql_state: None,
                vendor_code: None,
                exception_class: None,
            },
        };
        let suffixed = format!("{}: fallback failed", structured.into_legacy_string());
        assert!(matches!(agent_error_from_legacy(&suffixed, Some("session-1")), AgentCallError::Structured { .. }));

        let violation = AgentCallError::ContractViolation {
            rpc_code: Some(-6007),
            message: "invalid strict error".to_string(),
            reason: super::ContractViolationReason::InvalidDataShape,
        };
        let suffixed = format!("{}: fallback failed", violation.into_legacy_string());
        assert!(matches!(agent_error_from_legacy(&suffixed, None), AgentCallError::ContractViolation { .. }));
        assert_eq!(crate::backend_error::BackendError::from_legacy_string(&suffixed).code(), "DBX-JDBC-5002");
    }

    #[test]
    fn agent_response_moves_nested_results_and_distinguishes_missing_from_null() {
        use serde_json::{json, Value};
        let response = json!({"result": [["hello", null]], "id": 1});
        let ptr = response["result"][0][0].as_str().unwrap().as_ptr();
        let rows = decode_agent_response::<Vec<Vec<Option<String>>>>(response, false, None).unwrap();
        assert_eq!(rows[0][0].as_ref().unwrap().as_ptr(), ptr);
        assert_eq!(rows[0][1], None);
        assert_eq!(decode_agent_response::<Value>(json!({"result": null}), false, None).unwrap(), Value::Null);
        assert!(decode_agent_response::<Value>(json!({}), false, None).is_err());
        assert!(decode_agent_response::<Value>(json!({"error":{"message":"bad"}, "result":1}), false, None).is_err());
    }

    #[test]
    fn strict_structured_error_rejects_missing_fields_unknown_enums_and_session_mismatch() {
        let base = serde_json::json!({
            "contractVersion": 1,
            "category": "connection",
            "retryable": false,
            "sessionDisposition": "keep",
            "stage": "connect",
            "operationOutcome": "not_started",
            "agentSessionId": "session-1"
        });

        let missing = serde_json::json!({"error": {"message": "bad", "data": {"contractVersion": 1}}});
        assert!(matches!(
            decode_agent_response::<serde_json::Value>(missing, true, None).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidDataShape, .. }
        ));

        let mut unknown_enum = base.clone();
        unknown_enum["category"] = serde_json::json!("future");
        let response = serde_json::json!({"error": {"message": "bad", "data": unknown_enum}});
        assert!(matches!(
            decode_agent_response::<serde_json::Value>(response, true, None).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidDataShape, .. }
        ));

        let response = serde_json::json!({"error": {"message": "bad", "data": base}});
        assert!(matches!(
            decode_agent_response::<serde_json::Value>(response, true, Some("other")).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidSessionId, .. }
        ));
    }

    #[test]
    fn strict_structured_error_rejects_inconsistent_operation_outcome() {
        let response = serde_json::json!({
            "error": {
                "message": "bad",
                "data": {
                    "contractVersion": 1,
                    "category": "connection",
                    "retryable": false,
                    "sessionDisposition": "keep",
                    "stage": "connect",
                    "operationOutcome": "unknown"
                }
            }
        });

        assert!(matches!(
            decode_agent_response::<serde_json::Value>(response, true, None).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidCombination, .. }
        ));
    }

    #[test]
    fn strict_structured_error_rejects_dangerous_disposition_and_invalid_diagnostics() {
        let dangerous = serde_json::json!({
            "error": {
                "message": "bad",
                "data": {
                    "contractVersion": 1,
                    "category": "protocol",
                    "retryable": false,
                    "sessionDisposition": "replace_runtime",
                    "stage": "request",
                    "operationOutcome": "not_started"
                }
            }
        });
        assert!(matches!(
            decode_agent_response::<serde_json::Value>(dangerous, true, None).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidCombination, .. }
        ));

        let invalid_diagnostic = serde_json::json!({
            "error": {
                "message": "bad",
                "data": {
                    "contractVersion": 1,
                    "category": "sql",
                    "retryable": false,
                    "sessionDisposition": "keep",
                    "stage": "execute",
                    "operationOutcome": "unknown",
                    "sqlState": "08\n006"
                }
            }
        });
        assert!(matches!(
            decode_agent_response::<serde_json::Value>(invalid_diagnostic, true, None).unwrap_err(),
            AgentCallError::ContractViolation { reason: super::ContractViolationReason::InvalidCombination, .. }
        ));
    }

    #[test]
    fn recovery_policy_never_replays_user_operations_and_retries_metadata_once() {
        let quarantined = AgentCallError::Structured {
            rpc_code: -1,
            message: "connection lost".to_string(),
            context: AgentErrorContext {
                contract_version: 1,
                category: AgentErrorCategory::Connection,
                retryable: true,
                session_disposition: AgentSessionDisposition::Quarantine,
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
                agent_session_id: Some("session-1".to_string()),
                sql_state: Some("08006".to_string()),
                vendor_code: None,
                exception_class: None,
            },
        };

        assert_eq!(
            RecoveryPolicy::decide(&quarantined, RecoveryScope::UserOperation),
            RecoveryDecision::QuarantineSession
        );
        assert_eq!(
            RecoveryPolicy::decide(&quarantined, RecoveryScope::ReadOnlyMetadata { retried: false }),
            RecoveryDecision::RetryReadOnlyMetadata
        );
        assert_eq!(
            RecoveryPolicy::decide(&quarantined, RecoveryScope::ReadOnlyMetadata { retried: true }),
            RecoveryDecision::QuarantineSession
        );
    }

    #[test]
    fn recovery_policy_is_conservative_for_runtime_local_and_legacy_failures() {
        let replace = AgentCallError::Structured {
            rpc_code: -1,
            message: "runtime saturated".to_string(),
            context: AgentErrorContext {
                contract_version: 1,
                category: AgentErrorCategory::Resource,
                retryable: false,
                session_disposition: AgentSessionDisposition::ReplaceRuntime,
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
                agent_session_id: Some("session-1".to_string()),
                sql_state: None,
                vendor_code: None,
                exception_class: None,
            },
        };
        assert_eq!(RecoveryPolicy::decide(&replace, RecoveryScope::Keepalive), RecoveryDecision::ReplaceRuntime);
        let structured_timeout = AgentCallError::Structured {
            rpc_code: -1,
            message: "timed out".to_string(),
            context: AgentErrorContext {
                contract_version: 1,
                category: AgentErrorCategory::Timeout,
                retryable: false,
                session_disposition: AgentSessionDisposition::Keep,
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
                agent_session_id: Some("session-1".to_string()),
                sql_state: None,
                vendor_code: None,
                exception_class: None,
            },
        };
        assert_eq!(
            RecoveryPolicy::decide(&structured_timeout, RecoveryScope::UserOperation),
            RecoveryDecision::QuarantineSession
        );
        assert_eq!(
            RecoveryPolicy::decide(
                &AgentCallError::Timeout {
                    stage: AgentErrorStage::Connect,
                    operation_outcome: AgentOperationOutcome::NotStarted,
                },
                RecoveryScope::UserOperation,
            ),
            RecoveryDecision::QuarantineSession
        );

        let legacy = legacy_agent_call_error(
            "Agent RPC error (-1): SQLRecoverableException: connection lost".to_string(),
            Some("legacy-session"),
        );
        assert_eq!(legacy.category(), Some(AgentErrorCategory::Connection));
        assert_eq!(
            RecoveryPolicy::decide(&legacy, RecoveryScope::ReadOnlyMetadata { retried: false }),
            RecoveryDecision::RetryReadOnlyMetadata
        );
    }

    #[test]
    fn agent_java_args_include_oracle_network_compatibility_flags() {
        let args = agent_java_args("/tmp/dbx-agent-oracle.jar");

        assert!(args.iter().any(|arg| arg == "-Doracle.net.disableOob=true"));
        assert!(args.iter().any(|arg| arg == "-Doracle.jdbc.javaNetNio=false"));
    }

    #[test]
    fn agent_java_args_open_java_sql_for_legacy_timestamp_serializers() {
        let args = agent_java_args("/tmp/dbx-agent-dameng.jar");

        assert!(args.iter().any(|arg| arg == "--add-opens=java.sql/java.sql=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_disable_ambient_proxy_settings() {
        let args = agent_java_args("/tmp/dbx-agent-opengauss.jar");

        assert!(args.iter().any(|arg| arg == "-Djava.net.useSystemProxies=false"));
        assert!(args.iter().any(|arg| arg == "-Dhttp.proxyHost="));
        assert!(args.iter().any(|arg| arg == "-Dhttps.proxyHost="));
        assert!(args.iter().any(|arg| arg == "-DsocksProxyHost="));
    }

    #[test]
    fn agent_java_args_prefer_ipv4_for_informix() {
        let args = agent_java_args("/tmp/dbx/drivers/informix/agent.jar");

        assert!(args.iter().any(|arg| arg == "-Djava.net.preferIPv4Stack=true"));
    }

    #[test]
    fn agent_java_args_do_not_prefer_ipv4_for_other_agents() {
        let args = agent_java_args("/tmp/dbx/drivers/highgo/agent.jar");

        assert!(!args.iter().any(|arg| arg == "-Djava.net.preferIPv4Stack=true"));
    }

    #[test]
    fn informix_java_launch_uses_ascii_working_dir_when_jar_path_is_non_ascii() {
        let non_ascii_jar = PathBuf::from("/Users")
            .join("测试用户")
            .join(".dbx")
            .join("agents")
            .join("drivers")
            .join("informix")
            .join("agent.jar");
        let spec = AgentLaunchSpec::java_jar("java", &non_ascii_jar);

        let working_dir = spec.working_dir.as_deref().expect("working_dir should be set");
        assert!(working_dir.to_string_lossy().is_ascii(), "expected ASCII working_dir, got {working_dir:?}");
        assert_ne!(working_dir, non_ascii_jar.parent().unwrap());
        let jar = spec.args.iter().position(|arg| arg == "-jar").expect("agent jar marker should be present");
        assert_eq!(Path::new(&spec.args[jar + 1]), non_ascii_jar.as_path());
    }

    #[test]
    fn informix_java_launch_keeps_ascii_jar_parent_and_other_agents_keep_non_ascii_parent() {
        let ascii_informix = PathBuf::from("/tmp/dbx/drivers/informix/agent.jar");
        assert_eq!(AgentLaunchSpec::java_jar("java", &ascii_informix).working_dir.as_deref(), ascii_informix.parent());

        let non_ascii_other = PathBuf::from("/Users/测试用户/.dbx/agents/drivers/highgo/agent.jar");
        assert_eq!(
            AgentLaunchSpec::java_jar("java", &non_ascii_other).working_dir.as_deref(),
            non_ascii_other.parent()
        );
    }

    #[test]
    fn ascii_working_dir_fallback_skips_non_ascii_candidates_and_falls_back_to_ascii_ancestor() {
        let parent = PathBuf::from("/Users").join("测试用户").join(".dbx").join("drivers").join("informix");
        let non_ascii_temp = PathBuf::from("/Users").join("测试用户").join("Temp");

        let fallback = super::ascii_working_dir_fallback(&parent, &[non_ascii_temp]);
        assert_eq!(fallback.as_deref(), Some(Path::new("/Users")));

        // The process temp directory can itself contain the affected non-ASCII username.
        let existing_ascii = Path::new(std::path::MAIN_SEPARATOR_STR);
        let preferred = super::ascii_working_dir_fallback(&parent, &[existing_ascii.to_path_buf()]);
        assert_eq!(preferred.as_deref(), Some(existing_ascii));
    }

    #[test]
    fn agent_java_args_open_java_net_for_dameng() {
        let args = agent_java_args("/tmp/dbx/drivers/dameng/agent.jar");

        assert!(args.iter().any(|arg| arg == "--add-opens=java.base/java.net=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_do_not_open_java_net_for_other_agents() {
        let args = agent_java_args("/tmp/dbx/drivers/highgo/agent.jar");

        assert!(!args.iter().any(|arg| arg == "--add-opens=java.base/java.net=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_tolerate_runtimes_without_module_support() {
        // Regression: a Java 8 runtime rejects "--add-opens=..." while starting
        // up, so connecting with a driver that adds module flags failed with
        // "Unrecognized option: --add-opens=..." instead of the actionable
        // "this driver needs Java 21" message.
        for jar in [
            "/tmp/dbx/drivers/dameng/agent.jar",
            "/tmp/dbx/drivers/ignite/agent.jar",
            "/tmp/dbx/drivers/highgo/agent.jar",
        ] {
            let args = agent_java_args(jar);
            let ignore_unrecognized = args
                .iter()
                .position(|arg| arg == "-XX:+IgnoreUnrecognizedVMOptions")
                .unwrap_or_else(|| panic!("{jar} should tolerate runtimes without module support"));
            let first_module_flag = args
                .iter()
                .position(|arg| arg.starts_with("--add-opens="))
                .unwrap_or_else(|| panic!("{jar} should still open the JDK modules it needs"));

            assert!(
                ignore_unrecognized < first_module_flag,
                "module flags must be preceded by the ignore flag: {args:?}"
            );
        }
    }

    #[test]
    fn agent_process_error_hint_matches_java_8_startup_failure() {
        // Captured from a real Java 8 runtime that was handed the module flags.
        let module_rejection = "Unrecognized option: --add-opens=java.base/java.net=ALL-UNNAMED\n\
                                Error: Could not create the Java Virtual Machine.\n\
                                Error: A fatal exception has occurred. Program will exit.";
        assert_eq!(agent_process_error_hint(module_rejection), None);

        let full_class_version = "Error: A JNI error has occurred, please check your installation and try again\n\
                                  Exception in thread \"main\" java.lang.UnsupportedClassVersionError: com/dbx/agent/dameng/DamengAgent has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 52.0\n\
                                  \tat sun.launcher.LauncherHelper.checkAndLoadMain(LauncherHelper.java:634)";
        assert_eq!(agent_process_error_hint(full_class_version), Some(AGENT_JAVA_TOO_OLD_MESSAGE));

        // Only the last stderr lines survive in the tail, so anything from the
        // class-version failure is enough on its own.
        assert_eq!(
            agent_process_error_hint("java.lang.UnsupportedClassVersionError"),
            Some(AGENT_JAVA_TOO_OLD_MESSAGE)
        );
        assert_eq!(
            agent_process_error_hint("this version of the Java Runtime only recognizes class file versions up to 52.0"),
            Some(AGENT_JAVA_TOO_OLD_MESSAGE)
        );
        assert_eq!(agent_process_error_hint("java.net.ConnectException: Connection refused"), None);
    }

    #[test]
    fn agent_java_args_open_jdk_internals_for_ignite() {
        let args = agent_java_args("/tmp/dbx/drivers/ignite/agent.jar");

        assert!(args.iter().any(|arg| arg == "--add-opens=java.base/java.nio=ALL-UNNAMED"));
        assert!(args.iter().any(|arg| arg == "--add-opens=java.base/java.util=ALL-UNNAMED"));
        assert!(args.iter().any(|arg| arg == "--add-opens=java.base/java.lang=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_open_java_nio_for_snowflake_arrow() {
        let args = agent_java_args("/tmp/dbx/drivers/snowflake/agent.jar");

        assert!(args.iter().any(|arg| arg == "--add-opens=java.base/java.nio=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_do_not_open_jdk_internals_for_other_agents() {
        let args = agent_java_args("/tmp/dbx/drivers/kylin/agent.jar");

        assert!(!args.iter().any(|arg| arg == "--add-opens=java.base/java.nio=ALL-UNNAMED"));
    }

    #[test]
    fn agent_java_args_include_custom_jvm_options_before_jar() {
        let args = agent_java_args_with_extra(
            "/tmp/dbx/drivers/hive/agent.jar",
            Some("-Djava.security.auth.login.config=C:\\jaas.conf -Djavax.security.auth.useSubjectCredsOnly=false"),
        );

        let login_config = args
            .iter()
            .position(|arg| arg == "-Djava.security.auth.login.config=C:\\jaas.conf")
            .expect("custom JAAS option should be present");
        let jar = args.iter().position(|arg| arg == "-jar").expect("agent jar marker should be present");

        assert!(login_config < jar);
        assert!(args.iter().any(|arg| arg == "-Djavax.security.auth.useSubjectCredsOnly=false"));
    }

    /// A portable profile derives its agent directory from a canonicalized
    /// data directory, and Windows `canonicalize` answers with `\\?\D:\...`.
    /// The Java launcher cannot resolve a main class from such a jar (#15318),
    /// so the launch spec has to carry the plain spelling.
    #[cfg(target_os = "windows")]
    #[test]
    fn java_launch_uses_the_plain_spelling_of_a_verbatim_jar_path() {
        let spec = AgentLaunchSpec::java_jar("java", r"\\?\D:\DBX\data\agents\drivers\iris\agent.jar");
        let jar = spec.args.iter().position(|arg| arg == "-jar").expect("agent jar marker should be present");

        assert_eq!(spec.args[jar + 1], r"D:\DBX\data\agents\drivers\iris\agent.jar");
        assert_eq!(spec.working_dir.as_deref(), Some(Path::new(r"\\?\D:\DBX\data\agents\drivers\iris")));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn java_compatible_path_keeps_the_paths_it_cannot_express_plainly() {
        assert_eq!(
            java_compatible_path(Path::new(r"\\?\UNC\server\share\agent.jar")),
            PathBuf::from(r"\\server\share\agent.jar")
        );
        let volume = r"\\?\Volume{4c1b02c1-0000-0000-0000-100000000000}\data\agent.jar";
        assert_eq!(
            java_compatible_path(Path::new(volume)),
            PathBuf::from(volume),
            "a volume path has no plain spelling"
        );
        assert_eq!(java_compatible_path(Path::new(r"D:\DBX\agent.jar")), PathBuf::from(r"D:\DBX\agent.jar"));
        for ambiguous in [r"\\?\D:\DBX.\agent.jar", r"\\?\D:\DBX \agent.jar"] {
            assert_eq!(java_compatible_path(Path::new(ambiguous)), PathBuf::from(ambiguous));
        }
        let long = format!(r"\\?\D:\{}\agent.jar", "a".repeat(280));
        assert_eq!(java_compatible_path(Path::new(&long)), PathBuf::from(&long), "a long path keeps its prefix");
    }

    /// End to end: the Java launcher the app ships cannot resolve a main class
    /// in a jar addressed by a verbatim path, and the launch spec the app builds
    /// from that same jar starts the agent (#15318).
    ///
    /// It needs the bundled JRE and a real driver jar, so it stays opt in:
    /// `DBX_E2E_JAVA=<jre>\bin\java.exe DBX_E2E_AGENT_JAR=<driver>\agent.jar`
    /// `cargo test -p dbx-driver-agent -- --ignored launches_the_agent`
    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore = "needs the bundled JRE and a driver jar; see the doc comment"]
    async fn launches_the_agent_through_a_verbatim_jar_path() {
        let java = std::env::var("DBX_E2E_JAVA").expect("DBX_E2E_JAVA should point at the bundled java.exe");
        let jar = std::env::var("DBX_E2E_AGENT_JAR").expect("DBX_E2E_AGENT_JAR should point at a driver jar");
        let verbatim = std::fs::canonicalize(&jar).expect("canonicalize the driver jar");
        let verbatim = verbatim.to_string_lossy().into_owned();
        assert!(verbatim.starts_with(r"\\?\"), "expected a verbatim path, got {verbatim}");

        let raw =
            std::process::Command::new(&java).args(["-jar", verbatim.as_str()]).output().expect("run the launcher");
        assert!(!raw.status.success(), "the launcher must not resolve a main class through a verbatim path");
        let stderr = String::from_utf8_lossy(&raw.stderr);
        assert!(stderr.contains("ClassNotFoundException"), "unexpected stderr: {stderr}");

        let launch = AgentLaunchSpec::java_jar(&java, &verbatim);
        let runtime = AgentRuntimeClient::spawn(launch, "e2e").await.expect("the agent should start");
        runtime.kill_and_wait().await;
    }

    #[test]
    fn agent_java_args_include_connection_jvm_options_after_env_options() {
        let args = agent_java_args_with_extra_opts(
            "/tmp/dbx/drivers/hive/agent.jar",
            Some("-Djava.security.krb5.conf=/etc/global-krb5.conf"),
            &["-Djava.security.krb5.conf=/etc/connection-krb5.conf".to_string()],
        );

        let global = args
            .iter()
            .position(|arg| arg == "-Djava.security.krb5.conf=/etc/global-krb5.conf")
            .expect("global krb5 option should be present");
        let connection = args
            .iter()
            .position(|arg| arg == "-Djava.security.krb5.conf=/etc/connection-krb5.conf")
            .expect("connection krb5 option should be present");
        let jar = args.iter().position(|arg| arg == "-jar").expect("agent jar marker should be present");

        assert!(global < connection);
        assert!(connection < jar);
    }

    #[test]
    fn connection_java_system_properties_allow_flags_and_values_with_spaces() {
        validate_dameng_java_system_properties(&[
            "-Djava.net.preferIPv4Stack".to_string(),
            "-Ddm.config.path=C:\\Program Files\\DM\\dm.ini".to_string(),
        ])
        .unwrap();
    }

    #[test]
    fn connection_java_system_properties_reject_launcher_options_and_empty_keys() {
        for option in ["-jar", "-javaagent:agent.jar", "-agentpath:agent.dll", "-Xmx1g", "", "-D", "-D=value"] {
            assert!(validate_dameng_java_system_properties(&[option.to_string()]).is_err(), "{option}");
        }
    }

    #[test]
    fn connection_java_system_properties_reject_shell_quotes() {
        assert!(validate_dameng_java_system_properties(&[
            r#"-Ddm.config.path="C:\Program Files\DM\dm.ini""#.to_string(),
        ])
        .is_err());
    }

    #[test]
    fn agent_java_opts_parser_preserves_quoted_windows_paths() {
        let args = parse_agent_java_opts(
            r#"-Djava.security.krb5.conf="C:\Program Files\MIT\Kerberos5\krb5.ini" -Dsun.security.krb5.debug=true"#,
        );

        assert_eq!(
            args,
            vec![
                "-Djava.security.krb5.conf=C:\\Program Files\\MIT\\Kerberos5\\krb5.ini",
                "-Dsun.security.krb5.debug=true"
            ]
        );
    }

    #[test]
    fn agent_process_environment_removes_common_proxy_variables() {
        let proxy_env_vars = agent_proxy_env_vars();

        for key in
            ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]
        {
            assert!(proxy_env_vars.contains(&key));
        }
    }

    #[test]
    fn decodes_non_utf8_agent_lines_lossily() {
        let mut reader =
            Cursor::new(vec![b'{', b'"', b'e', b'r', b'r', b'o', b'r', b'"', b':', 0xB2, 0xE2, b'}', b'\n']);

        let line = read_agent_line(&mut reader, "response").expect("line should be readable");

        assert_eq!(line, format!("{{\"error\":{}}}\n", "\u{fffd}\u{fffd}"));
    }

    #[test]
    fn reads_agent_json_responses_after_bounded_noise_and_resets_the_limit() {
        let mut input = String::new();
        for _ in 0..MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES {
            input.push_str("driver banner\n");
        }
        input.push_str("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":true}\n");
        for index in 0..MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES {
            if index % 2 == 0 {
                input.push('\n');
            } else {
                input.push_str("more driver chatter\n");
            }
        }
        input.push_str("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":false}\n");
        let mut reader = Cursor::new(input.into_bytes());

        let (_, first) = read_agent_json_response(&mut reader).unwrap();
        let (_, second) = read_agent_json_response(&mut reader).unwrap();

        assert_eq!(first["id"], 1);
        assert_eq!(second["id"], 2);
    }

    #[test]
    fn reads_immediate_agent_json_response_without_noise() {
        let mut reader = Cursor::new(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":true}\n".to_vec());

        let (line, response) = read_agent_json_response(&mut reader).unwrap();

        assert_eq!(line, "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":true}\n");
        assert_eq!(response["id"], 7);
    }

    #[test]
    fn rejects_unbounded_agent_stdout_noise_with_bounded_diagnostics() {
        let long_noise = "x".repeat(AGENT_STDOUT_NOISE_SAMPLE_CHARS + 40);
        let input = format!("{long_noise}\n").repeat(MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES + 1);
        let mut reader = Cursor::new(input.into_bytes());

        let error = read_agent_json_response(&mut reader).unwrap_err();

        assert!(error.contains("exceeded maximum consecutive stdout noise lines (8)"));
        assert!(error.contains("sampled agent stdout noise:"));
        assert!(error.contains('…'));
        assert!(error.len() < 700, "diagnostic was not bounded: {} bytes", error.len());
    }

    #[test]
    fn preserves_agent_response_line_size_limit() {
        let mut reader = Cursor::new(b"123456789".to_vec());

        let error = read_agent_line_with_limit(&mut reader, "response", 8).unwrap_err();

        assert_eq!(error, "Agent response exceeded maximum size (8 bytes)");
    }

    #[test]
    fn formats_agent_process_error_with_exit_status_and_stderr_tail() {
        let mut stderr_tail = StderrTail::default();
        stderr_tail.push_line("java.lang.NoClassDefFoundError: org/apache/hive/jdbc/HiveDriver".to_string());
        stderr_tail.push_line("\tat com.dbx.agent.hive.HiveAgent.connect(HiveAgent.kt:21)".to_string());

        let message = format_agent_process_error(
            "Failed to read response from agent: end of stream",
            Some("exit status: 1".to_string()),
            &stderr_tail,
        );

        assert!(message.contains("Failed to read response from agent: end of stream"));
        assert!(message.contains("agent process exited with exit status: 1"));
        assert!(message.contains("recent stderr:"));
        assert!(message.contains("NoClassDefFoundError"));
        assert!(message.contains("HiveAgent.connect"));
    }

    #[test]
    fn startup_error_waits_briefly_for_exit_status_and_stderr_tail() {
        let mut child = test_shell_command(
            "echo ready; sleep 0.05; echo 'java.lang.UnsupportedClassVersionError: class file version 65.0' >&2; exit 1",
            "[Console]::Out.WriteLine('ready'); Start-Sleep -Milliseconds 50; [Console]::Error.WriteLine('java.lang.UnsupportedClassVersionError: class file version 65.0'); exit 1",
        )
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("child should start");
        let stderr_tail = Arc::new(Mutex::new(StderrTail::default()));
        start_stderr_collector(child.stderr.take().expect("stderr should be piped"), Arc::clone(&stderr_tail));

        let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout should be piped"));
        assert_eq!(read_agent_line(&mut stdout, "test startup").unwrap().trim_end_matches(['\r', '\n']), "ready");

        std::thread::sleep(Duration::from_millis(200));

        let message = format_agent_startup_error(
            "Failed to read startup line from agent: end of stream",
            &mut child,
            &stderr_tail,
        );

        assert!(message.contains("Failed to read startup line from agent: end of stream"));
        let expected_exit = if cfg!(windows) {
            "agent process exited with exit code: 1"
        } else {
            "agent process exited with exit status: 1"
        };
        assert!(message.contains(expected_exit), "unexpected message: {message}");
        assert!(message.contains("Agent requires Java 21"));
        assert!(message.contains("details: Failed to read startup line from agent: end of stream"));
        assert!(message.contains("UnsupportedClassVersionError"));
    }

    #[test]
    fn startup_interference_errors_carry_the_agent_store_dir_for_trust_hints() {
        let store = std::env::temp_dir().join("dbx-startup-trust-hint-test").join("agents");
        let launch = AgentLaunchSpec::java_jar(
            store.join("jre-21").join("bin").join("java"),
            store.join("drivers").join("mongodb").join("agent.jar"),
        );
        let expected_marker = format!("{AGENT_STARTUP_TRUST_DIR_MARKER}{}", store.display());

        let timeout = with_agent_startup_trust_hint("Agent startup timed out (15s)".to_string(), &launch);
        assert!(timeout.starts_with("Agent startup timed out (15s)\n"));
        assert!(timeout.ends_with(&expected_marker), "unexpected message: {timeout}");

        let spawn_failure =
            with_agent_startup_trust_hint("Failed to spawn agent process java: Access is denied".to_string(), &launch);
        assert!(spawn_failure.ends_with(&expected_marker), "unexpected message: {spawn_failure}");

        let silent_exit =
            with_agent_startup_trust_hint("Failed to read startup line from agent: end of stream".to_string(), &launch);
        assert!(silent_exit.ends_with(&expected_marker), "unexpected message: {silent_exit}");

        // Adding the hint twice must stay idempotent.
        assert_eq!(with_agent_startup_trust_hint(timeout.clone(), &launch), timeout);
    }

    #[test]
    fn startup_trust_hint_skips_diagnosed_and_non_agent_store_launches() {
        let store = std::env::temp_dir().join("dbx-startup-trust-hint-skipped").join("agents");
        let launch = AgentLaunchSpec::java_jar(
            store.join("jre-21").join("bin").join("java"),
            store.join("drivers").join("mongodb").join("agent.jar"),
        );
        let diagnosed = "Agent requires Java 21, but DBX started it with an older Java runtime.";
        assert_eq!(with_agent_startup_trust_hint(diagnosed.to_string(), &launch), diagnosed);

        let with_stderr = "Agent startup timed out (15s). recent stderr:\njava.lang.OutOfMemoryError";
        assert_eq!(with_agent_startup_trust_hint(with_stderr.to_string(), &launch), with_stderr);

        let timeout = "Agent startup timed out (15s)".to_string();
        let arbitrary = AgentLaunchSpec::new("python").with_working_dir(store.join("scripts"));
        assert_eq!(with_agent_startup_trust_hint(timeout.clone(), &arbitrary), timeout);
        let no_working_dir = AgentLaunchSpec::new("python");
        assert_eq!(with_agent_startup_trust_hint(timeout.clone(), &no_working_dir), timeout);
    }

    #[test]
    fn startup_retry_only_accepts_premature_eof_without_java_version_failure() {
        assert!(is_retryable_agent_startup_error(
            "Failed to read startup line from agent: end of stream. agent process exited with exit code: 2"
        ));
        // The launch command is appended to startup failures; it must not hide
        // the premature-EOF marker the retry decision is based on.
        assert!(is_retryable_agent_startup_error(&with_launch_command(
            "Failed to read startup line from agent: end of stream".to_string(),
            "java -jar agent.jar",
        )));
        assert!(!is_retryable_agent_startup_error("Agent startup timed out (15s)"));
        // Tied to the producer, not to a copy of its wording.
        assert!(is_retryable_agent_startup_error(&agent_eof_error("startup line")));
        assert!(!is_retryable_agent_startup_error(&format!(
            "{AGENT_JAVA_TOO_OLD_MESSAGE}. details: Failed to read startup line from agent: end of stream"
        )));
    }

    #[tokio::test]
    async fn stderr_collector_marks_the_tail_finished_at_eof() {
        let mut child = test_shell_command(
            "echo agent-stderr-line >&2; exit 1",
            "[Console]::Error.WriteLine('agent-stderr-line'); exit 1",
        )
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
        let stderr_tail = Arc::new(Mutex::new(StderrTail::with_capacity(STDERR_TAIL_LINES)));
        start_stderr_collector(child.stderr.take().unwrap(), stderr_tail.clone());

        let deadline = Instant::now() + Duration::from_secs(10);
        while !stderr_tail_finished(&stderr_tail) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        assert!(stderr_tail_finished(&stderr_tail), "the collector must signal EOF");
        let snapshot = stderr_tail.lock().unwrap().snapshot();
        assert!(snapshot.contains("agent-stderr-line"), "{snapshot}");
        let _ = child.wait();
    }

    #[tokio::test]
    async fn armed_startup_failure_reports_the_runtime_hint_that_vetoed_the_retry() {
        // Production always spawns with a deadline, and there `startup_error`
        // does not wait for the stderr tail: the report only names the old
        // runtime if the drain ran before it was rendered.
        let test_id = uuid::Uuid::new_v4();
        let script = std::env::temp_dir().join(format!("dbx-agent-armed-startup-{test_id}.py"));
        let counter = std::env::temp_dir().join(format!("dbx-agent-armed-startup-{test_id}.count"));
        std::fs::write(
            &script,
            "import pathlib, sys\n\
             counter = pathlib.Path(sys.argv[1])\n\
             counter.write_text(str(int(counter.read_text()) + 1) if counter.exists() else '1')\n\
             sys.stderr.write('java.lang.UnsupportedClassVersionError: class file version 65.0')\n\
             sys.stderr.flush()\n\
             sys.exit(1)\n",
        )
        .unwrap();
        let _ = std::fs::remove_file(&counter);
        let launch = AgentLaunchSpec::new(test_python())
            .with_args(vec![script.to_string_lossy().to_string(), counter.to_string_lossy().to_string()]);

        let error = AgentRuntimeClient::spawn_before(launch, "test", Instant::now() + Duration::from_secs(30))
            .await
            .err()
            .unwrap();

        let attempts = std::fs::read_to_string(&counter).unwrap().trim().to_string();
        let _ = std::fs::remove_file(&script);
        let _ = std::fs::remove_file(&counter);
        assert!(error.contains(AGENT_JAVA_TOO_OLD_MESSAGE), "{error}");
        assert!(error.contains("launch command:"), "{error}");
        assert_eq!(attempts, "1", "a deterministic JVM failure must not be retried: {error}");
    }

    #[test]
    fn startup_is_not_retried_when_the_tail_reports_an_old_runtime() {
        let tail = Arc::new(Mutex::new(StderrTail::with_capacity(STDERR_TAIL_LINES)));
        tail.lock().unwrap().push_line(
            "java.lang.UnsupportedClassVersionError: com/dbx/agent/iris/IrisAgent has been compiled by a more recent version of the Java Runtime".to_string(),
        );

        assert!(is_retryable_agent_startup_error(&agent_eof_error("startup line")));
        assert!(!agent_startup_is_retryable(&agent_eof_error("startup line"), &tail));
    }

    #[tokio::test]
    async fn shared_runtime_retries_once_after_premature_startup_eof() {
        for observed in [false, true] {
            let test_id = uuid::Uuid::new_v4();
            let script_path = std::env::temp_dir().join(format!("dbx-agent-startup-retry-{test_id}.py"));
            let counter_path = std::env::temp_dir().join(format!("dbx-agent-startup-retry-{test_id}.count"));
            std::fs::write(
                &script_path,
                r#"import json, pathlib, sys
counter_path = pathlib.Path(sys.argv[1])
attempt = int(counter_path.read_text()) + 1 if counter_path.exists() else 1
counter_path.write_text(str(attempt))
if attempt == 1:
    print('transient startup failure', file=sys.stderr, flush=True)
    sys.exit(2)
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}), flush=True)
"#,
            )
            .unwrap();

            let launch = AgentLaunchSpec::new(test_python())
                .with_args([script_path.to_string_lossy().to_string(), counter_path.to_string_lossy().to_string()]);
            let (startup, cleanup) = crate::startup_cleanup::StartupCleanup::new_pair();
            let runtime = if observed {
                AgentRuntimeClient::spawn_before_observed(
                    launch,
                    "test",
                    Instant::now() + Duration::from_secs(5),
                    &startup,
                )
                .await
            } else {
                AgentRuntimeClient::spawn(launch, "test").await
            }
            .unwrap();
            drop(startup);

            assert_eq!(std::fs::read_to_string(&counter_path).unwrap(), "2");
            runtime.kill_and_wait().await;
            tokio::time::timeout(Duration::from_secs(3), cleanup.wait_until_settled()).await.unwrap();
            assert_eq!(cleanup.snapshot().children_started, if observed { 2 } else { 0 });
            assert_eq!(cleanup.snapshot().children_exited, if observed { 2 } else { 0 });
            let _ = std::fs::remove_file(script_path);
            let _ = std::fs::remove_file(counter_path);
        }
    }

    #[test]
    fn runtime_agent_process_error_does_not_wait_for_live_child() {
        let child = test_shell_command("sleep 2", "Start-Sleep -Seconds 2")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("child should start");
        let mut client = AgentDriverClient {
            child: Some(child),
            stdin: None,
            stdout: None,
            stderr_tail: Arc::new(Mutex::new(StderrTail::default())),
            handshake: None,
            session_exact_metadata_identity: None,
            next_id: 0,
            shared_runtime: None,
            agent_session_id: None,
            cached_query: None,
            connected_compatibility_mode: None,
            identifier_quote: None,
            dedicated_transaction_query_cancel: false,
        };

        let started_at = std::time::Instant::now();
        let message = client.format_agent_process_error("Agent RPC error (-1): syntax error");

        assert!(started_at.elapsed() < std::time::Duration::from_millis(500));
        assert!(message.contains("Agent RPC error (-1): syntax error"));
        assert!(!message.contains("agent process exited"));
    }

    #[test]
    fn rpc_response_errors_do_not_require_process_stderr_diagnostics() {
        assert!(is_agent_rpc_response_error(
            "Agent RPC error (-1): ETCD_CAS_CONFLICT: key changed after it was loaded"
        ));
        assert!(!is_agent_rpc_response_error("Failed to read response from agent: end of stream"));
    }

    #[tokio::test]
    async fn dedicated_startup_cancellation_and_deadline_reap_before_channel_delivery() {
        use std::io::Read;
        for handshake in [false, true] {
            for cancel in [false, true] {
                let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                let port = listener.local_addr().unwrap().port();
                let script = if handshake {
                    "import socket,sys,time\nprint('{\"ready\":true}',flush=True)\nsys.stdin.readline()\ns=socket.create_connection(('127.0.0.1',int(sys.argv[1])))\ntime.sleep(30)\n"
                } else {
                    "import socket,sys,time\ns=socket.create_connection(('127.0.0.1',int(sys.argv[1])))\ntime.sleep(30)\n"
                };
                let launch = AgentLaunchSpec::new(test_python()).with_args([
                    "-u".to_string(),
                    "-c".to_string(),
                    script.to_string(),
                    port.to_string(),
                ]);
                let (startup, cleanup) = crate::startup_cleanup::StartupCleanup::new_pair();
                let task = tokio::spawn(async move {
                    AgentRuntimeClient::spawn_before_observed(
                        launch,
                        "test",
                        Instant::now() + Duration::from_secs(2),
                        &startup,
                    )
                    .await
                });
                listener.set_nonblocking(true).unwrap();
                let connected = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        match listener.accept() {
                            Ok((stream, _)) => break stream,
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                tokio::time::sleep(Duration::from_millis(10)).await;
                            }
                            Err(error) => panic!("startup witness accept failed: {error}"),
                        }
                    }
                })
                .await;
                if connected.is_err() {
                    task.abort();
                    panic!("agent did not reach startup stage (handshake={handshake})");
                }
                let mut stream = connected.unwrap();
                stream.set_nonblocking(false).unwrap();
                if cancel {
                    task.abort();
                    assert!(matches!(task.await, Err(error) if error.is_cancelled()));
                } else {
                    let result = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
                    assert!(result.is_err());
                }
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let closed = tokio::task::spawn_blocking(move || stream.read(&mut [0u8; 1])).await.unwrap();
                match closed {
                    Ok(0) => {}
                    Err(error)
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                        ) => {}
                    other => panic!("startup child survived cancellation/deadline: {other:?}"),
                }
                tokio::time::timeout(Duration::from_secs(3), cleanup.wait_until_settled()).await.unwrap();
                assert_eq!(cleanup.snapshot().children_started, 1);
                assert_eq!(cleanup.snapshot().children_exited, 1);
            }
        }
    }

    #[tokio::test]
    async fn dedicated_startup_deadline_bounds_stderr_drain_after_stdout_eof() {
        // The process is still alive when the ready reader sees EOF. Waiting
        // the full one-second stderr grace would overrun the original deadline.
        let launch =
            AgentLaunchSpec::new(test_python()).with_args(["-u", "-c", "import os, time; os.close(1); time.sleep(30)"]);
        let (startup, cleanup) = crate::startup_cleanup::StartupCleanup::new_pair();
        let deadline = Instant::now() + Duration::from_millis(350);
        let result = tokio::time::timeout(
            Duration::from_millis(900),
            AgentRuntimeClient::spawn_before_observed(launch, "test", deadline, &startup),
        )
        .await;
        drop(startup);
        tokio::time::timeout(Duration::from_secs(3), cleanup.wait_until_settled()).await.unwrap();
        assert_eq!(cleanup.snapshot().children_started, 1);
        assert_eq!(cleanup.snapshot().children_exited, 1);

        let error = result.expect("stderr drain exceeded the startup budget").err().expect("agent never sent ready");
        assert!(error.starts_with("Agent startup deadline exceeded"), "{error}");
        assert!(error.contains("launch command:"), "{error}");
        assert!(!error.contains("time.sleep"), "{error}");
    }

    #[tokio::test]
    async fn dedicated_startup_expired_deadline_never_launches() {
        let error = AgentRuntimeClient::spawn_before(
            AgentLaunchSpec::new("dbx-nonexistent-startup-test"),
            "test",
            Instant::now(),
        )
        .await
        .err()
        .unwrap();
        assert!(error.starts_with("Agent startup deadline exceeded"), "{error}");
        assert!(error.contains("launch command:"), "{error}");
    }

    #[tokio::test]
    async fn startup_failure_reports_the_command_that_ran() {
        let launch = AgentLaunchSpec::new(test_python()).with_args([
            "-u",
            "-c",
            "import sys\nsys.stderr.write('Error: Could not find or load main class com.dbx.agent.iris.IrisAgent\\n')\nsys.exit(1)\n",
        ]);
        let error = AgentRuntimeClient::spawn(launch, "test").await.err().expect("startup should fail");
        let (_, command) = error.split_once("launch command: ").expect("startup error should name the command");
        assert!(command.starts_with(test_python()), "command should start with the agent program: {command}");
        assert!(!command.contains("-c"), "command must hide configured arguments: {command}");
        assert!(error.contains("com.dbx.agent.iris.IrisAgent"), "stderr tail should still be reported: {error}");
    }

    #[test]
    fn launch_display_hides_both_sources_of_configured_java_options() {
        let jar = "drivers/dameng/agent.jar";
        let (args, configured) = super::build_agent_java_args(
            jar,
            Some("'-Dservice.key=env-configured' -jar env-configured.jar"),
            &["--add-opens=java.base/connection-configured=ALL-UNNAMED".to_owned()],
        );
        assert_eq!(
            &args[configured.clone()],
            [
                "-Dservice.key=env-configured",
                "-jar",
                "env-configured.jar",
                "--add-opens=java.base/connection-configured=ALL-UNNAMED",
            ]
        );
        let launch = AgentLaunchSpec { args, configured_java_args: Some(configured), ..AgentLaunchSpec::new("java") };
        let display = launch_display(&launch);
        assert!(display.contains("-jar drivers/dameng/agent.jar"), "{display}");
        assert!(display.contains("--add-opens=java.base/java.net=ALL-UNNAMED"), "{display}");
        assert!(!display.contains("env-configured") && !display.contains("connection-configured"), "{display}");
    }

    #[test]
    fn launch_display_does_not_trust_replacements_for_dbx_generated_arguments() {
        let launch = AgentLaunchSpec::java_jar("java", "drivers/oracle/agent.jar")
            .with_args(["-jar", "private.jar", "--add-opens=java.base/private=ALL-UNNAMED"])
            .with_env([("KEY".to_string(), "private-env".to_string())]);

        assert_eq!(launch_display(&launch), "java *** *** *** (working directory: drivers/oracle)");
        assert!(!format!("{launch:?}").contains("private"));
    }

    #[test]
    fn launch_display_escapes_control_characters() {
        let launch = AgentLaunchSpec::new("java\nbin").with_working_dir("drivers\ntab\tdir");
        let display = launch_display(&launch);

        assert_eq!(display, "\"java\\nbin\" (working directory: \"drivers\\ntab\\tdir\")");
    }

    #[tokio::test]
    async fn startup_failure_does_not_retry_when_java_is_too_old() {
        // The JVM fix is deterministic, so a premature EOF caused by it must not
        // be retried: the hint lives in the stderr tail, not in the cause.
        let test_id = uuid::Uuid::new_v4();
        let script = std::env::temp_dir().join(format!("dbx-agent-java-old-{test_id}.py"));
        let counter = std::env::temp_dir().join(format!("dbx-agent-java-old-{test_id}.count"));
        std::fs::write(
            &script,
            "import pathlib, sys\n\
             counter = pathlib.Path(sys.argv[1])\n\
             counter.write_text(str(int(counter.read_text()) + 1) if counter.exists() else '1')\n\
             sys.stderr.write('java.lang.UnsupportedClassVersionError: com/dbx/agent/Agent has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 52.0\\n')\n\
             sys.exit(1)\n",
        )
        .unwrap();
        let _ = std::fs::remove_file(&counter);
        let launch = AgentLaunchSpec::new(test_python())
            .with_args(vec![script.to_string_lossy().to_string(), counter.to_string_lossy().to_string()]);

        let error = match AgentDriverClient::spawn(launch).await {
            Ok(_) => panic!("a java-too-old agent must not start"),
            Err(error) => error,
        };

        let attempts = std::fs::read_to_string(&counter).unwrap().trim().to_string();
        let _ = std::fs::remove_file(&script);
        let _ = std::fs::remove_file(&counter);
        assert!(error.contains(AGENT_JAVA_TOO_OLD_MESSAGE), "{error}");
        assert!(error.contains("launch command:"), "{error}");
        assert_eq!(attempts, "1", "a deterministic JVM failure must not be retried: {error}");
    }

    #[tokio::test]
    async fn startup_failure_does_not_retry_because_stderr_contains_the_marker() {
        let test_id = uuid::Uuid::new_v4();
        let script = std::env::temp_dir().join(format!("dbx-agent-stderr-marker-{test_id}.py"));
        let counter = std::env::temp_dir().join(format!("dbx-agent-stderr-marker-{test_id}.count"));
        std::fs::write(
            &script,
            "import pathlib, sys\n\
             counter = pathlib.Path(sys.argv[1])\n\
             counter.write_text(str(int(counter.read_text()) + 1) if counter.exists() else '1')\n\
             sys.stderr.write('Failed to read startup line from agent: end of stream\\n')\n\
             sys.stderr.flush()\n\
             print('{\"ready\": false}', flush=True)\n\
             sys.stdin.read()\n",
        )
        .unwrap();
        let _ = std::fs::remove_file(&counter);
        let launch = AgentLaunchSpec::new(test_python())
            .with_args(vec![script.to_string_lossy().to_string(), counter.to_string_lossy().to_string()]);

        let error = match AgentDriverClient::spawn(launch).await {
            Ok(_) => panic!("a not-ready agent must not start"),
            Err(error) => error,
        };

        assert!(error.contains("launch command:"), "{error}");
        let attempts = std::fs::read_to_string(&counter).unwrap().trim().to_string();
        let _ = std::fs::remove_file(&script);
        let _ = std::fs::remove_file(&counter);
        assert_eq!(attempts, "1", "only the cause may decide whether the agent is retried: {error}");
    }

    #[tokio::test]
    async fn startup_failure_does_not_retry_because_the_command_contains_the_marker() {
        // A custom argument is masked. On Unix the same marker (including
        // the colon) can also appear in a visible working directory.
        let test_id = uuid::Uuid::new_v4();
        let script_path = std::env::temp_dir().join(format!("dbx-agent-startup-marker-{test_id}.py"));
        let counter_path = std::env::temp_dir().join(format!("dbx-agent-startup-marker-{test_id}.count"));
        std::fs::write(
            &script_path,
            r#"import json, pathlib, sys
counter_path = pathlib.Path(sys.argv[1])
attempt = int(counter_path.read_text()) + 1 if counter_path.exists() else 1
counter_path.write_text(str(attempt))
print(json.dumps({'ready': False}), flush=True)
sys.stdin.read()
"#,
        )
        .unwrap();

        let launch = AgentLaunchSpec::new(test_python()).with_args(vec![
            script_path.to_string_lossy().to_string(),
            counter_path.to_string_lossy().to_string(),
            "-jar".to_string(),
            "Failed to read startup line from agent: end of stream.jar".to_string(),
        ]);
        #[cfg(unix)]
        let directory = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let launch = {
            let cwd = directory.path().join(agent_eof_error("startup line"));
            std::fs::create_dir(&cwd).unwrap();
            launch.with_working_dir(cwd)
        };

        let error = match AgentDriverClient::spawn(launch).await {
            Ok(_) => panic!("the launch should fail: the agent never reports ready"),
            Err(error) => error,
        };

        let (_, command) = error.split_once("launch command: ").expect("startup must report the command");
        assert!(!command.contains("end of stream.jar"), "{error}");
        #[cfg(unix)]
        assert!(command.contains(&agent_eof_error("startup line")), "{error}");
        assert_eq!(
            std::fs::read_to_string(&counter_path).unwrap(),
            "1",
            "a command that looks like a premature EOF must not trigger a retry: {error}"
        );
        let _ = std::fs::remove_file(script_path);
        let _ = std::fs::remove_file(counter_path);
    }

    #[test]
    fn launch_display_quotes_paths_with_spaces_and_names_the_working_directory() {
        let launch = AgentLaunchSpec::java_jar("java path/bin", "data dir/agent.jar");
        let display = launch_display(&launch);
        assert!(display.starts_with("\"java path/bin\" "), "{display}");
        assert!(display.ends_with(" -jar \"data dir/agent.jar\" (working directory: \"data dir\")"), "{display}");
    }

    #[test]
    fn launch_display_names_the_working_directory_of_a_relative_jar() {
        let launch = AgentLaunchSpec::java_jar("java", "agent.jar").with_working_dir("drivers/iris");
        let display = launch_display(&launch);
        assert!(display.ends_with(" -jar agent.jar (working directory: drivers/iris)"), "{display}");
    }

    #[tokio::test]
    async fn dedicated_startup_cleanup_does_not_treat_a_poisoned_reaper_as_exit_confirmation() {
        let (startup, cleanup) = crate::startup_cleanup::StartupCleanup::new_pair();
        let launch = AgentLaunchSpec::new(test_python()).with_args([
            "-u", "-c",
            "import json,sys\nprint('{\"ready\":true}',flush=True)\nfor line in sys.stdin:\n r=json.loads(line)\n print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}),flush=True)\n",
        ]);
        let runtime = AgentRuntimeClient::spawn_before_observed(
            launch,
            "test",
            Instant::now() + Duration::from_secs(5),
            &startup,
        )
        .await
        .unwrap();
        drop(startup);
        let child = runtime.child.clone();
        let poisoned = std::thread::spawn(move || {
            let _lock = child.lock().unwrap();
            panic!("test-only child lock poison");
        })
        .join()
        .is_err();
        runtime.kill();
        super::wait_for_shared_agent_reaper(runtime.child_reaped.clone()).await;
        let failure_observed = tokio::time::timeout(Duration::from_secs(3), async {
            while cleanup.snapshot().children_with_wait_failure == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        let failed = cleanup.snapshot();
        let actual_exit = {
            let mut child = runtime.child.lock().unwrap_or_else(|error| error.into_inner());
            let _ = child.kill();
            child.wait().is_ok()
        };
        runtime.startup_exit.as_ref().unwrap().wait_finished(actual_exit);
        assert!(poisoned);
        assert!(failure_observed.is_ok());
        assert_eq!(failed.children_exited, 0);
        assert_eq!(failed.children_with_wait_failure, 1);
        assert!(!failed.is_settled());
        assert!(cleanup.snapshot().is_settled());
        assert!(runtime.wait_for_exit(Duration::ZERO).await);
    }

    #[tokio::test]
    async fn dedicated_startup_handoff_preserves_the_live_runtime() {
        let launch = AgentLaunchSpec::new(test_python()).with_args([
            "-u", "-c",
            "import json,sys\nprint('{\"ready\":true}',flush=True)\nfor line in sys.stdin:\n r=json.loads(line)\n v={'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']} if r['method']=='handshake' else {'ok':True}\n print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':v}),flush=True)\n",
        ]);
        let runtime =
            AgentRuntimeClient::spawn_before(launch, "test", Instant::now() + Duration::from_secs(5)).await.unwrap();
        let reply: serde_json::Value =
            runtime.call("probe", serde_json::json!({}), Some(Duration::from_secs(2)), None).await.unwrap();
        assert_eq!(reply, serde_json::json!({"ok":true}));
        assert!(!runtime.is_failed());
        runtime.kill_and_wait().await;
        assert!(runtime.child_reaped.load(Ordering::Acquire));
    }

    async fn spawn_stateful_test_runtime(prefix: &str) -> (Arc<AgentRuntimeClient>, std::path::PathBuf) {
        let script_path = std::env::temp_dir().join(format!("dbx-agent-{prefix}-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys, threading, time
print(json.dumps({'ready': True}), flush=True)
state_lock = threading.Lock()
output_lock = threading.Lock()
session_locks = {}
blocked = {}
query_count = 0
cancel_count = 0

def write_response(req, result=None, error=None):
    response = {'jsonrpc': '2.0', 'id': req['id']}
    if error is None:
        response['result'] = result
    else:
        response['error'] = {'code': -1, 'message': error}
    with output_lock:
        print(json.dumps(response), flush=True)

def session_lock(session_id):
    with state_lock:
        return session_locks.setdefault(session_id, threading.Lock())

def respond(req):
    global query_count, cancel_count
    method = req['method']
    params = req.get('params', {})
    if method == 'handshake':
        write_response(req, {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']})
        return
    if method == 'query_count':
        with state_lock:
            value = query_count
        write_response(req, value)
        return
    if method == 'cancel_count':
        with state_lock:
            value = cancel_count
        write_response(req, value)
        return
    if method == 'blocked_count':
        with state_lock:
            value = len(blocked)
        write_response(req, value)
        return
    if method == 'cancel_session':
        session_id = params['agentSessionId']
        with state_lock:
            cancel_count += 1
            event = blocked.get(session_id)
        if event is not None:
            event.set()
        write_response(req, {'ok': True})
        return

    session_id = params.get('agentSessionId', '__legacy__')
    with session_lock(session_id):
        if method == 'get_columns':
            write_response(req, params)
            return
        if method in ('execute_query', 'start_table_read', 'get_explain_info'):
            sql = params.get('sql', '')
            with state_lock:
                query_count += 1
                current_count = query_count
            if sql.startswith('slow'):
                event = threading.Event()
                with state_lock:
                    blocked[session_id] = event
                event.wait(2)
                with state_lock:
                    blocked.pop(session_id, None)
            if sql == 'error':
                write_response(req, error='synthetic query error')
                return
            if method == 'start_table_read':
                write_response(req, {'rows': [], 'session_id': None, 'has_more': False})
                return
            write_response(req, {'sql': sql, 'count': current_count})
            return
        if method == 'execute_transaction':
            statements = params.get('statements', [])
            if statements == ['slow']:
                time.sleep(1.2)
            write_response(req, {'ok': True})
            return
        write_response(req, {'ok': True})

for line in sys.stdin:
    threading.Thread(target=respond, args=(json.loads(line),), daemon=True).start()
"#,
        )
        .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(python).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        (runtime, script_path)
    }

    async fn runtime_counter(runtime: &Arc<AgentRuntimeClient>, method: &str) -> u64 {
        runtime.call(method, serde_json::json!({}), Some(Duration::from_secs(2)), None).await.unwrap()
    }

    #[tokio::test]
    async fn columns_rpc_preserves_explicit_schema_and_optional_current_schema() {
        let (runtime, script_path) = spawn_stateful_test_runtime("columns-context-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "columns-session".to_string());

        let contextual: serde_json::Value = client
            .get_columns_in_context("APP", "", "ORDERS_ALIAS", Some("SelectedOwner"), Some(Duration::from_secs(2)))
            .await
            .unwrap();
        assert_eq!(contextual["schema"], "");
        assert_eq!(contextual["current_schema"], "SelectedOwner");
        assert_eq!(contextual["table"], "ORDERS_ALIAS");
        assert_eq!(contextual["agentSessionId"], "columns-session");

        let qualified: serde_json::Value = client
            .get_columns_in_context(
                "APP",
                "ActualOwner",
                "ORDERS_ALIAS",
                Some("SelectedOwner"),
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap();
        assert_eq!(qualified["schema"], "ActualOwner");
        assert_eq!(qualified["current_schema"], "SelectedOwner");

        let legacy: serde_json::Value =
            client.get_columns("APP", "OWNER", "ORDERS_ALIAS", Some(Duration::from_secs(2))).await.unwrap();
        assert_eq!(legacy["schema"], "OWNER");
        assert!(legacy.get("current_schema").is_none());

        runtime.kill();
        wait_for_runtime_reap(&runtime).await;
        let _ = std::fs::remove_file(script_path);
    }

    async fn wait_for_runtime_reap(runtime: &AgentRuntimeClient) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !runtime.child_reaped.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("shared Agent child should be reaped");
    }

    #[tokio::test]
    async fn shared_runtime_kill_reaps_child_process() {
        let (runtime, script_path) = spawn_stateful_test_runtime("kill-reap-test").await;

        runtime.kill();
        wait_for_runtime_reap(&runtime).await;

        assert!(runtime.child.lock().unwrap().try_wait().unwrap().is_some());
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn shared_session_disconnect_is_idempotent_and_preserves_sibling() {
        let (runtime, script_path) = spawn_stateful_test_runtime("repeat-disconnect-test").await;
        runtime.increment_session_count();
        runtime.increment_session_count();
        let mut closing = AgentDriverClient::shared_session(runtime.clone(), "closing-session".to_string());
        let mut sibling = AgentDriverClient::shared_session(runtime.clone(), "sibling-session".to_string());
        closing.disconnect().await.unwrap();
        assert_eq!(runtime.active_session_count(), 1);
        assert_eq!(closing.disconnect().await.unwrap(), serde_json::Value::Null);
        assert_eq!(runtime.active_session_count(), 1);
        let reply: serde_json::Value = sibling.call("probe", serde_json::json!({})).await.unwrap();
        assert_eq!(reply, serde_json::json!({"ok": true}));
        assert!(!runtime.is_failed());
        sibling.disconnect().await.unwrap();
        runtime.kill_and_wait().await;
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn shared_runtime_kill_and_wait_joins_existing_reaper() {
        let (runtime, script_path) = spawn_stateful_test_runtime("kill-and-wait-reap-test").await;

        runtime.kill();
        runtime.kill_and_wait().await;

        assert!(runtime.child_reaped.load(Ordering::Acquire));
        assert!(runtime.child.lock().unwrap().try_wait().unwrap().is_some());
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn shared_runtime_timeout_cancels_session_with_and_without_token() {
        let (runtime, script_path) = spawn_stateful_test_runtime("timeout-cancel-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "timeout-session".to_string());

        let error = client
            .execute_query_with_timeout::<serde_json::Value>(
                serde_json::json!({"sql": "slow-without-token"}),
                Some(Duration::from_millis(75)),
            )
            .await
            .unwrap_err();
        assert!(error.contains("Agent RPC call timed out"));
        let typed_error = agent_error_from_legacy(&error, None);
        assert_eq!(typed_error.category(), Some(AgentErrorCategory::Timeout));
        assert_eq!(typed_error.operation_outcome(), AgentOperationOutcome::Unknown);
        let started = Instant::now();
        client
            .call_with_timeout::<serde_json::Value>("probe", serde_json::json!({}), Some(Duration::from_millis(500)))
            .await
            .unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));

        let error = client
            .execute_query_with_timeout_and_cancel::<serde_json::Value>(
                serde_json::json!({"sql": "slow-with-token"}),
                Some(Duration::from_millis(75)),
                Some(CancellationToken::new()),
            )
            .await
            .unwrap_err();
        assert!(error.contains("Agent RPC call timed out"));
        let typed_error = agent_error_from_legacy(&error, None);
        assert_eq!(typed_error.category(), Some(AgentErrorCategory::Timeout));
        assert_eq!(typed_error.operation_outcome(), AgentOperationOutcome::Unknown);
        let started = Instant::now();
        client
            .call_with_timeout::<serde_json::Value>("probe", serde_json::json!({}), Some(Duration::from_millis(500)))
            .await
            .unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(runtime_counter(&runtime, "cancel_count").await, 2);

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn native_explain_timeout_and_cancel_preserve_sibling_session() {
        let (runtime, script_path) = spawn_stateful_test_runtime("native-explain-cancel-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "explain-session".to_string());
        let mut sibling = AgentDriverClient::shared_session(runtime.clone(), "editor-session".to_string());
        let error = client
            .get_explain_info_with_timeout_and_cancel::<serde_json::Value>(
                serde_json::json!({"sql": "slow-timeout-plan"}),
                Some(Duration::from_millis(75)),
                None,
            )
            .await
            .unwrap_err();
        assert!(error.contains("Agent RPC call timed out"));
        // The cancel acknowledgement can precede the old worker's exit.
        // Drain its session lock before watching the next blocked request.
        client
            .call_with_timeout::<serde_json::Value>("probe", serde_json::json!({}), Some(Duration::from_millis(500)))
            .await
            .unwrap();
        let token = CancellationToken::new();
        let task_token = token.clone();
        let task = tokio::spawn(async move {
            let result = client
                .get_explain_info_with_timeout_and_cancel::<serde_json::Value>(
                    serde_json::json!({"sql": "slow-unlimited-plan"}),
                    None,
                    Some(task_token),
                )
                .await;
            (result, client)
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while runtime_counter(&runtime, "blocked_count").await == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        token.cancel();
        let (result, mut client) = tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap();
        let error = result.unwrap_err();
        assert!(error.contains("Query canceled"), "{error}");
        assert_eq!(runtime_counter(&runtime, "cancel_count").await, 2);
        client
            .call_with_timeout::<serde_json::Value>("probe", serde_json::json!({}), Some(Duration::from_millis(500)))
            .await
            .unwrap();
        let response: serde_json::Value = sibling.call("probe", serde_json::json!({})).await.unwrap();
        assert_eq!(response, serde_json::json!({"ok": true}));
        assert!(!runtime.is_failed());
        runtime.kill_and_wait().await;
        let _ = std::fs::remove_file(script_path);
    }
    #[tokio::test]
    async fn table_read_uses_the_supplied_rpc_timeout() {
        let (runtime, script_path) = spawn_stateful_test_runtime("table-read-timeout-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "table-read-session".to_string());
        let params = AgentTableReadStartParams {
            sql: "slow table export".to_string(),
            database: Some("TEST".to_string()),
            schema: Some("APP".to_string()),
            page_size: 100,
            max_rows: 100,
            fetch_size: Some(100),
            timeout_secs: Some(1),
        };

        let error = client
            .start_table_read_with_timeout_and_cancel::<serde_json::Value>(
                params,
                Some(Duration::from_millis(75)),
                Some(CancellationToken::new()),
            )
            .await
            .unwrap_err();
        assert!(error.contains("Agent RPC call timed out"));

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn cached_agent_query_handles_hits_errors_ttl_and_invalidation() {
        let (runtime, script_path) = spawn_stateful_test_runtime("query-cache-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "cache-session".to_string());
        let timeout = Some(Duration::from_secs(2));
        let cache_ttl = Duration::from_secs(1);

        let first: serde_json::Value = client
            .execute_query_cached_with_timeout(
                "same-key".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "same"}),
                timeout,
            )
            .await
            .unwrap();
        let second: serde_json::Value = client
            .execute_query_cached_with_timeout(
                "same-key".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "same"}),
                timeout,
            )
            .await
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(runtime_counter(&runtime, "query_count").await, 1);

        let first_error = client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "error-key".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "slow-cache-error"}),
                Some(Duration::from_millis(75)),
            )
            .await
            .unwrap_err();
        let second_error = client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "error-key".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "slow-cache-error"}),
                Some(Duration::from_millis(75)),
            )
            .await
            .unwrap_err();
        assert_eq!(first_error, second_error);
        assert!(first_error.contains("Agent RPC call timed out"));
        assert_eq!(runtime_counter(&runtime, "query_count").await, 2);

        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "ttl-key".to_string(),
                Duration::from_millis(20),
                serde_json::json!({"sql": "ttl"}),
                timeout,
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "ttl-key".to_string(),
                Duration::from_millis(20),
                serde_json::json!({"sql": "ttl"}),
                timeout,
            )
            .await
            .unwrap();
        assert_eq!(runtime_counter(&runtime, "query_count").await, 4);

        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "query-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-query"}),
                timeout,
            )
            .await
            .unwrap();
        client.execute_query::<serde_json::Value>(serde_json::json!({"sql": "ordinary"})).await.unwrap();
        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "query-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-query"}),
                timeout,
            )
            .await
            .unwrap();
        assert_eq!(runtime_counter(&runtime, "query_count").await, 7);

        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "batch-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-batch"}),
                timeout,
            )
            .await
            .unwrap();
        client
            .execute_batch::<serde_json::Value>(None, &["UPDATE t SET a = 1".to_string()], None, timeout)
            .await
            .unwrap();
        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "batch-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-batch"}),
                timeout,
            )
            .await
            .unwrap();
        assert_eq!(runtime_counter(&runtime, "query_count").await, 9);

        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "transaction-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-transaction"}),
                timeout,
            )
            .await
            .unwrap();
        client
            .execute_transaction::<serde_json::Value>(None, &["UPDATE t SET a = 2".to_string()], None, None)
            .await
            .unwrap();
        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "transaction-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-transaction"}),
                timeout,
            )
            .await
            .unwrap();
        assert_eq!(runtime_counter(&runtime, "query_count").await, 11);

        client
            .execute_query_cached_with_timeout::<serde_json::Value>(
                "disconnect-invalidation".to_string(),
                cache_ttl,
                serde_json::json!({"sql": "cached-before-disconnect"}),
                timeout,
            )
            .await
            .unwrap();
        assert!(client.cached_query.is_some());
        client.disconnect().await.unwrap();
        assert!(client.cached_query.is_none());

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn execute_transaction_typed_applies_timeout_when_agent_stalls() {
        let (runtime, script_path) = spawn_stateful_test_runtime("transaction-timeout-test").await;
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "transaction-timeout-session".to_string());

        // A single slow statement with a short timeout must surface a typed timeout
        // error instead of waiting for the agent indefinitely.
        let error = client
            .execute_transaction_typed::<serde_json::Value>(
                None,
                &["slow".to_string()],
                None,
                Some(Duration::from_millis(75)),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            AgentCallError::Timeout {
                stage: AgentErrorStage::Execute,
                operation_outcome: AgentOperationOutcome::Unknown,
            }
        ));

        // A fast transaction with a comfortable timeout still succeeds and
        // invalidates the cached query, proving the timeout path did not break it.
        let result: serde_json::Value = client
            .execute_transaction_typed(None, &["UPDATE t SET a = 2".to_string()], None, Some(Duration::from_secs(2)))
            .await
            .unwrap();
        assert_eq!(result, serde_json::json!({"ok": true}));

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    async fn dedicated_transaction_cancel_probe(order: &str, enabled: bool, timeout: bool) {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("agent.py");
        let started = dir.path().join("started");
        let marker = dir.path().join("cancel");
        std::fs::write(&script, r#"import json, pathlib, sys
root = pathlib.Path(sys.argv[1]); order = sys.argv[2]
print(json.dumps({'ready': True}), flush=True)
pending = None
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if method == 'handshake':
        print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}),flush=True)
    elif method == 'execute_query':
        pending = req['id']; (root/'started').write_text('executing')
    elif method == 'cancel_session':
        assert req['params']['agentSessionId'] == '__legacy__'
        assert req['id'] != pending
        (root/'cancel').write_text('cancel_session:__legacy__')
        query = {'jsonrpc':'2.0','id':pending,'error':{'code':-1,'message':'Query was cancelled'}}
        ack = {'jsonrpc':'2.0','id':req['id'],'result':{'ok':True}}
        frames = [query,ack] if order == 'query_first' else [ack,query]
        if order == 'ack_only': frames = [ack]
        if order == 'duplicate_ack': frames = [ack,ack]
        if order == 'json_log': frames = [ack,{'id':pending,'message':'not a query response'}]
        for frame in frames: print(json.dumps(frame),flush=True)
"#).unwrap();
        let mut client = AgentDriverClient::spawn(AgentLaunchSpec::new(test_python()).with_args([
            script.to_string_lossy().to_string(),
            dir.path().to_string_lossy().to_string(),
            order.to_owned(),
        ]))
        .await
        .unwrap();
        client.try_optional_handshake("test").await.unwrap();
        if enabled {
            client.enable_dedicated_transaction_query_cancellation();
        }
        let token = CancellationToken::new();
        let cancel_task = if timeout {
            None
        } else {
            let cancellation = token.clone();
            Some(tokio::spawn(async move {
                tokio::time::timeout(Duration::from_secs(2), async {
                    while !started.exists() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .unwrap();
                cancellation.cancel();
            }))
        };
        let began = Instant::now();
        let error = client
            .call_typed_with_timeout_and_cancel::<serde_json::Value>(
                "execute_query",
                serde_json::json!({"sql":"WAITFOR"}),
                Some(if timeout { Duration::from_millis(100) } else { Duration::from_secs(3) }),
                if timeout { None } else { Some(token) },
            )
            .await
            .unwrap_err();
        if timeout {
            assert!(matches!(error, AgentCallError::Timeout { .. }));
            assert!(began.elapsed() >= Duration::from_secs(5), "cancel ACK alone incorrectly confirmed completion");
        } else {
            assert!(matches!(error, AgentCallError::Canceled { .. }));
        }
        assert!(began.elapsed() < Duration::from_secs(7), "cancel grace did not remain bounded");
        if enabled {
            assert_eq!(std::fs::read_to_string(&marker).unwrap(), "cancel_session:__legacy__");
        } else {
            assert!(!marker.exists(), "ordinary clients changed cancellation behavior");
        }
        assert!(
            client.call::<serde_json::Value>("execute_query", serde_json::json!({})).await.is_err(),
            "disposed transaction was reused"
        );
        if let Some(task) = cancel_task {
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_accepts_ack_before_query_response() {
        dedicated_transaction_cancel_probe("ack_first", true, false).await;
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_accepts_query_response_before_ack() {
        dedicated_transaction_cancel_probe("query_first", true, false).await;
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_timeout_does_not_treat_ack_as_completion() {
        dedicated_transaction_cancel_probe("ack_only", true, true).await;
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_timeout_ignores_duplicate_ack() {
        dedicated_transaction_cancel_probe("duplicate_ack", true, true).await;
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_timeout_ignores_json_logs() {
        dedicated_transaction_cancel_probe("json_log", true, true).await;
    }

    #[tokio::test]
    async fn abandoned_call_fails_the_process_before_serving_another_request() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("abandoned-call-agent.py");
        let started = dir.path().join("started");
        let served = dir.path().join("served");
        std::fs::write(
            &script,
            r#"import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    with (root/'served').open('a', newline='\n') as log: log.write(method + '\n')
    if method == 'slow':
        (root/'started').write_text('slow')
        continue
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':{'method': method}}),flush=True)
"#,
        )
        .unwrap();
        let mut client = AgentDriverClient::spawn(
            AgentLaunchSpec::new(test_python())
                .with_args([script.to_string_lossy().to_string(), dir.path().to_string_lossy().to_string()]),
        )
        .await
        .unwrap();

        // The caller drops a call (query cancellation) while the Agent still works on it.
        let mut slow = Box::pin(client.call_typed::<serde_json::Value>("slow", serde_json::json!({})));
        tokio::select! {
            _ = &mut slow => panic!("the slow call must stay pending"),
            received = tokio::time::timeout(Duration::from_secs(5), async {
                while !started.exists() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }) => received.expect("the Agent never received the slow request"),
        }
        drop(slow);

        let error = client.call_typed::<serde_json::Value>("ping", serde_json::json!({})).await.unwrap_err();

        assert!(matches!(error, AgentCallError::Transport { .. }), "{error:?}");
        assert!(client.stdin.is_none() && client.stdout.is_none(), "an abandoned Agent stayed reusable");
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(std::fs::read_to_string(&served).unwrap(), "slow\n", "a request reached an Agent nobody reads");
    }

    async fn dedicated_transaction_initial_write_probe(timeout: bool) {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("unresponsive-agent.py");
        std::fs::write(&script, r#"import json, sys, time
print(json.dumps({'ready':True}),flush=True)
req=json.loads(sys.stdin.readline())
assert req['method']=='handshake'
print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}),flush=True)
time.sleep(60)
"#).unwrap();
        let mut client = AgentDriverClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script.to_string_lossy().to_string()]),
        )
        .await
        .unwrap();
        client.try_optional_handshake("test").await.unwrap();
        client.enable_dedicated_transaction_query_cancellation();
        let token = CancellationToken::new();
        let cancel_task = if timeout {
            None
        } else {
            let cancellation = token.clone();
            Some(tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                cancellation.cancel();
            }))
        };
        let began = Instant::now();
        let error = client
            .call_typed_with_timeout_and_cancel::<serde_json::Value>(
                "execute_query",
                serde_json::json!({"sql":" ".repeat(2 * 1024 * 1024)}),
                Some(if timeout { Duration::from_millis(100) } else { Duration::from_secs(3) }),
                if timeout { None } else { Some(token) },
            )
            .await
            .unwrap_err();
        if timeout {
            assert!(matches!(error, AgentCallError::Timeout { operation_outcome: AgentOperationOutcome::Unknown, .. }));
        } else {
            assert!(matches!(
                error,
                AgentCallError::Canceled { operation_outcome: AgentOperationOutcome::Unknown, .. }
            ));
        }
        assert!(began.elapsed() < Duration::from_secs(2), "initial request write blocked cancellation/deadline");
        assert!(client.child.as_mut().unwrap().try_wait().unwrap().is_some());
        assert!(client.stdin.is_none());
        assert!(client.call::<serde_json::Value>("execute_query", serde_json::json!({})).await.is_err());
        if let Some(task) = cancel_task {
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_interrupts_blocked_initial_write() {
        dedicated_transaction_initial_write_probe(false).await;
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_timeout_interrupts_blocked_initial_write() {
        dedicated_transaction_initial_write_probe(true).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn dedicated_transaction_query_cancel_bounds_a_blocked_stdin_write() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("blocked-agent.py");
        std::fs::write(&script, r#"import json, sys, time
print(json.dumps({'ready':True}),flush=True)
req=json.loads(sys.stdin.readline())
assert req['method']=='handshake'
print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}),flush=True)
# Never consume the next request. Windows' default anonymous pipe holds 4096 bytes.
time.sleep(60)
"#).unwrap();
        let mut client = AgentDriverClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script.to_string_lossy().to_string()]),
        )
        .await
        .unwrap();
        client.try_optional_handshake("test").await.unwrap();
        client.enable_dedicated_transaction_query_cancellation();
        let empty_request = serde_json::json!({
            "jsonrpc":"2.0", "id":client.next_id + 1,
            "method":"execute_query", "params":{"sql":""},
        });
        let sql = " ".repeat(4096 - empty_request.to_string().len() - 1);
        let began = Instant::now();
        let error = client
            .call_typed_with_timeout_and_cancel::<serde_json::Value>(
                "execute_query",
                serde_json::json!({"sql":sql}),
                Some(Duration::from_millis(100)),
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(error, AgentCallError::Timeout { .. }));
        assert!(began.elapsed() >= Duration::from_secs(5));
        assert!(began.elapsed() < Duration::from_secs(7), "blocked cancel write prevented force kill");
        assert!(
            client.child.as_mut().unwrap().try_wait().unwrap().is_some(),
            "unresponsive dedicated Agent was retained"
        );
        assert!(client.stdin.is_none());
    }

    #[tokio::test]
    async fn dedicated_transaction_query_cancel_remains_opt_in() {
        dedicated_transaction_cancel_probe("ack_first", false, false).await;
    }

    #[tokio::test]
    async fn shared_runtime_tolerates_post_startup_driver_stdout_noise() {
        let script_path =
            std::env::temp_dir().join(format!("dbx-agent-runtime-stdout-noise-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
        response = {'jsonrpc': '2.0', 'id': req['id'], 'result': result}
    elif req['method'] == 'fail':
        print('Log4j class not found, fallback to sl4j', flush=True)
        response = {'jsonrpc': '2.0', 'id': req['id'], 'error': {'code': -42, 'message': 'synthetic agent error'}}
    else:
        print('Log4j class not found, fallback to sl4j', flush=True)
        response = {'jsonrpc': '2.0', 'id': req['id'], 'result': {'ok': True}}
    print(json.dumps(response), flush=True)
"#,
        )
        .unwrap();

        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();

        let result = runtime
            .call::<serde_json::Value>(
                AgentMethod::TestConnection.as_str(),
                serde_json::json!({}),
                Some(Duration::from_secs(2)),
                None,
            )
            .await
            .unwrap();
        assert_eq!(result, serde_json::json!({"ok": true}));

        let error = runtime
            .call_typed::<serde_json::Value>("fail", serde_json::json!({}), Some(Duration::from_secs(2)), None)
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            AgentCallError::Legacy { rpc_code: Some(-42), ref message, .. }
                if message == "synthetic agent error"
        ));
        assert!(!runtime.is_failed());

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn shared_runtime_fails_all_pending_requests_after_stdout_noise_limit() {
        let script_path =
            std::env::temp_dir().join(format!("dbx-agent-runtime-stdout-noise-limit-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            format!(
                r#"import json, sys
pending = []
print(json.dumps({{'ready': True}}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        result = {{'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}}
        print(json.dumps({{'jsonrpc': '2.0', 'id': req['id'], 'result': result}}), flush=True)
    else:
        pending.append(req)
        if len(pending) == 2:
            for index in range({}):
                print('driver-noise-' + str(index), flush=True)
"#,
                MAX_CONSECUTIVE_AGENT_STDOUT_NOISE_LINES + 1
            ),
        )
        .unwrap();

        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        let first =
            runtime.call::<serde_json::Value>("first", serde_json::json!({}), Some(Duration::from_secs(2)), None);
        let second =
            runtime.call::<serde_json::Value>("second", serde_json::json!({}), Some(Duration::from_secs(2)), None);

        let (first, second) = tokio::join!(first, second);

        for error in [first.unwrap_err(), second.unwrap_err()] {
            assert!(error.contains("exceeded maximum consecutive stdout noise lines (8)"));
            assert!(error.contains("driver-noise-0"));
        }
        assert!(runtime.is_failed());

        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn batch_and_transaction_send_statement_timeout_to_agent() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("echo.py");
        std::fs::write(
            &script,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': req['params']}), flush=True)
"#,
        )
        .unwrap();
        let mut client = AgentDriverClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script.to_string_lossy().to_string()]),
        )
        .await
        .unwrap();
        let statements = ["UPDATE t SET a = 1".to_string()];
        for timeout in [Some(Duration::from_secs(7)), None] {
            let expected = if timeout.is_some() { 7 } else { 0 };
            let results: [serde_json::Value; 4] = [
                client.execute_batch(Some("db"), &statements, Some("schema"), timeout).await.unwrap(),
                client.execute_batch_typed(Some("db"), &statements, Some("schema"), timeout).await.unwrap(),
                client.execute_transaction(Some("db"), &statements, Some("schema"), timeout).await.unwrap(),
                client.execute_transaction_typed(Some("db"), &statements, Some("schema"), timeout).await.unwrap(),
            ];
            for result in results {
                assert_eq!(result["timeoutSecs"], expected);
                assert_eq!(result["statements"], serde_json::json!(statements));
            }
        }
        client.kill();
    }

    #[tokio::test]
    async fn legacy_client_tolerates_post_startup_driver_stdout_noise() {
        let script_path =
            std::env::temp_dir().join(format!("dbx-agent-legacy-stdout-noise-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    print('', flush=True)
    print('Log4j class not found, fallback to sl4j', flush=True)
    if req['method'] == 'fail':
        response = {'jsonrpc': '2.0', 'id': req['id'], 'error': {'code': -42, 'message': 'synthetic agent error'}}
    else:
        response = {'jsonrpc': '2.0', 'id': req['id'], 'result': {'ok': True}}
    print(json.dumps(response), flush=True)
"#,
        )
        .unwrap();

        let mut client = AgentDriverClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
        )
        .await
        .unwrap();

        let result = client.call::<serde_json::Value>("echo", serde_json::json!({})).await.unwrap();
        assert_eq!(result, serde_json::json!({"ok": true}));

        let error = client.call::<serde_json::Value>("fail", serde_json::json!({})).await.unwrap_err();
        assert!(error.contains("Agent RPC error (-42): synthetic agent error"));

        client.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn multiplexed_runtime_correlates_out_of_order_responses() {
        let script_path = std::env::temp_dir().join(format!("dbx-agent-runtime-test-{}.py", uuid::Uuid::new_v4()));
        let mut script = std::fs::File::create(&script_path).unwrap();
        script
            .write_all(
                br#"import json, sys, threading, time
print(json.dumps({'ready': True}), flush=True)
def respond(req):
    if req['method'] == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    else:
        time.sleep(0.05 if req['params']['value'] == 1 else 0.0)
        result = req['params']['value']
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
for line in sys.stdin:
    threading.Thread(target=respond, args=(json.loads(line),), daemon=True).start()
"#,
            )
            .unwrap();
        drop(script);

        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        let first = runtime.call::<u64>("echo", serde_json::json!({"value": 1}), Some(Duration::from_secs(2)), None);
        let second = runtime.call::<u64>("echo", serde_json::json!({"value": 2}), Some(Duration::from_secs(2)), None);
        let (first, second) = tokio::join!(first, second);

        assert_eq!(first.unwrap(), 1);
        assert_eq!(second.unwrap(), 2);
        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn shared_runtime_routes_agents_without_handshake_to_legacy_fallback() {
        let script_path =
            std::env::temp_dir().join(format!("dbx-agent-runtime-no-handshake-test-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    print(json.dumps({
        'jsonrpc': '2.0',
        'id': req['id'],
        'error': {'code': -1, 'message': 'Unknown method: ' + req['method']}
    }), flush=True)
"#,
        )
        .unwrap();

        let error = match AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        {
            Ok(runtime) => {
                runtime.kill();
                panic!("agent without handshake unexpectedly started as a shared runtime");
            }
            Err(error) => error,
        };

        // A jar too old for the current protocol is the failure this diagnostic
        // exists for, so it names the command too.
        assert!(error.starts_with("Agent runtime does not support multi_session protocol v2"), "{error}");
        assert!(error.contains("launch command:"), "{error}");
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn disconnect_reports_runtime_replacement_without_owning_runtime_routing() {
        let script_path =
            std::env::temp_dir().join(format!("dbx-agent-runtime-cleanup-saturation-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        response = {
            'jsonrpc': '2.0',
            'id': req['id'],
            'result': {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
        }
    elif req['method'] == 'close_session':
        response = {
            'jsonrpc': '2.0',
            'id': req['id'],
            'error': {
                'code': -1,
                'message': 'Agent runtime resource limit reached',
                'data': {
                    'category': 'resource',
                    'retryable': False,
                    'sessionDisposition': 'replace_runtime',
                    'stage': 'close'
                }
            }
        }
    else:
        response = {'jsonrpc': '2.0', 'id': req['id'], 'result': {}}
    print(json.dumps(response), flush=True)
"#,
        )
        .unwrap();

        let python = if cfg!(windows) { "python" } else { "python3" };
        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(python).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        runtime.increment_session_count();
        let mut client = AgentDriverClient::shared_session(runtime.clone(), "session-1".to_string());

        let error = client.disconnect().await.unwrap_err();

        assert_eq!(
            agent_error_from_legacy(&error, None).session_disposition(),
            Some(AgentSessionDisposition::ReplaceRuntime)
        );
        assert!(!runtime.is_failed());
        runtime.kill();
        drop(client);
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn canceling_one_runtime_request_keeps_other_requests_alive() {
        let script_path = std::env::temp_dir().join(format!("dbx-agent-cancel-test-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys, threading, time
print(json.dumps({'ready': True}), flush=True)
def respond(req):
    if req['method'] == 'handshake':
        result = {'protocolVersion': 2, 'agentProtocolVersion': 2, 'capabilities': ['multi_session']}
    else:
        time.sleep(req['params'].get('delay', 0))
        result = req['params'].get('value')
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
for line in sys.stdin:
    threading.Thread(target=respond, args=(json.loads(line),), daemon=True).start()
"#,
        )
        .unwrap();
        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();
        let token = CancellationToken::new();
        let canceled = runtime.call::<u64>(
            "echo",
            serde_json::json!({"value": 1, "delay": 0.2}),
            Some(Duration::from_secs(2)),
            Some(token.clone()),
        );
        let healthy = runtime.call::<u64>(
            "echo",
            serde_json::json!({"value": 2, "delay": 0}),
            Some(Duration::from_secs(2)),
            None,
        );
        token.cancel();
        let (canceled, healthy) = tokio::join!(canceled, healthy);
        assert_eq!(canceled.unwrap_err(), "Query canceled");
        assert_eq!(healthy.unwrap(), 2);
        assert_eq!(
            runtime
                .call::<u64>("echo", serde_json::json!({"value": 3}), Some(Duration::from_secs(2)), None)
                .await
                .unwrap(),
            3
        );
        runtime.kill();
        let _ = std::fs::remove_file(script_path);
    }

    #[tokio::test]
    async fn runtime_eof_fails_pending_requests_and_marks_runtime_failed() {
        let script_path = std::env::temp_dir().join(format!("dbx-agent-eof-test-{}.py", uuid::Uuid::new_v4()));
        std::fs::write(
            &script_path,
            r#"import json, sys
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req['method'] == 'handshake':
        print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':{'protocolVersion':2,'agentProtocolVersion':2,'capabilities':['multi_session']}}), flush=True)
    else:
        sys.exit(0)
"#,
        )
        .unwrap();
        let runtime = AgentRuntimeClient::spawn(
            AgentLaunchSpec::new(test_python()).with_args([script_path.to_string_lossy().to_string()]),
            "test",
        )
        .await
        .unwrap();

        let error = runtime
            .call::<serde_json::Value>("crash", serde_json::json!({}), Some(Duration::from_secs(2)), None)
            .await
            .unwrap_err();
        assert!(error.contains("end of stream") || error.contains("response channel closed"));
        assert!(runtime.is_failed());
        wait_for_runtime_reap(&runtime).await;
        let _ = std::fs::remove_file(script_path);
    }

    #[test]
    fn stderr_tail_keeps_recent_lines_only() {
        let mut stderr_tail = StderrTail::with_capacity(3);
        stderr_tail.push_line("line 1".to_string());
        stderr_tail.push_line("line 2".to_string());
        stderr_tail.push_line("line 3".to_string());
        stderr_tail.push_line("line 4".to_string());

        assert_eq!(stderr_tail.snapshot(), "line 2\nline 3\nline 4");
    }

    #[test]
    fn serializes_agent_request_with_bound_parameters() {
        let params = serde_json::json!({
            "agentSessionId": "session",
            "boundStatements": [{"parameters": ["中文\n\"'", null, true, 1234]}],
        });
        let line = super::serialize_agent_request(42, "execute_batch", &params).unwrap();
        assert!(!line.contains('\n'));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&line).unwrap(),
            serde_json::json!({"jsonrpc":"2.0", "id":42, "method":"execute_batch", "params":params})
        );
    }

    #[test]
    fn builds_agent_handshake_request_params() {
        let params = agent_handshake_params("0.5.13");

        assert_eq!(params["appVersion"], "0.5.13");
        assert_eq!(params["supportedProtocolVersions"], serde_json::json!([AGENT_PROTOCOL_VERSION]));
    }

    #[test]
    fn decodes_agent_handshake_response() {
        let handshake: AgentHandshake = serde_json::from_value(serde_json::json!({
            "protocolVersion": 1,
            "agentProtocolVersion": 1,
            "capabilities": ["connect", "query", "metadata"]
        }))
        .unwrap();

        assert_eq!(handshake.protocol_version, 1);
        assert_eq!(handshake.agent_protocol_version, 1);
        assert_eq!(handshake.capabilities, vec!["connect", "query", "metadata"]);
        assert!(handshake.pl_debug.is_none());
    }

    #[test]
    fn native_debug_handshake_rejects_incomplete_or_mistyped_contracts() {
        for contract in [
            serde_json::json!({"contractVersion": 1}),
            serde_json::json!({"helperObjects": false}),
            serde_json::json!({"contractVersion": "1", "helperObjects": false}),
            serde_json::json!({"contractVersion": 1, "helperObjects": "false"}),
        ] {
            assert!(serde_json::from_value::<AgentHandshake>(serde_json::json!({
                "protocolVersion": 2, "agentProtocolVersion": 2,
                "capabilities": ["multi_session"], "plDebug": contract,
            }))
            .is_err());
        }
    }

    #[tokio::test]
    async fn bound_blob_execution_rejects_unsupported_agents_and_edited_previews_before_rpc() {
        let mut client = AgentDriverClient::test_stub();
        let previews = vec!["reviewed BLOB save".to_string()];
        let bound = vec![dbx_types::types::BlobBoundStatement {
            preview_sql: previews[0].clone(),
            sql: "UPDATE t SET b=?".into(),
            parameters: Vec::new(),
            blob_parameters: vec!["00ff80".into()],
        }];
        let error = client
            .execute_blob_bound_typed::<serde_json::Value>(None, &previews, &bound, None, false, None)
            .await
            .unwrap_err();
        assert!(error.into_legacy_string().contains("does not support bound BLOB"));
        assert_eq!(client.next_id, 0);
        client.handshake = Some(AgentHandshake {
            protocol_version: AGENT_PROTOCOL_VERSION,
            agent_protocol_version: AGENT_PROTOCOL_VERSION,
            capabilities: vec!["blob_bind_statements_v1".into()],
            pl_debug: None,
        });
        let error = client
            .execute_blob_bound_typed::<serde_json::Value>(None, &["edited SQL".into()], &bound, None, true, None)
            .await
            .unwrap_err();
        assert!(error.into_legacy_string().contains("changed"));
        assert_eq!(client.next_id, 0);
    }

    #[test]
    fn defines_agent_protocol_capabilities() {
        assert!(!agent_supports_capability(None, AgentCapability::BlobBindStatementsV1));
        assert!(!agent_supports_capability(
            Some(&AgentHandshake {
                protocol_version: AGENT_PROTOCOL_VERSION,
                agent_protocol_version: AGENT_PROTOCOL_VERSION,
                capabilities: vec!["query".into()],
                pl_debug: None,
            }),
            AgentCapability::BlobBindStatementsV1
        ));
        assert!(agent_supports_capability(
            Some(&AgentHandshake {
                protocol_version: AGENT_PROTOCOL_VERSION,
                agent_protocol_version: AGENT_PROTOCOL_VERSION,
                capabilities: vec!["blob_bind_statements_v1".into()],
                pl_debug: None,
            }),
            AgentCapability::BlobBindStatementsV1
        ));
        assert_eq!(AgentCapability::Connect.as_str(), "connect");
        assert_eq!(AgentCapability::TestConnection.as_str(), "test_connection");
        assert_eq!(AgentCapability::Metadata.as_str(), "metadata");
        assert_eq!(AgentCapability::Query.as_str(), "query");
        assert_eq!(AgentCapability::PagedQuery.as_str(), "paged_query");
        assert_eq!(AgentCapability::Transaction.as_str(), "transaction");
        assert_eq!(AgentCapability::Ddl.as_str(), "ddl");
        assert_eq!(AgentCapability::Kv.as_str(), "kv");
        assert_eq!(AgentCapability::KvTtl.as_str(), "kv_ttl");
        assert_eq!(AgentCapability::KvCas.as_str(), "kv_cas");
        assert_eq!(AgentCapability::KvListValues.as_str(), "kv_list_values");
        assert_eq!(AgentCapability::KvStatus.as_str(), "kv_status");
        assert_eq!(AgentCapability::KvHistory.as_str(), "kv_history");
        assert_eq!(AgentCapability::EtcdCompaction.as_str(), "etcd_compaction");
        assert_eq!(AgentCapability::EtcdDefrag.as_str(), "etcd_defrag");
        assert_eq!(AgentCapability::EtcdWatch.as_str(), "etcd_watch");
        assert_eq!(AgentCapability::EtcdLease.as_str(), "etcd_lease");
        assert_eq!(AgentCapability::EtcdAuth.as_str(), "etcd_auth");
        assert_eq!(AgentCapability::MongoDropDatabase.as_str(), "mongo_drop_database");
        assert_eq!(AgentCapability::MongoCloneCollection.as_str(), "mongo_clone_collection");
        assert_eq!(AgentCapability::MongoRunCommand.as_str(), "mongo_run_command");
        assert_eq!(AgentCapability::MongoInsertDocuments.as_str(), "mongo_insert_documents");
        assert_eq!(AgentCapability::MongoReplaceDocument.as_str(), "mongo_replace_document");
        assert_eq!(AgentCapability::MongoBulkWrite.as_str(), "mongo_bulk_write");
        assert_eq!(AgentCapability::MongoRenameCollection.as_str(), "mongo_rename_collection");
        assert_eq!(AgentCapability::MongoFindCursor.as_str(), "mongo_find_cursor");
        assert_eq!(AgentCapability::MultiSession.as_str(), "multi_session");
        assert_eq!(AgentCapability::StructuredErrorV1.as_str(), "structured_error_v1");
        assert_eq!(AgentCapability::BlobBindStatementsV1.as_str(), "blob_bind_statements_v1");
        assert_eq!(AgentCapability::NativeJobLegacyV1.as_str(), "native_job_legacy_v1");
        assert_eq!(AgentCapability::NativeJobSessionV1.as_str(), "native_job_session_v1");
        assert_eq!(AgentCapability::NativeJobLegacyObV1.as_str(), "native_job_legacy_ob_v1");
        assert_eq!(AgentCapability::ExactMetadataIdentityV1.as_str(), "exact_metadata_identity_v1");
        assert_eq!(AgentCapability::DatapumpV1.as_str(), "datapump_v1");
        assert_eq!(AgentCapability::QueryPageBytesV1.as_str(), "query_page_bytes_v1");
        assert_eq!(AgentCapability::PlRoutineInspectV1.as_str(), "pl_routine_inspect_v1");
        assert_eq!(AgentCapability::PlRoutineExecuteV2.as_str(), "pl_routine_execute_v2");
        assert_eq!(AgentCapability::ALL.len(), 38);
    }

    #[test]
    fn defines_agent_protocol_methods() {
        assert_eq!(AgentMethod::Handshake.as_str(), "handshake");
        assert_eq!(AgentMethod::Connect.as_str(), "connect");
        assert_eq!(AgentMethod::TestConnection.as_str(), "test_connection");
        assert_eq!(AgentMethod::ValidateConnection.as_str(), "validate_connection");
        assert_eq!(AgentMethod::ListDatabases.as_str(), "list_databases");
        assert_eq!(AgentMethod::ListSchemas.as_str(), "list_schemas");
        assert_eq!(AgentMethod::ListTables.as_str(), "list_tables");
        assert_eq!(AgentMethod::ListObjects.as_str(), "list_objects");
        assert_eq!(AgentMethod::ListDataTypes.as_str(), "list_data_types");
        assert_eq!(AgentMethod::ListXuguTablespaces.as_str(), "list_xugu_tablespaces");
        assert_eq!(AgentMethod::CompletionAssistantSearchV1.as_str(), "completion_assistant_search_v1");
        assert_eq!(AgentMethod::GetObjectSource.as_str(), "get_object_source");
        assert_eq!(AgentMethod::GetColumns.as_str(), "get_columns");
        assert_eq!(AgentMethod::ListIndexes.as_str(), "list_indexes");
        assert_eq!(AgentMethod::ListForeignKeys.as_str(), "list_foreign_keys");
        assert_eq!(AgentMethod::ListTriggers.as_str(), "list_triggers");
        assert_eq!(AgentMethod::ListConstraints.as_str(), "list_constraints");
        assert_eq!(AgentMethod::ListPartitions.as_str(), "list_partitions");
        assert_eq!(AgentMethod::ListSubpartitions.as_str(), "list_subpartitions");
        assert_eq!(AgentMethod::GetTablePartitionStatus.as_str(), "get_table_partition_status");
        assert_eq!(AgentMethod::GetTablePartitioning.as_str(), "get_table_partitioning");
        assert_eq!(AgentMethod::GetTableDdl.as_str(), "get_table_ddl");
        assert_eq!(AgentMethod::ExecuteQuery.as_str(), "execute_query");
        assert_eq!(AgentMethod::ExecuteQueryPage.as_str(), "execute_query_page");
        assert_eq!(AgentMethod::FetchQueryPage.as_str(), "fetch_query_page");
        assert_eq!(AgentMethod::CloseQuerySession.as_str(), "close_query_session");
        assert_eq!(AgentMethod::StartTableRead.as_str(), "start_table_read");
        assert_eq!(AgentMethod::FetchTableReadPage.as_str(), "fetch_table_read_page");
        assert_eq!(AgentMethod::CloseTableReadSession.as_str(), "close_table_read_session");
        assert_eq!(AgentMethod::ExecuteBatch.as_str(), "execute_batch");
        assert_eq!(AgentMethod::ExecuteTransaction.as_str(), "execute_transaction");
        assert_eq!(AgentMethod::BeginManualTransaction.as_str(), "begin_manual_transaction");
        assert_eq!(AgentMethod::CommitManualTransaction.as_str(), "commit_manual_transaction");
        assert_eq!(AgentMethod::RollbackManualTransaction.as_str(), "rollback_manual_transaction");
        assert_eq!(AgentMethod::Disconnect.as_str(), "disconnect");
        assert_eq!(AgentMethod::Shutdown.as_str(), "shutdown");
    }

    #[test]
    fn defines_mongo_agent_protocol_methods() {
        assert_eq!(MongoAgentMethod::ListDatabases.as_str(), "list_databases");
        assert_eq!(MongoAgentMethod::ListCollections.as_str(), "list_collections");
        assert_eq!(MongoAgentMethod::FindDocuments.as_str(), "find_documents");
        assert_eq!(MongoAgentMethod::FindOne.as_str(), "find_one");
        assert_eq!(MongoAgentMethod::ExplainFind.as_str(), "explain_find");
        assert_eq!(MongoAgentMethod::AggregateDocuments.as_str(), "aggregate_documents");
        assert_eq!(MongoAgentMethod::FindDocumentsExtendedJson.as_str(), "find_documents_extended_json");
        assert_eq!(MongoAgentMethod::CountDocuments.as_str(), "count_documents");
        assert_eq!(MongoAgentMethod::ServerVersion.as_str(), "server_version");
        assert_eq!(MongoAgentMethod::CreateIndex.as_str(), "create_index");
        assert_eq!(MongoAgentMethod::CreateUser.as_str(), "create_user");
        assert_eq!(MongoAgentMethod::DropIndexes.as_str(), "drop_indexes");
        assert_eq!(MongoAgentMethod::DropCollection.as_str(), "drop_collection");
        assert_eq!(MongoAgentMethod::CloneCollection.as_str(), "clone_collection");
        assert_eq!(MongoAgentMethod::DropDatabase.as_str(), "drop_database");
        assert_eq!(MongoAgentMethod::InsertDocument.as_str(), "insert_document");
        assert_eq!(MongoAgentMethod::InsertDocuments.as_str(), "insert_documents");
        assert_eq!(MongoAgentMethod::UpdateDocument.as_str(), "update_document");
        assert_eq!(MongoAgentMethod::UpdateDocuments.as_str(), "update_documents");
        assert_eq!(MongoAgentMethod::ReplaceDocument.as_str(), "replace_document");
        assert_eq!(MongoAgentMethod::BulkWrite.as_str(), "bulk_write");
        assert_eq!(MongoAgentMethod::RenameCollection.as_str(), "rename_collection");
        assert_eq!(MongoAgentMethod::DeleteDocument.as_str(), "delete_document");
        assert_eq!(MongoAgentMethod::DeleteDocuments.as_str(), "delete_documents");
        assert_eq!(MongoAgentMethod::StartFindCursor.as_str(), "start_find_cursor");
        assert_eq!(MongoAgentMethod::FetchFindCursor.as_str(), "fetch_find_cursor");
        assert_eq!(MongoAgentMethod::CloseFindCursor.as_str(), "close_find_cursor");
    }

    #[test]
    fn defines_kv_agent_protocol_methods() {
        assert_eq!(AgentKvMethod::ListPrefix.as_str(), "kv_list_prefix");
        assert_eq!(AgentKvMethod::Get.as_str(), "kv_get");
        assert_eq!(AgentKvMethod::Put.as_str(), "kv_put");
        assert_eq!(AgentKvMethod::Delete.as_str(), "kv_delete");
        assert_eq!(AgentKvMethod::Rename.as_str(), "kv_rename");
        assert_eq!(AgentKvMethod::History.as_str(), "kv_history");
        assert_eq!(AgentKvMethod::Status.as_str(), "kv_status");
        assert_eq!(AgentKvMethod::Compact.as_str(), "etcd_compact");
        assert_eq!(AgentKvMethod::Defrag.as_str(), "etcd_defrag");
        assert_eq!(AgentKvMethod::WatchStart.as_str(), "etcd_watch_start");
        assert_eq!(AgentKvMethod::WatchPoll.as_str(), "etcd_watch_poll");
        assert_eq!(AgentKvMethod::WatchStop.as_str(), "etcd_watch_stop");
        assert_eq!(AgentKvMethod::LeaseList.as_str(), "etcd_lease_list");
        assert_eq!(AgentKvMethod::LeaseGet.as_str(), "etcd_lease_get");
        assert_eq!(AgentKvMethod::LeaseGrant.as_str(), "etcd_lease_grant");
        assert_eq!(AgentKvMethod::LeaseKeepalive.as_str(), "etcd_lease_keepalive_once");
        assert_eq!(AgentKvMethod::LeaseRevoke.as_str(), "etcd_lease_revoke");
        assert_eq!(AgentKvMethod::AuthUserList.as_str(), "etcd_auth_user_list");
        assert_eq!(AgentKvMethod::AuthRoleGrantPermission.as_str(), "etcd_auth_role_grant_permission");
        assert_eq!(AgentKvMethod::ALL.len(), 30);
    }

    #[test]
    fn exposes_schema_and_query_protocol_wrappers() {
        let _list_databases = AgentDriverClient::list_databases::<serde_json::Value>;
        let _list_schemas = AgentDriverClient::list_schemas::<serde_json::Value>;
        let _list_tables = AgentDriverClient::list_tables::<serde_json::Value>;
        let _list_objects = AgentDriverClient::list_objects::<serde_json::Value>;
        let _get_object_source = AgentDriverClient::get_object_source::<serde_json::Value, serde_json::Value>;
        let _get_columns = AgentDriverClient::get_columns::<serde_json::Value>;
        let _list_indexes = AgentDriverClient::list_indexes::<serde_json::Value>;
        let _list_foreign_keys = AgentDriverClient::list_foreign_keys::<serde_json::Value>;
        let _list_triggers = AgentDriverClient::list_triggers::<serde_json::Value>;
        let _list_constraints = AgentDriverClient::list_constraints::<serde_json::Value>;
        let _list_partitions = AgentDriverClient::list_partitions::<serde_json::Value>;
        let _list_subpartitions = AgentDriverClient::list_subpartitions::<serde_json::Value>;
        let _get_table_ddl = AgentDriverClient::get_table_ddl::<serde_json::Value>;
        let _execute_query = AgentDriverClient::execute_query::<serde_json::Value>;
        let _execute_query_page = AgentDriverClient::execute_query_page::<serde_json::Value>;
        let _fetch_query_page = AgentDriverClient::fetch_query_page::<serde_json::Value>;
        let _close_query_session = AgentDriverClient::close_query_session::<serde_json::Value>;
        let _execute_batch = AgentDriverClient::execute_batch::<serde_json::Value>;
        let _execute_transaction = AgentDriverClient::execute_transaction::<serde_json::Value>;
    }

    #[test]
    fn exposes_mongo_protocol_wrappers() {
        let _mongo_list_databases = AgentDriverClient::mongo_list_databases::<serde_json::Value>;
        let _mongo_list_collections = AgentDriverClient::mongo_list_collections::<serde_json::Value>;
        let _mongo_list_collection_specs = AgentDriverClient::mongo_list_collection_specs::<serde_json::Value>;
        let _mongo_find_documents = AgentDriverClient::mongo_find_documents::<serde_json::Value>;
        let _mongo_find_one = AgentDriverClient::mongo_find_one::<serde_json::Value>;
        let _mongo_find_documents_extended_json =
            AgentDriverClient::mongo_find_documents_extended_json::<serde_json::Value>;
        let _mongo_server_version = AgentDriverClient::mongo_server_version::<serde_json::Value>;
        let _mongo_create_index = AgentDriverClient::mongo_create_index::<serde_json::Value>;
        let _mongo_drop_indexes = AgentDriverClient::mongo_drop_indexes::<serde_json::Value>;
        let _mongo_drop_collection = AgentDriverClient::mongo_drop_collection::<serde_json::Value>;
        let _mongo_clone_collection = AgentDriverClient::mongo_clone_collection::<serde_json::Value>;
        let _mongo_drop_database = AgentDriverClient::mongo_drop_database::<serde_json::Value>;
        let _mongo_insert_document = AgentDriverClient::mongo_insert_document::<serde_json::Value>;
        let _mongo_start_find_cursor = AgentDriverClient::mongo_start_find_cursor::<serde_json::Value>;
        let _mongo_fetch_find_cursor = AgentDriverClient::mongo_fetch_find_cursor::<serde_json::Value>;
        let _mongo_close_find_cursor = AgentDriverClient::mongo_close_find_cursor::<serde_json::Value>;
        let _mongo_update_document = AgentDriverClient::mongo_update_document::<serde_json::Value>;
        let _mongo_update_documents = AgentDriverClient::mongo_update_documents::<serde_json::Value>;
        let _mongo_delete_document = AgentDriverClient::mongo_delete_document::<serde_json::Value>;
        let _mongo_delete_documents = AgentDriverClient::mongo_delete_documents::<serde_json::Value>;
    }

    #[test]
    fn exposes_kv_protocol_wrapper() {
        let _call_kv_method = AgentDriverClient::call_kv_method::<serde_json::Value>;
    }

    #[test]
    fn exposes_table_read_protocol_wrappers() {
        let _start_table_read = AgentDriverClient::start_table_read::<serde_json::Value>;
        let _start_table_read_with_timeout_and_cancel =
            AgentDriverClient::start_table_read_with_timeout_and_cancel::<serde_json::Value>;
        let _fetch_table_read_page = AgentDriverClient::fetch_table_read_page::<serde_json::Value>;
        let _fetch_table_read_page_with_timeout_and_cancel =
            AgentDriverClient::fetch_table_read_page_with_timeout_and_cancel::<serde_json::Value>;
        let _close_table_read_session = AgentDriverClient::close_table_read_session::<serde_json::Value>;
    }

    #[test]
    fn serializes_table_read_params_with_agent_field_names() {
        let start = serde_json::to_value(AgentTableReadStartParams {
            sql: "SELECT * FROM users".to_string(),
            database: Some("ORCL".to_string()),
            schema: Some("APP".to_string()),
            page_size: 500,
            max_rows: 1000,
            fetch_size: Some(500),
            timeout_secs: None,
        })
        .unwrap();
        assert_eq!(
            start,
            serde_json::json!({
                "sql": "SELECT * FROM users",
                "database": "ORCL",
                "schema": "APP",
                "pageSize": 500,
                "maxRows": 1000,
                "fetchSize": 500,
            })
        );

        let page = serde_json::to_value(AgentTableReadPageParams { session_id: "table-1".to_string(), page_size: 250 })
            .unwrap();
        assert_eq!(page, serde_json::json!({ "sessionId": "table-1", "pageSize": 250 }));

        let close = serde_json::to_value(AgentTableReadCloseParams { session_id: "table-1".to_string() }).unwrap();
        assert_eq!(close, serde_json::json!({ "sessionId": "table-1" }));
    }

    #[test]
    fn serializes_table_read_timeout_secs() {
        let with_timeout = serde_json::to_value(AgentTableReadStartParams {
            sql: "SELECT 1".to_string(),
            database: None,
            schema: None,
            page_size: 100,
            max_rows: 1000,
            fetch_size: None,
            timeout_secs: Some(30),
        })
        .unwrap();
        assert_eq!(
            with_timeout,
            serde_json::json!({
                "sql": "SELECT 1",
                "pageSize": 100,
                "maxRows": 1000,
                "timeoutSecs": 30,
            })
        );

        let without_timeout = serde_json::to_value(AgentTableReadStartParams {
            sql: "SELECT 1".to_string(),
            database: None,
            schema: None,
            page_size: 100,
            max_rows: 1000,
            fetch_size: None,
            timeout_secs: None,
        })
        .unwrap();
        assert!(
            !without_timeout.as_object().unwrap().contains_key("timeoutSecs"),
            "timeoutSecs key should be absent when None"
        );
    }

    #[test]
    fn agent_query_result_default_column_types_is_empty_vec() {
        // Old agent JARs predate the column_types field. Rust tolerates the
        // missing field via #[serde(default)] on db::QueryResult.column_types
        // and consumers must see an empty vector rather than an error.
        let json = serde_json::json!({
            "columns": ["id", "name"],
            "rows": [[1, "Ada"]],
            "affected_rows": 0,
            "execution_time_ms": 1
        });
        let result: crate::types::QueryResult = serde_json::from_value(json).expect("deserialize legacy agent result");
        assert_eq!(result.columns, vec!["id".to_string(), "name".to_string()]);
        assert!(result.column_types.is_empty(), "missing column_types must default to empty");
        assert_eq!(result.rows.len(), 1);
    }

    #[test]
    fn agent_query_result_passes_through_column_types_when_present() {
        // New PostgresLike agents (HighGo / KingBase / Vastbase / openGauss /
        // GaussDB) include column_types alongside columns so the desktop UI
        // can detect geometry/geography columns and offer the map preview.
        let json = serde_json::json!({
            "columns": ["id", "geom"],
            "column_types": ["int4", "geometry"],
            "rows": [[1, "POINT(116.397 39.908)"]],
            "affected_rows": 0,
            "execution_time_ms": 5
        });
        let result: crate::types::QueryResult = serde_json::from_value(json).expect("deserialize agent result");
        assert_eq!(result.column_types, vec!["int4".to_string(), "geometry".to_string()]);
        assert_eq!(result.rows[0][1], serde_json::json!("POINT(116.397 39.908)"));
    }

    #[test]
    fn agent_query_result_passes_through_spatial_metadata() {
        // YashanDB reports the vendor type name but decodes ST_GEOMETRY cells
        // to WKT in the agent; the desktop needs the spatial metadata intact
        // to detect the map preview and per-cell SRIDs.
        let json = serde_json::json!({
            "columns": ["id", "geom"],
            "column_types": ["INTEGER", "MDSYS.ST_GEOMETRY"],
            "spatial_columns": [{"column_index": 1, "srid": 4326}],
            "spatial_values": [[null, 4326]],
            "rows": [[1, "POINT(116.397 39.908)"]],
            "affected_rows": 0,
            "execution_time_ms": 5
        });
        let result: crate::types::QueryResult = serde_json::from_value(json).expect("deserialize agent result");
        assert_eq!(result.column_types, vec!["INTEGER".to_string(), "MDSYS.ST_GEOMETRY".to_string()]);
        assert_eq!(result.spatial_columns, vec![crate::types::SpatialColumn { column_index: 1, srid: Some(4326) }]);
        assert_eq!(result.spatial_values, vec![vec![None, Some(4326)]]);
        assert_eq!(result.rows[0][1], serde_json::json!("POINT(116.397 39.908)"));
    }

    #[test]
    fn builds_mongo_agent_request_params() {
        assert_eq!(mongo_database_params("app"), serde_json::json!({ "database": "app" }));
        assert_eq!(
            mongo_collection_params("app", "orders"),
            serde_json::json!({ "database": "app", "collection": "orders" })
        );
        assert_eq!(
            mongo_document_id_params("app", "orders", "abc"),
            serde_json::json!({ "database": "app", "collection": "orders", "id": "abc" })
        );
    }

    #[test]
    fn builds_schema_table_and_transaction_params() {
        assert_eq!(
            agent_schema_params("sales", "public"),
            serde_json::json!({ "database": "sales", "schema": "public" })
        );
        assert_eq!(
            agent_schema_table_params("sales", "public", "orders"),
            serde_json::json!({ "database": "sales", "schema": "public", "table": "orders" })
        );
        assert_eq!(
            agent_object_source_params("sales", "public", "active_users", &"VIEW"),
            serde_json::json!({
                "database": "sales",
                "schema": "public",
                "name": "active_users",
                "object_type": "VIEW",
            })
        );
        assert_eq!(
            agent_object_source_params_with_relation("sales", "public", "audit_before", &"TRIGGER", Some("orders")),
            serde_json::json!({
                "database": "sales",
                "schema": "public",
                "name": "audit_before",
                "object_type": "TRIGGER",
                "relation_name": "orders",
            })
        );
        assert_eq!(agent_close_query_session_params("session-1"), serde_json::json!({ "sessionId": "session-1" }));
        assert_eq!(
            agent_transaction_params(Some("sales"), &["BEGIN".to_string(), "COMMIT".to_string()], Some("public")),
            serde_json::json!({ "database": "sales", "statements": ["BEGIN", "COMMIT"], "schema": "public" })
        );
    }

    #[test]
    fn object_source_params_preserve_overload_identity() {
        for signature in ["", "v integer", "v INOUT integer"] {
            assert_eq!(
                agent_object_source_params_with_identity("onepass", "app", "run", &"PROCEDURE", Some(signature), None),
                serde_json::json!({
                    "database": "onepass", "schema": "app", "name": "run",
                    "object_type": "PROCEDURE", "signature": signature,
                })
            );
        }
        let params = agent_object_source_params_with_identity("onepass", "app", "run", &"PROCEDURE", None, None);
        assert!(params.get("signature").is_none());
        let params =
            agent_object_source_params_with_identity("onepass", "app", "audit", &"TRIGGER", None, Some("orders"));
        assert_eq!(params["relation_name"], "orders");
        assert!(params.get("signature").is_none());
    }

    #[test]
    fn agent_protocol_matches_contract_file() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../assets/agent-protocol-v2.json")).unwrap();

        assert_eq!(contract["protocolVersion"], AGENT_PROTOCOL_VERSION);
        assert_eq!(contract["handshakeMethod"], AgentMethod::Handshake.as_str());
        assert_eq!(
            string_array(&contract["handshakeResponseFields"]),
            vec!["protocolVersion", "agentProtocolVersion", "capabilities"]
        );
        assert_eq!(
            string_array(&contract["allCapabilities"]),
            AgentCapability::ALL.iter().map(|method| method.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(string_array(&contract["capabilities"]), multi_session_capabilities());
        assert_eq!(string_array(&contract["defaultSqlCapabilities"]), default_sql_capabilities());
        assert_eq!(
            string_array(&contract["commonMethods"]),
            AgentMethod::ALL.iter().map(|method| method.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(
            string_array(&contract["mongoLegacyMethods"]),
            MongoAgentMethod::ALL.iter().map(|method| method.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(
            string_array(&contract["kvMethods"]),
            AgentKvMethod::ALL.iter().map(|method| method.as_str()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn checks_handshake_capability_support() {
        let handshake = AgentHandshake {
            protocol_version: AGENT_PROTOCOL_VERSION,
            agent_protocol_version: AGENT_PROTOCOL_VERSION,
            capabilities: vec!["connect".to_string(), "metadata".to_string()],
            pl_debug: None,
        };

        assert!(handshake.supports(AgentCapability::Connect));
        assert!(handshake.supports(AgentCapability::Metadata));
        assert!(!handshake.supports(AgentCapability::Query));
        assert!(!handshake.supports(AgentCapability::Kv));
    }

    #[test]
    fn ordinary_routine_inspection_requires_explicit_support() {
        let capability = AgentCapability::PlRoutineInspectV1;
        let mut handshake = AgentHandshake {
            protocol_version: 2,
            agent_protocol_version: 2,
            capabilities: vec!["metadata".into()],
            pl_debug: None,
        };
        assert!(!agent_supports_capability(None, capability));
        assert!(!agent_supports_capability(Some(&handshake), capability));
        handshake.capabilities.push("pl_routine_inspect_v1".into());
        assert!(agent_supports_capability(Some(&handshake), capability));
    }

    #[test]
    fn exact_metadata_identity_requires_explicit_process_support() {
        assert!(!agent_supports_capability(None, AgentCapability::ExactMetadataIdentityV1));
        let mut handshake = AgentHandshake {
            protocol_version: AGENT_PROTOCOL_VERSION,
            agent_protocol_version: AGENT_PROTOCOL_VERSION,
            capabilities: vec!["metadata".into()],
            pl_debug: None,
        };
        assert!(agent_supports_capability(Some(&handshake), AgentCapability::Metadata));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::ExactMetadataIdentityV1));
        handshake.capabilities.push("exact_metadata_identity_v1".into());
        assert!(agent_supports_capability(Some(&handshake), AgentCapability::ExactMetadataIdentityV1));
    }

    #[test]
    fn treats_missing_handshake_as_legacy_capability_support() {
        let handshake = AgentHandshake {
            protocol_version: AGENT_PROTOCOL_VERSION,
            agent_protocol_version: AGENT_PROTOCOL_VERSION,
            capabilities: vec!["connect".to_string()],
            pl_debug: None,
        };

        assert!(agent_supports_capability(None, AgentCapability::Query));
        assert!(agent_supports_capability(Some(&handshake), AgentCapability::Connect));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::Query));
        assert!(!agent_supports_capability(None, AgentCapability::Kv));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::Kv));
        assert!(!agent_supports_capability(None, AgentCapability::KvTtl));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::KvTtl));
        assert!(!agent_supports_capability(None, AgentCapability::KvCas));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::KvCas));
        assert!(!agent_supports_capability(None, AgentCapability::KvListValues));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::KvListValues));
        assert!(!agent_supports_capability(None, AgentCapability::KvStatus));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::KvStatus));
        assert!(!agent_supports_capability(None, AgentCapability::KvHistory));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::KvHistory));
        assert!(!agent_supports_capability(None, AgentCapability::MongoDropDatabase));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::MongoDropDatabase));
        assert!(!agent_supports_capability(None, AgentCapability::MongoCloneCollection));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::MongoCloneCollection));
        assert!(!agent_supports_capability(None, AgentCapability::MongoRunCommand));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::MongoRunCommand));
        assert!(!agent_supports_capability(None, AgentCapability::MongoInsertDocuments));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::MongoInsertDocuments));
        assert!(!agent_supports_capability(None, AgentCapability::MongoFindCursor));
        assert!(!agent_supports_capability(Some(&handshake), AgentCapability::MongoFindCursor));

        let mongo_handshake =
            AgentHandshake { capabilities: vec![AgentCapability::MongoDropDatabase.as_str().to_string()], ..handshake };
        assert!(agent_supports_capability(Some(&mongo_handshake), AgentCapability::MongoDropDatabase));

        let mongo_clone_handshake = AgentHandshake {
            capabilities: vec![AgentCapability::MongoCloneCollection.as_str().to_string()],
            ..mongo_handshake
        };
        assert!(agent_supports_capability(Some(&mongo_clone_handshake), AgentCapability::MongoCloneCollection));

        let mongo_run_command_handshake = AgentHandshake {
            capabilities: vec![AgentCapability::MongoRunCommand.as_str().to_string()],
            ..mongo_clone_handshake
        };
        assert!(agent_supports_capability(Some(&mongo_run_command_handshake), AgentCapability::MongoRunCommand));

        let mongo_insert_documents_handshake = AgentHandshake {
            capabilities: vec![AgentCapability::MongoInsertDocuments.as_str().to_string()],
            ..mongo_run_command_handshake
        };
        assert!(agent_supports_capability(
            Some(&mongo_insert_documents_handshake),
            AgentCapability::MongoInsertDocuments
        ));

        let mongo_find_cursor_handshake = AgentHandshake {
            capabilities: vec![AgentCapability::MongoFindCursor.as_str().to_string()],
            ..mongo_insert_documents_handshake
        };
        assert!(agent_supports_capability(Some(&mongo_find_cursor_handshake), AgentCapability::MongoFindCursor));
    }

    #[test]
    fn treats_unknown_handshake_method_as_compatible_fallback() {
        assert!(is_unsupported_handshake_error("Agent RPC error (-1): Unknown method: handshake"));
        assert!(!is_unsupported_handshake_error("Agent RPC error (-1): Connection failed"));
    }

    fn string_array(value: &serde_json::Value) -> Vec<&str> {
        value.as_array().unwrap().iter().map(|item| item.as_str().unwrap()).collect()
    }

    fn default_sql_capabilities() -> Vec<&'static str> {
        [
            AgentCapability::Connect,
            AgentCapability::TestConnection,
            AgentCapability::Metadata,
            AgentCapability::Query,
            AgentCapability::PagedQuery,
            AgentCapability::Transaction,
            AgentCapability::Ddl,
            AgentCapability::MultiSession,
            AgentCapability::StructuredErrorV1,
            AgentCapability::QueryPageBytesV1,
        ]
        .iter()
        .map(|capability| capability.as_str())
        .collect()
    }

    fn multi_session_capabilities() -> Vec<&'static str> {
        default_sql_capabilities()
            .into_iter()
            .filter(|capability| !matches!(*capability, "structured_error_v1" | "query_page_bytes_v1"))
            .collect()
    }
}
