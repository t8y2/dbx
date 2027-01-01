use dbx_core::{
    connection::AppState,
    scheduled_backup::{BackupCommand, BackupService},
    storage::Storage,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub struct BackgroundBackup {
    pub service: BackupService,
    data_dir: PathBuf,
    app_identifier: String,
    stop: CancellationToken,
    worker: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    lease: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundStatus {
    enabled: bool,
    platform: &'static str,
}

impl BackgroundBackup {
    pub async fn new(state: Arc<AppState>, data_dir: PathBuf, app_identifier: String) -> Result<Self, String> {
        let service = BackupService::new(state, &data_dir, None);
        let stop = CancellationToken::new();
        Self::with_mode(service, data_dir, app_identifier, stop, crate::data_dir::is_portable_mode()).await
    }

    async fn with_mode(
        service: BackupService,
        data_dir: PathBuf,
        app_identifier: String,
        stop: CancellationToken,
        portable: bool,
    ) -> Result<Self, String> {
        let directory = data_dir.join("database-backups");
        let lease = directory.join(format!("ui-{}.lease", uuid::Uuid::new_v4().simple()));
        let start_worker = !portable
            || marker(&data_dir).try_exists().map_err(|e| e.to_string())?
            || service.store.needs_worker().await.unwrap_or_else(|error| {
                log::warn!("[database-backup] could not inspect portable backup state: {error}");
                // Keep the normal worker and command error paths for unreadable existing stores.
                true
            });
        let worker = if start_worker { Some(Self::start_worker(&service, &data_dir, &stop, &lease)?) } else { None };
        Ok(Self { service, data_dir, app_identifier, stop, worker: tokio::sync::Mutex::new(worker), lease })
    }

    async fn prepare(&self, command: Option<&BackupCommand>) -> Result<Option<serde_json::Value>, String> {
        let mut worker = self.worker.lock().await;
        if self.stop.is_cancelled() {
            return Err("Backup service is stopping".into());
        }
        if worker.is_none() {
            match command {
                Some(BackupCommand::Snapshot) => {
                    if !self.service.store.state_exists()? {
                        return Ok(Some(serde_json::json!({
                            "runs": [], "schedules": [], "queuedRunIds": [], "heartbeat": null, "migrated": false,
                            "destinationRoot": null
                        })));
                    }
                    return Ok(None);
                }
                Some(BackupCommand::Migrate { migration })
                    if migration.schedules.is_empty() && migration.runs.is_empty() =>
                {
                    // With no store, keep migrated=false so a subsequent legacy schedule can be imported.
                    return Ok((!self.service.store.state_exists()?).then_some(serde_json::Value::Null));
                }
                Some(BackupCommand::Preview { .. }) => return Ok(None),
                _ => {}
            }
            *worker = Some(Self::start_worker(&self.service, &self.data_dir, &self.stop, &self.lease)?);
        }
        Ok(None)
    }

    fn start_worker(
        service: &BackupService,
        data_dir: &Path,
        stop: &CancellationToken,
        lease: &Path,
    ) -> Result<tokio::task::JoinHandle<()>, String> {
        let mut command = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
        std::fs::create_dir_all(data_dir.join("database-backups")).map_err(|e| e.to_string())?;
        std::fs::write(lease, b"1").map_err(|e| e.to_string())?;
        command
            .arg("--ui-backup-worker")
            .arg("--data-dir")
            .arg(data_dir)
            .arg("--ui-lease")
            .arg(lease)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000200);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = UiWorker { command, child: None, retry_at: None };
        child.ensure_running(Instant::now());
        let heartbeat_lease = lease.to_owned();
        let heartbeat_stop = stop.clone();
        let supervise_child = async move {
            loop {
                tokio::select! { _ = heartbeat_stop.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(2)) => {} }
                if let Err(error) = tokio::fs::write(&heartbeat_lease, b"1").await {
                    log::error!("[database-backup] UI lease failed: {error}");
                }
                child.ensure_running(Instant::now());
            }
        };
        let standby = service.clone();
        let standby_stop = stop.clone();
        let worker = tokio::spawn(async move {
            // Keep renewing the child lease even while the desktop is completing a backup.
            tokio::join!(supervise_child, standby.serve_desktop_standby(standby_stop));
        });
        Ok(worker)
    }

    pub async fn shutdown(&self) {
        self.stop.cancel();
        if let Some(worker) = self.worker.lock().await.take() {
            let _ = tokio::time::timeout(Duration::from_secs(60), worker).await;
        }
        let _ = tokio::fs::remove_file(&self.lease).await;
    }

    pub fn resume(&self) -> Result<(), String> {
        resume_registration(&self.data_dir, |data_dir| register(data_dir, &self.app_identifier))
    }
}

