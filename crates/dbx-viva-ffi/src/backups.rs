//! Backups of databases. dbx-core keeps the schedules and the history, runs what is due and
//! takes one backup at a time, however many clients use the same data.
//!
//! Backups go on after the window is closed once the user turns that on: a process of this
//! client without a window runs them (`work_in_background`), and the window leaves them to it.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use dbx_core::connection::AppState;
use dbx_core::scheduled_backup::{BackupCommand, BackupService};
use serde::{Deserialize, Serialize};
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
    data_dir: PathBuf,
    /// A command came, after which there may be something to run.
    wanted: Arc<Notify>,
    stop: CancellationToken,
    workers: Mutex<Workers>,
    /// The process without a window was told to end.
    dismissed: CancellationToken,
}

#[derive(Default)]
struct Workers {
    /// Takes every backup of the data, until it is drained.
    own: Option<CancellationToken>,
    tasks: Vec<JoinHandle<()>>,
}

#[derive(Deserialize)]
pub(crate) struct Background {
    /// Absent to only ask whether they do.
    enabled: Option<bool>,
}

#[derive(Serialize)]
pub(crate) struct BackgroundStatus {
    enabled: bool,
}

/// Its presence says that backups go on after the window is closed.
fn marker(data_dir: &Path) -> PathBuf {
    data_dir.join("database-backups").join("background-enabled")
}

impl Backups {
    /// Runs what is due from now on. Where backups go on in the background, another process
    /// takes them, and this one only stands in while that one does not run.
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
        let backups = Self {
            service,
            data_dir: data_dir.to_path_buf(),
            wanted: Arc::new(Notify::new()),
            stop: CancellationToken::new(),
            workers: Mutex::default(),
            dismissed: CancellationToken::new(),
        };
        let (scheduler, stopped) = (backups.service.clone(), backups.stop.clone());
        // It looks first after some seconds and takes nothing while another process holds the
        // lock, so it is no rival of the scheduler of this one.
        backups.workers().tasks.push(runtime.spawn(async move { scheduler.serve_desktop_standby(stopped).await }));
        if !marker(data_dir).exists() {
            backups.take_over(runtime);
        }
        backups
    }

    fn workers(&self) -> std::sync::MutexGuard<'_, Workers> {
        self.workers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Makes this process the one that takes what is due. Where nobody made a backup yet, it
    /// only looks now and then whether another client has.
    fn take_over(&self, runtime: &Runtime) {
        let mut workers = self.workers();
        if workers.own.is_some() {
            return;
        }
        let drain = CancellationToken::new();
        workers.own = Some(drain.clone());
        let database = self.data_dir.join("database-backups").join("state.db");
        let (scheduler, command, stopped) = (self.service.clone(), Arc::clone(&self.wanted), self.stop.clone());
        workers.tasks.push(runtime.spawn(async move {
            while !database.exists() {
                tokio::select! {
                    _ = stopped.cancelled() => return,
                    _ = drain.cancelled() => return,
                    _ = command.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
            }
            let _ = scheduler.start_with_drain(stopped, drain).await;
        }));
    }

    /// Finishes the backup this process runs, if any, and takes no further one.
    fn hand_over(&self) {
        if let Some(drain) = self.workers().own.take() {
            drain.cancel();
        }
    }

    /// Interrupts the backup this client runs and waits until its files are gone. Returns
    /// false when it did not stop in time.
    pub(crate) async fn end(&self) -> bool {
        self.stop.cancel();
        let tasks = std::mem::take(&mut self.workers().tasks);
        tokio::time::timeout(CLEANUP, futures::future::join_all(tasks)).await.is_ok()
    }
}

/// A lock on a file beside the history, held until it is dropped. None when another has it.
fn claim(data_dir: &Path, name: &str) -> Result<Option<File>, String> {
    let directory = data_dir.join("database-backups");
    let failed = |error: std::io::Error| format!("{}: {error}", directory.join(name).display());
    std::fs::create_dir_all(&directory).map_err(failed)?;
    let file = OpenOptions::new().create(true).truncate(false).read(true).write(true).open(directory.join(name));
    let file = file.map_err(failed)?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(None),
        Err(error) => Err(failed(error)),
    }
}

/// What the core warns of where nobody watches: worker.log, as the desktop client writes it.
struct WorkerLog(Mutex<File>);

impl log::Log for WorkerLog {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Warn
    }

    fn log(&self, record: &log::Record<'_>) {
        use std::io::Write;
        if self.enabled(record.metadata()) {
            let mut file = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = writeln!(file, "{} {} {}", chrono::Utc::now().to_rfc3339(), record.level(), record.args());
        }
    }

    fn flush(&self) {}
}

fn keep_log(data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join("database-backups").join("worker.log");
    let full = std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() > 5 * 1024 * 1024);
    let file = OpenOptions::new().create(true).write(true).append(!full).truncate(full).open(&path);
    let file = file.map_err(|error| format!("{}: {error}", path.display()))?;
    if log::set_boxed_logger(Box::new(WorkerLog(Mutex::new(file)))).is_ok() {
        log::set_max_level(log::LevelFilter::Warn);
    }
    Ok(())
}

impl Session {
    pub(crate) fn backup_command(&self, command: BackupCommand) -> Result<Value, String> {
        let service = self.backups.service.clone();
        let result = self.run(|_| async move { service.command(command).await });
        self.backups.wanted.notify_one();
        result
    }

