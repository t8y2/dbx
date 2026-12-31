use super::*;
#[cfg(test)]
mod tests;

impl AgentRuntimeClient {
    async fn ordinary_rpc(
        &self,
        method: AgentMethod,
        mut params: Value,
        execution: Option<(CancellationToken, tokio::sync::oneshot::Sender<tokio::time::Instant>)>,
    ) -> Result<Value, AgentCallError> {
        let method = method.as_str();
        let stage = agent_error_stage(method);
        if self.failed.load(Ordering::Acquire) {
            return Err(AgentCallError::Transport { message: "Agent runtime is unavailable".into() });
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let routine_id = id.to_string();
        if execution.is_some() {
            params["routineExecutionId"] = Value::String(routine_id.clone());
        }
        let line = serde_json::to_string(&serde_json::json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .map_err(|error| AgentCallError::Transport { message: error.to_string() })?;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap_or_else(|error| error.into_inner()).insert(id, sender);
        let request = RuntimeRequestGuard {
            id,
            pending: self.pending.clone(),
            dispatch: Arc::new(AtomicU8::new(PL_DEBUG_REQUEST_QUEUED)),
        };
        let dispatch = request.dispatch.clone();
        let (cancel, dispatch_started) = execution.unzip();
        let write_cancel = cancel.clone();
        let receive = async {
            let mut writer = self.stdin.clone().lock_owned().await;
            tokio::task::spawn_blocking(move || {
                if write_cancel.as_ref().is_some_and(CancellationToken::is_cancelled)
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
                write_runtime_request(&mut writer, &line).map_err(|message| AgentCallError::Transport { message })?;
                if let Some(started) = dispatch_started {
                    let _ = started.send(tokio::time::Instant::now());
                }
                Ok(())
            })
            .await
            .map_err(|error| AgentCallError::Transport { message: format!("Agent write task failed: {error}") })??;
            let response = if method == AgentMethod::PlRoutineCancel.as_str() {
                tokio::time::timeout(Duration::from_secs(5), receiver)
                    .await
                    .map_err(|_| AgentCallError::Timeout { stage, operation_outcome: AgentOperationOutcome::Unknown })?
            } else {
                receiver.await
            };
            response
                .map_err(|_| AgentCallError::Transport { message: "Agent response channel closed".into() })?
                .map_err(|message| AgentCallError::Transport { message })
        };
        tokio::pin!(receive);
        let Some(cancel) = cancel else {
            return receive.await;
        };
        tokio::select! {
            biased;
            result = &mut receive => result,
            _ = cancel.cancelled() => {
                if request.dispatch.compare_exchange(
                    PL_DEBUG_REQUEST_QUEUED,
                    PL_DEBUG_REQUEST_ABANDONED,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ).is_ok() {
                    return Err(AgentCallError::Canceled { stage, operation_outcome: AgentOperationOutcome::NotStarted });
                }
                let cancellation = Box::pin(self.ordinary_rpc(
                    AgentMethod::PlRoutineCancel,
                    serde_json::json!({"agentSessionId":params["agentSessionId"],"routineExecutionId":routine_id}),
                    None,
                ));
                // Both responses belong to this lease. The original call can still
                // complete after an explicit cancellation request has timed out.
                let (original, cancellation) = tokio::join!(&mut receive, cancellation);
                let mut response = original?;
                if !matches!(cancellation, Ok(ack) if ack["result"]["routineExecutionId"] == routine_id) {
                    if let Some(result) = response.get_mut("result").and_then(Value::as_object_mut) {
                        result.insert("connectionSafety".into(), serde_json::json!("unverified"));
                        result.insert("cancelSessionState".into(), serde_json::json!("unknown"));
                        result.insert("releaseError".into(), serde_json::json!("The cancellation handler's completion could not be confirmed"));
                    } else {
                        return Err(AgentCallError::Transport { message: "The original RPC or cancellation completion could not be confirmed".into() });
                    }
                }
                Ok(response)
            }
        }
    }
}

impl AgentDriverClient {
    /// Check whether this agent can support ordinary routines on a workload session.
    pub fn advertises_ordinary_routines(&self) -> bool {
        self.handshake().is_some_and(|handshake| {
            handshake.protocol_version >= 2
                && handshake.supports(AgentCapability::MultiSession)
                && handshake.supports(AgentCapability::PlRoutineInspectV1)
                && handshake.supports(AgentCapability::PlRoutineExecuteV2)
        })
    }

    pub fn supports_ordinary_routines(&self) -> bool {
        self.shared_runtime.is_some() && self.advertises_ordinary_routines()
    }

    pub async fn execute_ordinary_routine(
        &mut self,
        target: Value,
        cancel: CancellationToken,
        dispatched: tokio::sync::oneshot::Sender<tokio::time::Instant>,
    ) -> Result<Value, AgentCallError> {
        self.invalidate_cached_query();
        if let (Some(runtime), Some(session_id)) = (&self.shared_runtime, &self.agent_session_id) {
            if self.supports_ordinary_routines() {
                let response = runtime
                    .ordinary_rpc(
                        AgentMethod::PlRoutineExecute,
                        serde_json::json!({"target": target, "agentSessionId": session_id}),
                        Some((cancel, dispatched)),
                    )
                    .await?;
                return decode_agent_response(
                    response,
                    runtime.handshake.supports(AgentCapability::StructuredErrorV1),
                    Some(session_id),
                );
            }
        }
        Err(AgentCallError::Legacy {
            rpc_code: None,
            message: "The installed agent does not support ordinary routine execution".into(),
            hints: LegacyAgentHints {
                operation_outcome: Some(AgentOperationOutcome::NotStarted),
                session_disposition: Some(AgentSessionDisposition::Keep),
                ..Default::default()
            },
        })
    }
}