struct UiWorker {
    command: Command,
    child: Option<std::process::Child>,
    retry_at: Option<Instant>,
}

impl UiWorker {
    fn ensure_running(&mut self, now: Instant) {
        if self.retry_at.is_some_and(|retry| now < retry) {
            return;
        }
        if let Some(child) = &mut self.child {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
        }
        match self.command.spawn() {
            Ok(child) => {
                self.child = Some(child);
                self.retry_at = None;
            }
            Err(error) => {
                // 续租仍每两秒执行，启动失败时降低重试频率，每次故障只记录一次
                if self.retry_at.is_none() {
                    log::error!("[database-backup] worker startup failed: {error}");
                }
                self.child = None;
                self.retry_at = Some(now + Duration::from_secs(30));
            }
        }
    }
}

fn resume_registration(data_dir: &Path, register: impl FnOnce(&Path) -> Result<(), String>) -> Result<(), String> {
    if marker(data_dir).exists() {
        register(data_dir)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn database_backup_command(
    state: tauri::State<'_, BackgroundBackup>,
    command: BackupCommand,
) -> Result<serde_json::Value, String> {
    if let Some(value) = state.prepare(Some(&command)).await? {
        return Ok(value);
    }
    state.service.command(command).await
}

#[tauri::command]
pub async fn database_backup_background(
    state: tauri::State<'_, BackgroundBackup>,
    enabled: Option<bool>,
) -> Result<BackgroundStatus, String> {
    if enabled == Some(true) {
        state.prepare(None).await?;
    }
    let data_dir = state.data_dir.clone();
    let app_identifier = state.app_identifier.clone();
    tokio::task::spawn_blocking(move || {
        if let Some(enabled) = enabled {
            if enabled {
                std::fs::create_dir_all(data_dir.join("database-backups")).map_err(|e| e.to_string())?;
                std::fs::write(marker(&data_dir), b"1").map_err(|e| e.to_string())?;
                if let Err(error) = register(&data_dir, &app_identifier) {
                    let _ = std::fs::remove_file(marker(&data_dir));
                    return Err(error);
                }
            } else {
                match std::fs::remove_file(marker(&data_dir)) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.to_string()),
                }
                unregister(&data_dir)?;
            }
        }
        Ok(BackgroundStatus { enabled: marker(&data_dir).exists(), platform: std::env::consts::OS })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn marker(data_dir: &Path) -> PathBuf {
    data_dir.join("database-backups").join("background-enabled")
}
fn name(data_dir: &Path) -> String {
    let hash = format!("{:x}", Sha256::digest(data_dir.to_string_lossy().as_bytes()));
    format!("dbx-backup-{}", &hash[..16])
}

fn run(command: &mut Command) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "Background service command failed: {} {}",
            String::from_utf8_lossy(&output.stderr),
            String::from_utf8_lossy(&output.stdout)
        ))
    }
}

