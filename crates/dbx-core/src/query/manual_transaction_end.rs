use std::sync::Arc;

use super::{connection_database_type, release_manual_txn_session_pool, ManualTransactionBusyGuard};
use crate::backend_error::{ManualTransactionFailureKind as Kind, TransactionOutcome};
use crate::connection::{AppState, TxnConnection};
use crate::db::agent_driver::{
    agent_error_from_legacy, append_legacy_error_context, AgentCallError, AgentErrorCategory, AgentOperationOutcome,
    AgentSessionDisposition,
};
use crate::models::connection::DatabaseType;

use super::manual_transaction_error::Failure;

pub(super) fn oracle_agent_session_lost(database_type: &DatabaseType, error: &AgentCallError) -> bool {
    fn missing_session(message: &str) -> bool {
        message.starts_with("agent session not found: ")
            || message.starts_with("Agent session not found: ")
            || matches!(message, "no manual transaction open" | "No manual transaction open")
    }

    match error {
        AgentCallError::Transport { message } => {
            message.starts_with("Agent runtime terminated")
                || message.starts_with("Agent runtime is unavailable")
                || message.starts_with("Agent stdin not available")
                || message.starts_with("Agent stdout not available")
                || message.starts_with("Agent response channel closed")
                || message.starts_with("Failed to read response from agent:")
                || message.starts_with("Failed to write agent request:")
                || message.starts_with("Failed to write to agent stdin:")
                || message.starts_with("Failed to write newline to agent stdin:")
                || message.starts_with("Failed to flush agent stdin:")
        }
        AgentCallError::Structured { message, context, .. } => {
            if context.category == AgentErrorCategory::Protocol && missing_session(message) {
                return true;
            }
            if message.contains("ORA-02063:") {
                return false;
            }
            if matches!(context.vendor_code, Some(28 | 1012 | 3113 | 3114 | 3135)) {
                return true;
            }
            if context.category != AgentErrorCategory::Connection
                || context.session_disposition != AgentSessionDisposition::Quarantine
            {
                return false;
            }
            match database_type {
                // Go emits an uncoded connection error for local transport and session loss.
                DatabaseType::Oracle => context.vendor_code.is_none(),
                // Connector/J also uses connection exception classes for live SQL failures,
                // including tenant memory exhaustion. Require its socket failure diagnostic.
                DatabaseType::OceanbaseOracle => {
                    context.vendor_code == Some(0)
                        && context.sql_state.as_deref() == Some("08S01")
                        && context.exception_class.as_deref() == Some("java.sql.SQLNonTransientConnectionException")
                }
                _ => false,
            }
        }
        AgentCallError::Legacy { message, .. } => {
            message == "Agent stdin not available"
                || message == "Agent stdout not available"
                || message == "EOF"
                || missing_session(message)
                || (!message.contains("ORA-02063:")
                    && ["ORA-00028:", "ORA-01012:", "ORA-03113:", "ORA-03114:", "ORA-03135:"]
                        .iter()
                        .any(|prefix| message.starts_with(prefix)))
        }
        _ => false,
    }
}

fn oracle_commit_confirmed_rollback(error: &AgentCallError) -> bool {
    let message = match error {
        AgentCallError::Structured { message, context, .. }
            if context.category == AgentErrorCategory::Sql && context.vendor_code == Some(2091) =>
        {
            message
        }
        AgentCallError::Legacy { message, .. } if message.starts_with("ORA-02091:") => message,
        _ => return false,
    };
    // ORA-02091 alone can describe a remote abort. A local deferred constraint
    // violation returned together with it confirms rollback of the held transaction.
    !message.contains("ORA-02063:")
        && ["ORA-00001:", "ORA-02290:", "ORA-02291:", "ORA-02292:"].iter().any(|code| message.contains(code))
}

