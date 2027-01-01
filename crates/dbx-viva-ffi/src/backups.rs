//! Backups of databases. dbx-core keeps the schedules and the history, runs what is due and
//! takes one backup at a time, however many clients use the same data.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use dbx_core::connection::AppState;
use dbx_core::scheduled_backup::{BackupCommand, BackupService};
use serde_json::Value;
use tokio::runtime::Runtime;
use tokio::sync::{Notify, mpsc::Sender};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::prompts::Event;
use crate::session::Session;

/// How long the end of the client waits for an interrupted backup to remove its files.
const CLEANUP: Duration = Duration::from_secs(60);

pub(crate) struct Backups {
    service: BackupService,
    /// A command came, after which there may be something to run.
    wanted: Arc<Notify>,
    stop: CancellationToken,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl Backups {
    /// Runs what is due from now on. Where nobody made a backup yet, this only looks now and
    /// then whether another client has.
    pub(crate) fn start(runtime: &Runtime, state: &Arc<AppState>, data_dir: &Path, events: Sender<Event>) -> Self {
        let service = BackupService::new(Arc::clone(state), data_dir, None);
        let mut busy = service.watch_busy();
        runtime.spawn(async move {
            while busy.changed().await.is_ok() {
                let running = *busy.borrow_and_update();
                if events.send(Event::Backup(running)).await.is_err() {
                    break;
                }
            }
        });
        let (wanted, stop) = (Arc::new(Notify::new()), CancellationToken::new());
        let database = data_dir.join("database-backups").join("state.db");
        let (scheduler, command, stopped) = (service.clone(), Arc::clone(&wanted), stop.clone());
        let worker = runtime.spawn(async move {
            while !database.exists() {
                tokio::select! {
                    _ = stopped.cancelled() => return,
                    _ = command.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
            }
            let _ = scheduler.start(stopped).await;
        });
        Self { service, wanted, stop, worker: Mutex::new(Some(worker)) }
    }

    /// Interrupts the backup this client runs and waits until its files are gone. Returns
    /// false when it did not stop in time.
    pub(crate) async fn end(&self) -> bool {
        self.stop.cancel();
        let worker = self.worker.lock().unwrap_or_else(PoisonError::into_inner).take();
        match worker {
            Some(worker) => tokio::time::timeout(CLEANUP, worker).await.is_ok(),
            None => true,
        }
    }
}

impl Session {
    pub(crate) fn backup_command(&self, command: BackupCommand) -> Result<Value, String> {
        let service = self.backups.service.clone();
        let result = self.run(|_| async move { service.command(command).await });
        self.backups.wanted.notify_one();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn command(session: &Session, command: Value) -> Value {
        session.backup_command(serde_json::from_value(command).unwrap()).unwrap()
    }

    #[test]
    fn two_clients_with_the_same_data_run_a_backup_once() {
        let root = std::env::temp_dir().join(format!("dbx-viva-backups-{}", uuid::Uuid::new_v4()));
        let open =
            || Session::open(serde_json::from_value(json!({"stateDir": &root, "connections": []})).unwrap()).unwrap();
        let (first, second) = (open(), open());
        assert!(!root.join("database-backups").exists(), "nothing is made before somebody asks for a backup");
        let config = json!({
            "connectionId": "gone", "destinationDirectory": &root,
            "includeStructure": true, "includeData": true, "includeObjects": true
        });
        for session in [&first, &second] {
            command(session, json!({"action": "run", "request": {"config": config, "timeZone": "UTC"}}));
        }
        let mut runs = Vec::new();
        for _ in 0..200 {
            runs = command(&second, json!({"action": "snapshot"}))["runs"].as_array().unwrap().clone();
            if runs.iter().all(|run| run["status"] != "running") {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(runs.len(), 2);
        for run in &runs {
            assert_eq!(run["error"], "Saved backup connection is unavailable", "{run}");
        }
        first.close();
        second.close();
        std::fs::remove_dir_all(root).unwrap();
    }
}