#[cfg(any(windows, target_os = "macos", test))]
fn xml(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

struct WorkerLogger(std::sync::Mutex<std::fs::File>);

impl log::Log for WorkerLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Warn
    }
    fn log(&self, record: &log::Record<'_>) {
        use std::io::Write;
        if self.enabled(record.metadata()) {
            if let Ok(mut file) = self.0.lock() {
                let _ = writeln!(file, "{} {} {}", chrono::Utc::now().to_rfc3339(), record.level(), record.args());
            }
        }
    }
    fn flush(&self) {
        use std::io::Write;
        if let Ok(mut file) = self.0.lock() {
            let _ = file.flush();
        }
    }
}

fn worker_logging(data_dir: &Path) -> Result<(), String> {
    let directory = data_dir.join("database-backups");
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let path = directory.join("worker.log");
    let truncate = std::fs::metadata(&path).is_ok_and(|metadata| metadata.len() > 5 * 1024 * 1024);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(!truncate)
        .truncate(truncate)
        .open(path)
        .map_err(|e| e.to_string())?;
    if log::set_logger(Box::leak(Box::new(WorkerLogger(std::sync::Mutex::new(file))))).is_ok() {
        log::set_max_level(log::LevelFilter::Warn);
    }
    Ok(())
}

#[cfg(windows)]
fn current_user_sid() -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    let output = Command::new("whoami.exe")
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Cannot resolve the Windows backup account".into());
    }
    let mut reader = csv::ReaderBuilder::new().has_headers(false).from_reader(output.stdout.as_slice());
    // The account name uses the console code page; only the SID is guaranteed ASCII.
    let row = reader.byte_records().next().ok_or("Windows account is unavailable")?.map_err(|e| e.to_string())?;
    let sid =
        std::str::from_utf8(row.get(1).ok_or("Windows account SID is unavailable")?).map_err(|e| e.to_string())?;
    if !sid.starts_with("S-1-") || !sid.split('-').skip(1).all(|part| part.parse::<u64>().is_ok()) {
        return Err("Invalid Windows account SID".into());
    }
    Ok(sid.to_string())
}

#[cfg(windows)]
fn register(data_dir: &Path, _app_identifier: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let user_id = current_user_sid()?;
    let task = name(data_dir);
    let path = data_dir.join("database-backups").join("task.xml");
    let path_text = data_dir.to_string_lossy();
    let trailing_slashes = path_text.chars().rev().take_while(|c| *c == '\\').count();
    let arguments = format!("--managed-backup-worker --data-dir \"{}{}\"", path_text, "\\".repeat(trailing_slashes));
    let content = format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{user_id}</UserId></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>{user_id}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings><Actions Context="Author"><Exec><Command>{}</Command><Arguments>{}</Arguments></Exec></Actions></Task>"#,
        xml(&exe.to_string_lossy()),
        xml(&arguments)
    );
    // schtasks reads XML reliably as BOM-prefixed UTF-16, including non-ASCII paths.
    let encoded: Vec<u8> =
        std::iter::once(0xfeff_u16).chain(content.encode_utf16()).flat_map(u16::to_le_bytes).collect();
    std::fs::write(&path, encoded).map_err(|e| e.to_string())?;
    run(Command::new("schtasks.exe").args(["/Create", "/F", "/TN", &task, "/XML"]).arg(&path))?;
    run(Command::new("schtasks.exe").args(["/Run", "/TN", &task]))
}

#[cfg(windows)]
fn unregister(data_dir: &Path) -> Result<(), String> {
    run(Command::new("schtasks.exe").args(["/Delete", "/F", "/TN", &name(data_dir)]))
}