/// Oracle and OceanBase can keep the original session when settlement fails.
/// An unconfirmed receipt must not cause the core to send a second settlement.
pub(super) async fn finish_oracle_agent_transaction(state: &AppState, id: &str, commit: bool) -> Result<bool, String> {
    let candidate = state
        .transaction_sessions
        .read()
        .await
        .get(id)
        .filter(|session| session.agent_client_session_id.is_some())
        .map(|session| (session.connection_id.clone(), session.connection.clone()));
    let Some((connection_id, connection)) = candidate else { return Ok(false) };
    let Some(database_type @ (DatabaseType::Oracle | DatabaseType::OceanbaseOracle)) =
        connection_database_type(state, &connection_id).await
    else {
        return Ok(false);
    };

    {
        let mut sessions = state.transaction_sessions.write().await;
        let session = sessions
            .get_mut(id)
            .filter(|session| Arc::ptr_eq(&session.connection, &connection))
            .ok_or("Transaction session not found")?;
        if session.busy {
            return Err(Failure::new(
                Kind::Busy,
                TransactionOutcome::Unknown,
                "Transaction session is already executing",
            )
            .encode());
        }
        if session.settlement_requested {
            return Err(Failure::new(
                Kind::ControlConflict,
                TransactionOutcome::Unknown,
                "The previous transaction settlement could not be confirmed",
            )
            .encode());
        }
        session.busy = true;
        session.settlement_requested = true;
    }
    let mut busy = ManualTransactionBusyGuard::new(state, id);
    let mut conn = connection.lock().await;
    let TxnConnection::Agent { client, .. } = &mut *conn else {
        return Err("The transaction no longer owns its Oracle Agent session".to_string());
    };
    let client = Arc::clone(client);
    let is_oci = client.driver_profile().is_some_and(|profile| profile.trim().eq_ignore_ascii_case("oci"));
    let result = {
        let mut locked = client.lock().await;
        if commit {
            locked.commit_manual_transaction::<serde_json::Value>().await
        } else {
            locked.rollback_manual_transaction::<serde_json::Value>().await
        }
    };
    let mut failure = None;
    if let Err(error) = result {
        let action = if commit { "COMMIT failed" } else { "ROLLBACK failed" };
        let agent_error = agent_error_from_legacy(&error, None);
        let session_lost = oracle_agent_session_lost(&database_type, &agent_error);
        if !session_lost && agent_error.operation_outcome() == AgentOperationOutcome::NotStarted {
            let mut sessions = state.transaction_sessions.write().await;
            if let Some(session) = sessions.get_mut(id).filter(|session| Arc::ptr_eq(&session.connection, &connection))
            {
                session.settlement_requested = false;
            }
            drop(sessions);
            busy.complete().await;
            // The desktop transaction API only decodes the shared transaction envelope.
            let detail = format!("{action}: {agent_error}");
            return Err(Failure::new(Kind::ControlConflict, TransactionOutcome::Unknown, detail).encode());
        }
        let detail = append_legacy_error_context(&error, action);
        let kind = if commit { Kind::CommitUnknown } else { Kind::RollbackFailed };
        let confirmed_rollback = commit && !session_lost && oracle_commit_confirmed_rollback(&agent_error);
        if !is_oci && !session_lost && !confirmed_rollback {
            busy.complete().await;
            return Err(Failure::new(kind, TransactionOutcome::Unknown, detail).encode());
        }
        failure = Some(
            if confirmed_rollback {
                Failure::ended(Kind::ExecutionFailed, TransactionOutcome::RolledBack, detail)
            } else {
                Failure::ended(kind, TransactionOutcome::Unknown, detail)
            }
            .encode(),
        );
    }

    {
        let mut sessions = state.transaction_sessions.write().await;
        if sessions.get(id).is_some_and(|session| Arc::ptr_eq(&session.connection, &connection)) {
            sessions.remove(id);
        }
    }
    busy.complete().await;
    let _ = client.lock().await.disconnect().await;
    release_manual_txn_session_pool(state, &connection_id, &mut conn).await;
    failure.map_or(Ok(true), Err)
}
