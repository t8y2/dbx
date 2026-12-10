use super::{redis_scan_values_controlled, AppState, RedisValueScanControl, RedisValueScanPage};
use crate::session_credentials::{current_credential_owner, with_credential_owner};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{watch, Mutex},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

const POLL_TIMEOUT: Duration = Duration::from_secs(2);
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisValueScanRequest {
    pub connection_id: String,
    pub db: u32,
    pub cursor: u64,
    pub pattern: String,
    pub query: String,
    pub count: usize,
    #[serde(default)]
    pub include_key_matches: bool,
}

#[derive(Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RedisValueScanUpdate {
    Running { checked: usize, matched: usize },
    Finished { page: RedisValueScanPage },
    Failed { error: String },
}

struct RedisValueScanJob {
    owner: Option<String>,
    cancellation: CancellationToken,
    updates: Mutex<watch::Receiver<RedisValueScanUpdate>>,
    last_poll: std::sync::Mutex<Instant>,
}

impl RedisValueScanJob {
    async fn cancel_when_idle(&self) {
        loop {
            let deadline = *self.last_poll.lock().unwrap_or_else(|error| error.into_inner()) + IDLE_TIMEOUT;
            if deadline <= Instant::now() {
                self.cancellation.cancel();
                return;
            }
            tokio::time::sleep_until(deadline).await;
        }
    }
}

#[derive(Default)]
pub(crate) struct RedisValueScanJobs(Mutex<HashMap<String, Arc<RedisValueScanJob>>>);

impl RedisValueScanJobs {
    async fn owned_job(&self, scan_id: &str) -> Result<Arc<RedisValueScanJob>, String> {
        let owner = current_credential_owner();
        self.0
            .lock()
            .await
            .get(scan_id)
            .filter(|job| job.owner == owner)
            .cloned()
            .ok_or_else(|| "Redis value search has expired".to_string())
    }
}

pub async fn redis_start_value_scan_core(state: Arc<AppState>, request: RedisValueScanRequest) -> String {
    let scan_id = uuid::Uuid::new_v4().to_string();
    let initial = RedisValueScanUpdate::Running { checked: 0, matched: 0 };
    let (updates, receiver) = watch::channel(initial);
    let lifecycle = state.connection_lifecycle_snapshot(&request.connection_id);
    let owner = current_credential_owner();
    let job = Arc::new(RedisValueScanJob {
        owner: owner.clone(),
        cancellation: lifecycle.cancellation().child_token(),
        updates: Mutex::new(receiver),
        last_poll: std::sync::Mutex::new(Instant::now()),
    });
    state.redis_value_scan_jobs.0.lock().await.insert(scan_id.clone(), job.clone());

    let task_id = scan_id.clone();
    tokio::spawn(with_credential_owner(owner, async move {
        let report = |checked_delta, matched_delta| {
            updates.send_modify(|update| {
                if let RedisValueScanUpdate::Running { checked, matched } = update {
                    *checked += checked_delta;
                    *matched += matched_delta;
                }
            });
        };
        let result = {
            let control = RedisValueScanControl::new(&job.cancellation, &report);
            let page = redis_scan_values_controlled(&state, &request, control);
            tokio::pin!(page);
            tokio::select! {
                result = &mut page => result,
                // A closed client may never send the cancel request.
                _ = job.cancel_when_idle() => page.await,
            }
        };
        updates.send_replace(match result {
            Ok(page) => RedisValueScanUpdate::Finished { page },
            Err(error) => RedisValueScanUpdate::Failed { error },
        });
        // The registry still owns the receiver until the last poll or expiry.
        drop(job);
        let _ = tokio::time::timeout(IDLE_TIMEOUT, updates.closed()).await;
        state.redis_value_scan_jobs.0.lock().await.remove(&task_id);
    }));
    scan_id
}

pub async fn redis_next_value_scan_core(state: &AppState, scan_id: &str) -> Result<RedisValueScanUpdate, String> {
    let job = state.redis_value_scan_jobs.owned_job(scan_id).await?;
    let mut updates = job.updates.lock().await;
    *job.last_poll.lock().unwrap_or_else(|error| error.into_inner()) = Instant::now();
    let running = matches!(*updates.borrow(), RedisValueScanUpdate::Running { .. });
    let update = if running && matches!(tokio::time::timeout(POLL_TIMEOUT, updates.changed()).await, Ok(Err(_))) {
        RedisValueScanUpdate::Failed { error: "Redis value search ended unexpectedly".to_string() }
    } else {
        updates.borrow_and_update().clone()
    };
    if !matches!(update, RedisValueScanUpdate::Running { .. }) {
        state.redis_value_scan_jobs.0.lock().await.remove(scan_id);
    }
    Ok(update)
}

pub async fn redis_cancel_value_scan_core(state: &AppState, scan_id: &str) {
    if let Ok(job) = state.redis_value_scan_jobs.owned_job(scan_id).await {
        job.cancellation.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn value_scan_poll_fails_and_removes_a_job_with_a_closed_sender() {
        let dir = tempfile::tempdir().unwrap();
        let storage = crate::persistence::test_storage::open(&dir.path().join("storage.db")).await.unwrap();
        let state = AppState::new(storage);
        let scan_id = "closed-scan";
        let (sender, receiver) = watch::channel(RedisValueScanUpdate::Running { checked: 32, matched: 1 });
        state.redis_value_scan_jobs.0.lock().await.insert(
            scan_id.to_string(),
            Arc::new(RedisValueScanJob {
                owner: None,
                cancellation: CancellationToken::new(),
                updates: Mutex::new(receiver),
                last_poll: std::sync::Mutex::new(Instant::now()),
            }),
        );
        drop(sender);

        let result = redis_next_value_scan_core(&state, scan_id).await.unwrap();

        assert!(matches!(result, RedisValueScanUpdate::Failed { .. }));
        assert!(redis_next_value_scan_core(&state, scan_id).await.is_err());
    }
}