#[cfg(target_os = "macos")]
fn launch_agent(data_dir: &Path) -> Result<(String, PathBuf, String), String> {
    let label = format!("app.dbx.{}", name(data_dir));
    let home = std::env::var_os("HOME").ok_or("HOME is unavailable")?;
    let path = PathBuf::from(home).join("Library/LaunchAgents").join(format!("{label}.plist"));
    let output = Command::new("id").arg("-u").output().map_err(|e| e.to_string())?;
    let uid = String::from_utf8(output.stdout).map_err(|e| e.to_string())?.trim().to_string();
    if !output.status.success() || !uid.chars().all(|c| c.is_ascii_digit()) || uid.is_empty() {
        return Err("Cannot resolve login user".into());
    }
    Ok((label, path, format!("gui/{uid}")))
}

#[cfg(any(target_os = "macos", test))]
fn launch_agent_plist(label: &str, executable: &Path, data_dir: &Path, app_identifier: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>{}</string><key>AssociatedBundleIdentifiers</key><array><string>{}</string></array><key>ProgramArguments</key><array><string>{}</string><string>--managed-backup-worker</string><string>--data-dir</string><string>{}</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>30</integer></dict></plist>"#,
        xml(label),
        xml(app_identifier),
        xml(&executable.to_string_lossy()),
        xml(&data_dir.to_string_lossy())
    )
}

#[cfg(target_os = "macos")]
fn register(data_dir: &Path, app_identifier: &str) -> Result<(), String> {
    let (label, path, domain) = launch_agent(data_dir)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // Associate this legacy LaunchAgent with the app bundle that registered it.
    let content = launch_agent_plist(&label, &exe, data_dir, app_identifier);
    std::fs::create_dir_all(path.parent().ok_or("Invalid LaunchAgent path")?).map_err(|e| e.to_string())?;
    std::fs::write(&path, content).map_err(|e| e.to_string())?;
    if Command::new("launchctl")
        .args(["print", &format!("{domain}/{label}")])
        .output()
        .is_ok_and(|o| o.status.success())
    {
        // Keep an active backup worker running; the updated plist is picked up on the next load.
        return Ok(());
    }
    run(Command::new("launchctl").args(["bootstrap", &domain]).arg(&path))
}

#[cfg(target_os = "macos")]
fn unregister(data_dir: &Path) -> Result<(), String> {
    let (_, path, domain) = launch_agent(data_dir)?;
    run(Command::new("launchctl").args(["bootout", &domain]).arg(&path))?;
    std::fs::remove_file(path).map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn unit_path(data_dir: &Path) -> Result<PathBuf, String> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .ok_or("User configuration directory is unavailable")?;
    Ok(config.join("systemd/user").join(format!("{}.service", name(data_dir))))
}

#[cfg(any(target_os = "linux", test))]
fn systemd_arg(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"))
}