    /// Says, and sets, whether backups go on after the window is closed. The caller starts
    /// the process for that and has the system start it at login.
    pub(crate) fn backup_background(&self, request: Background) -> Result<BackgroundStatus, String> {
        let marker = marker(&self.backups.data_dir);
        match request.enabled {
            Some(true) => {
                let directory = self.backups.data_dir.join("database-backups");
                std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
                std::fs::write(&marker, b"1").map_err(|error| error.to_string())?;
                self.backups.hand_over();
            }
            Some(false) => {
                match std::fs::remove_file(&marker) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.to_string()),
                    _ => {}
                }
                self.backups.take_over(&self.runtime);
            }
            None => {}
        }
        Ok(BackgroundStatus { enabled: marker.exists() })
    }

    /// Runs backups in a process without a window, until they are no longer to go on in the
    /// background or `dismiss_background_work` is called. Returns at once when another such
    /// process has the data.
    pub(crate) fn work_in_background(&self) -> Result<(), String> {
        let data_dir = &self.backups.data_dir;
        let marker = marker(data_dir);
        if !marker.exists() {
            return Ok(());
        }
        let Some(_only) = claim(data_dir, "background.lock")? else {
            return Ok(());
        };
        keep_log(data_dir)?;
        self.backups.take_over(&self.runtime);
        self.wait(async {
            let mut look = tokio::time::interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    _ = self.backups.dismissed.cancelled() => break,
                    _ = look.tick() => {
                        if !marker.exists() {
                            break;
                        }
                    }
                    // Nobody is there to answer: the connection that asks fails.
                    event = self.prompts.next() => self.decline(event),
                }
            }
        });
        Ok(())
    }

    /// Ends `work_in_background`. Closing the session then interrupts what runs.
    pub(crate) fn dismiss_background_work(&self) -> Result<(), String> {
        self.backups.dismissed.cancel();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn command(session: &Session, command: Value) -> Value {
        session.backup_command(serde_json::from_value(command).unwrap()).unwrap()
    }

    fn open(root: &Path) -> Session {
        Session::open(serde_json::from_value(json!({"stateDir": root, "connections": []})).unwrap()).unwrap()
    }

    fn temporary() -> PathBuf {
        std::env::temp_dir().join(format!("dbx-viva-backups-{}", uuid::Uuid::new_v4()))
    }

    /// Queues a backup of a connection that does not exist, which fails once somebody takes it.
    fn queue(session: &Session, root: &Path) {
        let config = json!({
            "connectionId": "gone", "destinationDirectory": root,
            "includeStructure": true, "includeData": true, "includeObjects": true
        });
        command(session, json!({"action": "run", "request": {"config": config, "timeZone": "UTC"}}));
    }

    fn waiting(session: &Session) -> usize {
        command(session, json!({"action": "snapshot"}))["queuedRunIds"].as_array().unwrap().len()
    }

    fn settled(session: &Session) -> Vec<Value> {
        let mut runs = Vec::new();
        for _ in 0..200 {
            runs = command(session, json!({"action": "snapshot"}))["runs"].as_array().unwrap().clone();
            if runs.iter().all(|run| run["status"] != "running") {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        runs
    }

    fn background(session: &Session, enabled: Option<bool>) -> bool {
        session.backup_background(Background { enabled }).unwrap().enabled
    }

    #[test]
    fn two_clients_with_the_same_data_run_a_backup_once() {
        let root = temporary();
        let (first, second) = (open(&root), open(&root));
        assert!(!root.join("database-backups").exists(), "nothing is made before somebody asks for a backup");
        for session in [&first, &second] {
            queue(session, &root);
        }
        let runs = settled(&second);
        assert_eq!(runs.len(), 2);
        for run in &runs {
            assert_eq!(run["error"], "Saved backup connection is unavailable", "{run}");
        }
        first.close();
        second.close();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_window_leaves_backups_to_the_process_in_the_background() {
        let root = temporary();
        let window = open(&root);
        assert!(!background(&window, None));
        window.work_in_background().unwrap(); // which has nothing to do, and returns

        assert!(background(&window, Some(true)));
        std::thread::sleep(Duration::from_millis(500)); // its scheduler lets go of the lock
        let worker = open(&root);
        std::thread::scope(|scope| {
            let work = scope.spawn(|| worker.work_in_background());
            for _ in 0..100 {
                if root.join("database-backups/background.lock").exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            std::thread::sleep(Duration::from_millis(200));
            let other = open(&root);
            other.work_in_background().unwrap(); // one works already
            other.close();

            queue(&window, &root);
            assert_eq!(settled(&window)[0]["status"], "failed");
            assert!(!work.is_finished());
            // Turning it off ends the process, and the window takes what is due again.
            assert!(!background(&window, Some(false)));
            work.join().unwrap().unwrap();
        });
        worker.close();
        queue(&window, &root);
        assert_eq!(settled(&window).len(), 2);
        assert_eq!(waiting(&window), 0);
        window.close();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_process_in_the_background_can_be_dismissed() {
        let root = temporary();
        let window = open(&root);
        background(&window, Some(true));
        queue(&window, &root);
        assert_eq!(waiting(&window), 1, "the window does not take it at once");
        std::thread::scope(|scope| {
            let work = scope.spawn(|| window.work_in_background());
            assert_eq!(settled(&window)[0]["status"], "failed");
            window.dismiss_background_work().unwrap();
            work.join().unwrap().unwrap();
        });
        window.close();
        std::fs::remove_dir_all(root).unwrap();
    }
}
