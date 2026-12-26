//! Reuse only read-only dictionary sessions. They never carry tab SQL or
//! transaction state. A checkout owns the original cleanup guard until the
//! read succeeds, so cancellation and failed requests retire the session.
use super::{AppState, ConnectionConfig, DatabaseType, EphemeralAgentMetadataSession};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tokio_util::task::AbortOnDropHandle;

pub(crate) struct OracleMetadataSessions {
    permits: Arc<Semaphore>,
    idle: Mutex<Vec<Idle>>,
}

struct Idle {
    session: EphemeralAgentMetadataSession,
    expires: Instant,
    _timer: AbortOnDropHandle<()>,
}

impl Default for OracleMetadataSessions {
    fn default() -> Self {
        // Columns and indexes run concurrently. The next table can borrow
        // either connection instead of creating a third physical login.
        Self { permits: Arc::new(Semaphore::new(2)), idle: Mutex::new(Vec::new()) }
    }
}

impl OracleMetadataSessions {
    fn take(&self) -> Option<EphemeralAgentMetadataSession> {
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        idle.retain(|item| item.expires > now);
        idle.pop().map(|item| item.session)
    }

    fn release(self: &Arc<Self>, session: EphemeralAgentMetadataSession, ttl: Duration) {
        let pool = Arc::downgrade(self);
        let expires = Instant::now() + ttl;
        let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        let timer = AbortOnDropHandle::new(tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(pool) = pool.upgrade() {
                pool.idle.lock().unwrap_or_else(|e| e.into_inner()).retain(|item| item.expires > Instant::now());
            }
        }));
        idle.push(Idle { session, expires, _timer: timer });
    }
}

struct Lease {
    pool: Arc<OracleMetadataSessions>,
    _permit: OwnedSemaphorePermit,
    cancelled: CancellationToken,
    ttl: Duration,
}

pub(super) struct TableReadSession {
    session: EphemeralAgentMetadataSession,
    lease: Option<Lease>,
}

fn reuse_thin_session(config: &ConnectionConfig) -> bool {
    config.db_type == DatabaseType::Oracle
        && matches!(config.driver_profile.as_deref(), None | Some("" | "oracle"))
        // A transient Web credential belongs to the request owner, not to
        // the saved connection id shared by other users.
        && (config.save_password || crate::session_credentials::current_credential_owner().is_none())
        && !config.one_time
        && !config.sysdba
        && !config.username.trim().eq_ignore_ascii_case("SYS")
}

impl TableReadSession {
    pub(super) async fn open(state: &AppState, id: &str, database: &str, kind: &str) -> Result<Self, String> {
        let (config, reuse) = {
            let configs = state.configs.read().await;
            let config = configs.get(id);
            let reuse = config.filter(|c| reuse_thin_session(c)).map(|c| {
                let (pool, cancelled) = state.oracle_metadata_sessions(id);
                (pool, cancelled, crate::connection::metadata_pool_acquire_timeout(Some(c)), c.idle_timeout_secs)
            });
            (config.cloned(), reuse)
        };
        let Some((pool, cancelled, timeout, idle_timeout)) = reuse else {
            let session =
                EphemeralAgentMetadataSession::for_config(state, id, Some(database), kind, config.as_ref()).await;
            return Ok(Self { session, lease: None });
        };
        let permit = tokio::select! {
            biased;
            _ = cancelled.cancelled() => return Err("Oracle metadata connection closed".into()),
            result = tokio::time::timeout(timeout, pool.permits.clone().acquire_owned()) =>
                result.ok().and_then(Result::ok).ok_or_else(|| crate::query::METADATA_POOL_BUSY_ERROR.to_string())?,
        };
        let session = match pool.take() {
            Some(session) => session,
            None => {
                EphemeralAgentMetadataSession::for_config(state, id, Some(database), "oracle-schema", config.as_ref())
                    .await
            }
        };
        if cancelled.is_cancelled() {
            return Err("Oracle metadata connection closed".into());
        }
        let ttl = Duration::from_secs(match idle_timeout {
            0 => 30,
            seconds => seconds.min(30),
        });
        Ok(Self { session, lease: Some(Lease { pool, _permit: permit, cancelled, ttl }) })
    }