#[cfg(any(target_os = "linux", test))]
fn service_executable(env: &tauri::Env) -> Result<PathBuf, String> {
    tauri::process::current_binary(env).map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
fn register(data_dir: &Path, _app_identifier: &str) -> Result<(), String> {
    let path = unit_path(data_dir)?;
    let exe = service_executable(&tauri::Env::default())?;
    if data_dir.to_string_lossy().chars().chain(exe.to_string_lossy().chars()).any(char::is_control) {
        return Err("Service paths contain control characters".into());
    }
    let content = format!("[Unit]\nDescription=DBX database backups\nAfter=network-online.target\n[Service]\nExecStart={} --managed-backup-worker --data-dir {}\nRestart=on-failure\nRestartSec=30\nTimeoutStopSec=90\n[Install]\nWantedBy=default.target\n", systemd_arg(&exe.to_string_lossy()), systemd_arg(&data_dir.to_string_lossy()));
    std::fs::create_dir_all(path.parent().ok_or("Invalid systemd path")?).map_err(|e| e.to_string())?;
    std::fs::write(&path, content).map_err(|e| e.to_string())?;
    run(Command::new("systemctl").args(["--user", "daemon-reload"]))?;
    run(Command::new("systemctl").args(["--user", "enable", "--now", &format!("{}.service", name(data_dir))]))
}

#[derive(Debug, PartialEq, Eq)]
enum WorkerAction {
    Continue,
    Drain,
    Stop,
}

fn worker_action(managed: bool, ui: bool, ui_alive: bool, enabled: bool) -> WorkerAction {
    if ui && !ui_alive && enabled {
        WorkerAction::Drain
    } else if (managed || ui) && !enabled && !(ui && ui_alive) {
        WorkerAction::Stop
    } else {
        WorkerAction::Continue
    }
}

#[cfg(target_os = "linux")]
fn unregister(data_dir: &Path) -> Result<(), String> {
    run(Command::new("systemctl").args(["--user", "disable", "--now", &format!("{}.service", name(data_dir))]))?;
    std::fs::remove_file(unit_path(data_dir)?).map_err(|e| e.to_string())?;
    run(Command::new("systemctl").args(["--user", "daemon-reload"]))
}

/// This entrypoint runs before Tauri's single-instance plugin or any WebView initialization.
pub fn run_if_requested() -> bool {
    let args: Vec<_> = std::env::args_os().collect();
    let managed = args.iter().any(|a| a == "--managed-backup-worker");
    let ui = args.iter().any(|a| a == "--ui-backup-worker");
    if !managed && !ui && !args.iter().any(|a| a == "--backup-worker") {
        return false;
    }
    let result = (|| {
        let index = args.iter().position(|a| a == "--data-dir").ok_or("--data-dir is required for backup workers")?;
        let dir = PathBuf::from(args.get(index + 1).ok_or("--data-dir requires a path")?);
        if !dir.is_absolute() || !dir.join("dbx.db").is_file() {
            return Err("Worker requires an existing absolute DBX data directory".to_string());
        }
        let lease = args.iter().position(|a| a == "--ui-lease").and_then(|i| args.get(i + 1)).map(PathBuf::from);
        if ui && lease.is_none() {
            return Err("UI worker requires a lease".into());
        }
        if managed && !marker(&dir).exists() {
            return Ok(());
        }
        worker_logging(&dir)?;
        let runtime = dbx_core::scheduled_backup::worker_runtime().map_err(|e| e.to_string())?;
        let result = runtime.block_on(async {
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            dbx_core::sql_dialect::dialect_loader::register_core_dialects();
            let profile = crate::data_dir::resolve_data_dir_with_mode(PathBuf::new());
            let storage = Storage::open_unmigrated(&dir.join("dbx.db"))
                .await?
                .with_secret_key_policy(profile.backup_secret_key_policy(&dir));
            let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
            let stop = CancellationToken::new();
            let drain = CancellationToken::new();
            let service = BackupService::new(state.clone(), &dir, None);
            let worker = service.start_with_drain(stop.clone(), drain.clone());
            #[cfg(unix)]
            let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
            loop {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => break,
                    _ = async { #[cfg(unix)] { terminate.recv().await; } #[cfg(not(unix))] { std::future::pending::<()>().await; } } => break,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {
                        if worker.is_finished() { break; }
                        let ui_alive = lease.as_ref().and_then(|p| std::fs::metadata(p).ok()).and_then(|m| m.modified().ok())
                            .and_then(|time| time.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(10));
                        match worker_action(managed, ui, ui_alive, marker(&dir).exists()) {
                            WorkerAction::Drain => drain.cancel(),
                            WorkerAction::Stop => break,
                            WorkerAction::Continue => {}
                        }
                    }
                }
            }
            stop.cancel();
            let _ = tokio::time::timeout(Duration::from_secs(60), worker).await;
            state.shutdown(Duration::from_secs(3)).await;
            Ok::<_, String>(())
        });
        // Runtime drop otherwise waits indefinitely for a stalled blocking export.
        runtime.shutdown_timeout(Duration::from_secs(3));
        result
    })();
    if let Err(error) = result {
        log::error!("DBX backup worker: {error}");
        eprintln!("DBX backup worker: {error}");
        std::process::exit(1);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_worker_spawn_backs_off_without_delaying_the_lease() {
        let directory = tempfile::tempdir().unwrap();
        let command = Command::new(directory.path().join("missing-worker"));
        let mut worker = UiWorker { command, child: None, retry_at: None };
        let now = Instant::now();
        worker.ensure_running(now);
        let retry = worker.retry_at.unwrap();
        worker.ensure_running(now + Duration::from_secs(2));
        assert_eq!(worker.retry_at, Some(retry));
        worker.ensure_running(retry);
        assert!(worker.retry_at.unwrap() > retry);
    }

    #[test]
    fn launch_agent_is_associated_with_its_registering_app_bundle() {
        let plist = launch_agent_plist(
            "app.dbx.backup-test",
            Path::new("/Applications/DBX Dev.app/Contents/MacOS/dbx"),
            Path::new("/tmp/dbx&test"),
            "com.dbx.app.dev.issue-11332",
        );

        assert!(plist.contains(
            "<key>AssociatedBundleIdentifiers</key><array><string>com.dbx.app.dev.issue-11332</string></array>"
        ));
        assert!(plist.contains("/Applications/DBX Dev.app/Contents/MacOS/dbx"));
        assert!(plist.contains("/tmp/dbx&amp;test"));
    }

    #[test]
    fn native_service_uses_the_current_binary() {
        let mut env = tauri::Env::default();
        env.args_os.clear();
        #[cfg(target_os = "linux")]
        {
            env.appimage = None;
            env.appdir = None;
        }
        assert_eq!(service_executable(&env).unwrap(), std::env::current_exe().unwrap().canonicalize().unwrap());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn appimage_service_uses_the_persistent_outer_launcher() {
        let mut env = tauri::Env::default();
        env.appimage = Some("/home/user/DBX new%build.AppImage".into());
        env.appdir = Some("/tmp/.mount_DBX123".into());
        env.args_os.clear();
        let executable = service_executable(&env).unwrap();
        assert_eq!(executable, PathBuf::from("/home/user/DBX new%build.AppImage"));
        assert_eq!(systemd_arg(&executable.to_string_lossy()), "\"/home/user/DBX new%%build.AppImage\"");
    }

    #[test]
    fn service_arguments_preserve_spaces_and_escape_systemd_expansion() {
        assert_eq!(systemd_arg("/home/user/DBX $next%build.AppImage"), "\"/home/user/DBX $$next%%build.AppImage\"");
    }

    #[test]
    fn worker_exit_and_restart_decisions_preserve_foreground_and_managed_jobs() {
        assert_eq!(worker_action(false, true, true, false), WorkerAction::Continue);
        assert_eq!(worker_action(false, true, false, false), WorkerAction::Stop);
        assert_eq!(worker_action(false, true, false, true), WorkerAction::Drain);
        assert_eq!(worker_action(false, true, true, true), WorkerAction::Continue);
        assert_eq!(worker_action(true, false, false, true), WorkerAction::Continue);
        assert_eq!(worker_action(true, false, false, false), WorkerAction::Stop);
        assert_eq!(worker_action(false, false, false, false), WorkerAction::Continue);
    }

    #[test]
    fn restart_registration_respects_the_off_state_and_preserves_enabled_state_on_failure() {
        let directory = tempfile::tempdir().unwrap();
        resume_registration(directory.path(), |_| panic!("disabled service must not register")).unwrap();
        std::fs::create_dir_all(directory.path().join("database-backups")).unwrap();
        std::fs::write(marker(directory.path()), b"1").unwrap();
        let mut registrations = 0;
        resume_registration(directory.path(), |data_dir| {
            assert_eq!(data_dir, directory.path());
            registrations += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(registrations, 1);
        assert!(resume_registration(directory.path(), |_| Err("upgrade registration failed".into())).is_err());
        assert!(marker(directory.path()).exists());
    }

    #[tokio::test]
    async fn idle_portable_snapshot_and_empty_migration_do_not_touch_disk() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let service = BackupService::new(Arc::new(AppState::new(storage)), dir.path(), None);
        let backup =
            BackgroundBackup::with_mode(service, dir.path().to_owned(), String::new(), CancellationToken::new(), true)
                .await
                .unwrap();
        let empty = BackupCommand::Migrate { migration: Default::default() };
        for _ in 0..2 {
            let value = backup.prepare(Some(&BackupCommand::Snapshot)).await.unwrap().unwrap();
            let snapshot: dbx_core::scheduled_backup::BackupSnapshot = serde_json::from_value(value).unwrap();
            assert!(!snapshot.migrated && snapshot.runs.is_empty() && snapshot.schedules.is_empty());
            assert_eq!(backup.prepare(Some(&empty)).await.unwrap(), Some(serde_json::Value::Null));
        }
        assert!(backup.worker.lock().await.is_none());
        backup.shutdown().await;
        assert!(backup.prepare(None).await.is_err());
        assert!(!dir.path().join("database-backups").exists());
    }

    #[tokio::test]
    async fn portable_worker_stays_idle_for_backup_state_created_by_older_versions() {
        let dir = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.path().join("dbx.db")).await.unwrap();
        let service = BackupService::new(Arc::new(AppState::new(storage)), dir.path(), None);
        let backup_dir = dir.path().join("database-backups");
        std::fs::create_dir(&backup_dir).unwrap();

        for has_state in [false, true] {
            if has_state {
                service.store.migrate(Default::default()).await.unwrap();
            }
            let backup = BackgroundBackup::with_mode(
                service.clone(),
                dir.path().to_owned(),
                String::new(),
                CancellationToken::new(),
                true,
            )
            .await
            .unwrap();
            let command = BackupCommand::Snapshot;
            let value = match backup.prepare(Some(&command)).await.unwrap() {
                Some(value) => value,
                None => backup.service.command(command).await.unwrap(),
            };
            let snapshot: dbx_core::scheduled_backup::BackupSnapshot = serde_json::from_value(value).unwrap();
            assert_eq!(snapshot.migrated, has_state);
            assert!(snapshot.schedules.is_empty() && snapshot.runs.is_empty());
            assert!(backup.worker.lock().await.is_none());
            assert!(!backup.lease.exists());
            assert_eq!(service.store.state_exists().unwrap(), has_state);
            backup.shutdown().await;
        }
    }

    #[tokio::test]
    async fn shutdown_stops_the_mock_supervisor_and_removes_only_its_lease() {
        let directory = tempfile::tempdir().unwrap();
        let storage = dbx_core::persistence::test_storage::open(&directory.path().join("dbx.db")).await.unwrap();
        let state = Arc::new(AppState::new(storage));
        std::fs::create_dir_all(directory.path().join("database-backups")).unwrap();
        std::fs::write(marker(directory.path()), b"1").unwrap();
        let lease = directory.path().join("database-backups/ui-test.lease");
        std::fs::write(&lease, b"1").unwrap();
        let stop = CancellationToken::new();
        let supervisor_stop = stop.clone();
        let worker = tokio::spawn(async move {
            supervisor_stop.cancelled().await;
        });
        let backup = BackgroundBackup {
            service: BackupService::new(state, directory.path(), None),
            data_dir: directory.path().to_path_buf(),
            app_identifier: "com.dbx.app".to_string(),
            stop: stop.clone(),
            worker: tokio::sync::Mutex::new(Some(worker)),
            lease: lease.clone(),
        };
        tokio::time::timeout(Duration::from_secs(2), backup.shutdown()).await.unwrap();
        backup.shutdown().await;
        assert!(stop.is_cancelled());
        assert!(backup.worker.lock().await.is_none());
        assert!(!lease.exists());
        assert!(marker(directory.path()).exists());
    }
}
