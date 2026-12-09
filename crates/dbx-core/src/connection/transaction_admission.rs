use std::sync::{Arc, Mutex};

use super::{base_pool_key_for_config, config_for_pool_key, pool_key_belongs_to_connection, AppState};

#[derive(PartialEq, Eq)]
pub(super) enum DatabasePoolRelease {
    Unprotected,
    Protected,
    CheckTransactionsOnly,
}

#[derive(Default)]
pub(super) struct TransactionAdmission {
    active: Mutex<Vec<Arc<Operation>>>,
}

enum Operation {
    Work { connection_id: String, pool_key: String },
    Release { connection_id: String, database_pool_keys: Option<Vec<String>> },
}

pub struct TransactionAdmissionGuard<'a> {
    admission: &'a TransactionAdmission,
    operation: Arc<Operation>,
}

impl Drop for TransactionAdmissionGuard<'_> {
    fn drop(&mut self) {
        self.admission.active.lock().unwrap_or_else(|e| e.into_inner()).retain(|op| !Arc::ptr_eq(op, &self.operation));
    }
}

pub(super) fn database_release_matches_pool_key(base_pool_keys: &[String], pool_key: &str) -> bool {
    base_pool_keys.iter().any(|base| {
        pool_key
            .strip_prefix(base)
            .is_some_and(|suffix| suffix.is_empty() || suffix == ":role:metadata" || suffix.starts_with(":session:"))
    })
}

fn release_matches_pool_key(connection_id: &str, base_pool_keys: Option<&[String]>, pool_key: &str) -> bool {
    match base_pool_keys {
        Some(keys) => database_release_matches_pool_key(keys, pool_key),
        None => pool_key_belongs_to_connection(pool_key, connection_id),
    }
}

const TRANSACTION_DISCONNECT_BUSY: &str =
    "Active transactions prevent this disconnect. Finish them in the original workspace and try again.";
const TRANSACTION_DISCONNECT_IN_PROGRESS: &str =
    "This connection or database is being disconnected. Try again after it closes.";

impl TransactionAdmission {
    fn claim(&self, operation: Operation) -> Result<TransactionAdmissionGuard<'_>, String> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        for existing in active.iter() {
            match (&operation, existing.as_ref()) {
                (
                    Operation::Release { connection_id, database_pool_keys },
                    Operation::Work { connection_id: owner, pool_key },
                ) if connection_id == owner
                    && release_matches_pool_key(connection_id, database_pool_keys.as_deref(), pool_key) =>
                {
                    return Err(TRANSACTION_DISCONNECT_BUSY.into());
                }
                (
                    Operation::Work { connection_id: owner, pool_key },
                    Operation::Release { connection_id, database_pool_keys },
                ) if connection_id == owner
                    && release_matches_pool_key(connection_id, database_pool_keys.as_deref(), pool_key) =>
                {
                    return Err(TRANSACTION_DISCONNECT_IN_PROGRESS.into());
                }
                (
                    Operation::Release { connection_id, database_pool_keys },
                    Operation::Release { connection_id: owner, database_pool_keys: other_keys },
                ) if connection_id == owner
                    && match (database_pool_keys, other_keys) {
                        (Some(keys), Some(other)) => keys.iter().any(|key| other.contains(key)),
                        _ => true,
                    } =>
                {
                    return Err(TRANSACTION_DISCONNECT_IN_PROGRESS.into());
                }
                _ => {}
            }
        }
        let operation = Arc::new(operation);
        active.push(operation.clone());
        Ok(TransactionAdmissionGuard { admission: self, operation })
    }
}

impl AppState {
    pub(crate) async fn claim_transaction_start(
        &self,
        connection_id: &str,
        database: Option<&str>,
    ) -> Result<TransactionAdmissionGuard<'_>, String> {
        let configs = self.configs.read().await;
        let pool_key = base_pool_key_for_config(configs.get(connection_id), connection_id, database, None, false);
        self.claim_transaction_work(connection_id, &pool_key)
    }

    pub(crate) async fn claim_mysql_transaction_work(
        &self,
        pool_key: &str,
        preserve: bool,
    ) -> Result<Option<TransactionAdmissionGuard<'_>>, String> {
        if !preserve && !self.has_preserved_explicit_transaction(pool_key).await {
            return Ok(None);
        }
        let configs = self.configs.read().await;
        let connection_id = config_for_pool_key(pool_key, &configs).map(|config| config.id.as_str());
        connection_id.map(|id| self.claim_transaction_work(id, pool_key)).transpose()
    }

    pub(crate) fn claim_transaction_work(
        &self,
        connection_id: &str,
        pool_key: &str,
    ) -> Result<TransactionAdmissionGuard<'_>, String> {
        self.transaction_admission
            .claim(Operation::Work { connection_id: connection_id.into(), pool_key: pool_key.into() })
    }

    pub(crate) async fn claim_transaction_settlement(
        &self,
        session_id: &str,
    ) -> Result<Option<TransactionAdmissionGuard<'_>>, String> {
        let sessions = self.transaction_sessions.read().await;
        sessions
            .get(session_id)
            .map(|session| self.claim_transaction_work(&session.connection_id, &session.pool_key))
            .transpose()
    }

    pub(super) async fn claim_transaction_release(
        &self,
        connection_id: &str,
        database_pool_keys: Option<Vec<String>>,
    ) -> Result<TransactionAdmissionGuard<'_>, String> {
        let guard = self.transaction_admission.claim(Operation::Release {
            connection_id: connection_id.into(),
            database_pool_keys: database_pool_keys.clone(),
        })?;
        let matches = |key: &str| release_matches_pool_key(connection_id, database_pool_keys.as_deref(), key);
        let has_manual_transaction = self
            .transaction_sessions
            .read()
            .await
            .values()
            .any(|session| session.connection_id == connection_id && matches(&session.pool_key));
        if has_manual_transaction || self.mysql_preserved_transactions.read().await.iter().any(|key| matches(key)) {
            return Err(TRANSACTION_DISCONNECT_BUSY.into());
        }
        Ok(guard)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn manual_begin_admission_rejection_is_not_started_on_the_wire() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let _release = state.claim_transaction_release("conn", None).await.unwrap();
        let error = crate::query::begin_manual_transaction(&state, "conn", "app", None, None).await.unwrap_err();
        let wire = serde_json::to_value(crate::query::manual_transaction_backend_error(&error).unwrap()).unwrap();

        assert_eq!(wire["code"], "DBX-TXN-1008");
        assert_eq!(wire["operationOutcome"], "not_started");
        assert_eq!(wire["detail"], TRANSACTION_DISCONNECT_IN_PROGRESS);
        assert!(state.transaction_sessions.read().await.is_empty());
    }
}