    pub(super) fn client_session_id(&self) -> Option<&str> {
        self.session.client_session_id()
    }

    pub(super) async fn finish(self, state: &AppState, id: &str, database: &str, success: bool) {
        if let Some(lease) = self.lease {
            if success && !lease.cancelled.is_cancelled() && self.session.cleanup_guard.is_some() {
                lease.pool.release(self.session, lease.ttl);
            }
            // Otherwise dropping the armed guard detaches the failed session.
        } else {
            self.session.finish_directory(state, id, database, success).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config() -> ConnectionConfig {
        serde_json::from_value(json!({
            "id":"conn", "name":"Oracle", "db_type":"oracle", "host":"localhost", "port":1521,
            "username":"test", "password":"", "database":"test", "driver_profile":"oracle",
        }))
        .unwrap()
    }

    #[test]
    fn reuse_requires_native_thin_and_a_regular_account() {
        let mut cfg = config();
        assert!(reuse_thin_session(&cfg));
        cfg.driver_profile = None;
        assert!(reuse_thin_session(&cfg));
        for profile in ["oci", "oracle-legacy", "oracle-10g", "other"] {
            cfg.driver_profile = Some(profile.into());
            assert!(!reuse_thin_session(&cfg));
        }
        assert!(!reuse_thin_session(&ConnectionConfig { db_type: DatabaseType::Jdbc, ..config() }));
        assert!(!reuse_thin_session(&ConnectionConfig { one_time: true, ..config() }));
        assert!(!reuse_thin_session(&ConnectionConfig { sysdba: true, ..config() }));
        assert!(!reuse_thin_session(&ConnectionConfig { username: "sys".into(), ..config() }));
    }

    #[tokio::test]
    async fn web_session_credentials_stay_request_scoped() {
        crate::session_credentials::with_credential_owner(Some("session".into()), async {
            assert!(!reuse_thin_session(&ConnectionConfig { save_password: false, ..config() }));
        })
        .await;
    }

    #[tokio::test]
    async fn isolated_leases_return_only_successes_and_reject_obsolete_waiters() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        state.configs.write().await.insert("conn".into(), config());
        let open = |kind| TableReadSession::open(&state, "conn", "test", kind);
        let first = open("tables").await.unwrap();
        let key = first.client_session_id().unwrap().to_owned();
        first.finish(&state, "conn", "test", true).await;
        let columns = open("columns").await.unwrap();
        assert_eq!(columns.client_session_id(), Some(key.as_str()));
        let indexes = open("indexes").await.unwrap();
        assert_ne!(columns.client_session_id(), indexes.client_session_id());
        let waiting = open("tables");
        tokio::pin!(waiting);
        assert!(tokio::time::timeout(Duration::from_millis(10), &mut waiting).await.is_err());
        columns.finish(&state, "conn", "test", false).await;
        let replacement = waiting.await.unwrap();
        assert_ne!(replacement.client_session_id(), Some(key.as_str()));
        let cancelled = replacement.client_session_id().unwrap().to_owned();
        drop(replacement);
        let next = open("tables").await.unwrap();
        assert_ne!(next.client_session_id(), Some(cancelled.as_str()));
        let queued = open("columns");
        tokio::pin!(queued);
        assert!(tokio::time::timeout(Duration::from_millis(10), &mut queued).await.is_err());
        let previous = indexes.client_session_id().unwrap().to_string();
        state.invalidate_connection_lifecycle("conn");
        assert!(queued.await.is_err());
        indexes.finish(&state, "conn", "test", true).await;
        let fresh = open("tables").await.unwrap();
        assert_ne!(fresh.client_session_id(), Some(previous.as_str()));
        assert_ne!(fresh.client_session_id(), next.client_session_id());
    }
}
