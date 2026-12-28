use dbx_core::{
    connection::AppState,
    persistence::secret_codec::SecretKeyPolicy,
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
    /// Desktop profile's credential policy token passed to every worker launch.
    secret_key_policy_arg: &'static str,
    /// Desktop profile's credential policy, kept so commands that create new
    /// work can retry recording it after a failure is repaired.
    secret_key_policy: SecretKeyPolicy,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundStatus {
    enabled: bool,
    platform: &'static str,
}

impl BackgroundBackup {
    pub fn new(
        state: Arc<AppState>,
        data_dir: PathBuf,
        app_identifier: String,
        secret_key_policy: SecretKeyPolicy,
    ) -> Result<Self, String> {
        // Record the profile's policy for every worker of this data directory,
        // including one that outlives this desktop launch (see the worker loop
        // in `run_if_requested`). A failure is logged and retried by the
        // commands that create work rather than removing the backup state, so
        // history queries and disabling keep working.
        crate::data_dir::write_worker_secret_key_policy_best_effort(&data_dir, secret_key_policy);
        let service = BackupService::new(state, &data_dir, None);
        let stop = CancellationToken::new();
        let directory = data_dir.join("database-backups");
        std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        let lease = directory.join(format!("ui-{}.lease", uuid::Uuid::new_v4().simple()));
        std::fs::write(&lease, b"1").map_err(|e| e.to_string())?;
        let secret_key_policy_arg = crate::data_dir::worker_secret_key_policy_arg(secret_key_policy);
        let mut command = ui_worker_command(
            std::env::current_exe().map_err(|e| e.to_string())?,
            &data_dir,
            secret_key_policy_arg,
            &lease,
        );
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
        let heartbeat_lease = lease.clone();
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
        Ok(Self {
            service,
            data_dir,
            app_identifier,
            stop,
            worker: tokio::sync::Mutex::new(Some(worker)),
            lease,
            secret_key_policy_arg,
            secret_key_policy,
        })
    }

    fn policy_record_error(&self) -> Option<String> {
        ensure_policy_record(&self.data_dir, self.secret_key_policy).err()
    }

    pub async fn shutdown(&self) {
        self.stop.cancel();
        if let Some(worker) = self.worker.lock().await.take() {
            let _ = tokio::time::timeout(Duration::from_secs(60), worker).await;
        }
        let _ = tokio::fs::remove_file(&self.lease).await;
    }

    pub fn resume(&self) -> Result<(), String> {
        resume_registration(&self.data_dir, |data_dir| {
            register(data_dir, &self.app_identifier, self.secret_key_policy_arg)
        })
    }
}

struct UiWorker {
    command: Command,
    child: Option<std::process::Child>,
    retry_at: Option<Instant>,
}

/// UI worker launch command. Kept separate from `BackgroundBackup::new` so the
/// credential-policy flag is asserted by the same code that spawns the child.
fn ui_worker_command(exe: std::path::PathBuf, data_dir: &Path, secret_key_policy_arg: &str, lease: &Path) -> Command {
    let mut command = Command::new(exe);
    command
        .arg("--ui-backup-worker")
        .arg("--data-dir")
        .arg(data_dir)
        .arg(crate::data_dir::WORKER_SECRET_KEY_POLICY_ARG)
        .arg(secret_key_policy_arg)
        .arg("--ui-lease")
        .arg(lease)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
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

/// Verifies the recorded credential policy still matches `policy`. A missing
/// or corrupt record falls back to a launch flag that may be stale, and a
/// mismatched record would make workers pick the other key store, so both are
/// errors for commands that create new jobs. Callers retry the write first so
/// a repaired directory recovers without a desktop restart.
fn ensure_policy_record(data_dir: &Path, policy: SecretKeyPolicy) -> Result<(), String> {
    use crate::data_dir::WorkerSecretKeyPolicyRecord;
    let write = crate::data_dir::write_worker_secret_key_policy(data_dir, policy);
    match crate::data_dir::read_worker_secret_key_policy_record(data_dir) {
        WorkerSecretKeyPolicyRecord::Policy(recorded) if recorded == policy => Ok(()),
        WorkerSecretKeyPolicyRecord::Policy(other) => Err(format!(
            "backup credential policy record does not match the active profile ({} recorded, {} active)",
            crate::data_dir::worker_secret_key_policy_arg(other),
            crate::data_dir::worker_secret_key_policy_arg(policy)
        )),
        WorkerSecretKeyPolicyRecord::Invalid => {
            Err("backup credential policy record is unreadable and must be removed".to_string())
        }
        WorkerSecretKeyPolicyRecord::Unreadable => Err(match write {
            Ok(()) => "backup credential policy record could not be verified".to_string(),
            Err(error) => format!("backup credential policy record could not be saved: {error}"),
        }),
        WorkerSecretKeyPolicyRecord::Missing => Err(match write {
            Ok(()) => "backup credential policy record could not be verified".to_string(),
            Err(error) => format!("backup credential policy record could not be saved: {error}"),
        }),
    }
}

/// Commands that add work for the backup worker need a verified credential
/// policy record; read-only queries, cancellation, history maintenance and
/// importing existing backup files (completed history entries) stay available
/// while the record is broken.
fn command_requires_policy_record(command: &BackupCommand) -> bool {
    matches!(command, BackupCommand::Run { .. } | BackupCommand::Save { .. } | BackupCommand::Migrate { .. })
}

#[tauri::command]
pub async fn database_backup_command(
    state: tauri::State<'_, BackgroundBackup>,
    command: BackupCommand,
) -> Result<serde_json::Value, String> {
    if command_requires_policy_record(&command) {
        if let Some(error) = state.policy_record_error() {
            return Err(error);
        }
    }
    state.service.command(command).await
}

#[tauri::command]
pub async fn database_backup_background(
    state: tauri::State<'_, BackgroundBackup>,
    enabled: Option<bool>,
) -> Result<BackgroundStatus, String> {
    let data_dir = state.data_dir.clone();
    let app_identifier = state.app_identifier.clone();
    let secret_key_policy_arg = state.secret_key_policy_arg;
    let secret_key_policy = state.secret_key_policy;
    tokio::task::spawn_blocking(move || {
        if let Some(enabled) = enabled {
            if enabled {
                // A worker registered from here must not pick up another
                // profile's credential store when the record is broken.
                ensure_policy_record(&data_dir, secret_key_policy)?;
                std::fs::create_dir_all(data_dir.join("database-backups")).map_err(|e| e.to_string())?;
                std::fs::write(marker(&data_dir), b"1").map_err(|e| e.to_string())?;
                if let Err(error) = register(&data_dir, &app_identifier, secret_key_policy_arg) {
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
fn register(data_dir: &Path, _app_identifier: &str, secret_key_policy_arg: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let user_id = current_user_sid()?;
    let task = name(data_dir);
    let path = data_dir.join("database-backups").join("task.xml");
    let path_text = data_dir.to_string_lossy();
    let trailing_slashes = path_text.chars().rev().take_while(|c| *c == '\\').count();
    let arguments = format!(
        "--managed-backup-worker --data-dir \"{}{}\" {} {}",
        path_text,
        "\\".repeat(trailing_slashes),
        crate::data_dir::WORKER_SECRET_KEY_POLICY_ARG,
        secret_key_policy_arg
    );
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
fn launch_agent_plist(
    label: &str,
    executable: &Path,
    data_dir: &Path,
    app_identifier: &str,
    secret_key_policy_arg: &str,
) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>{}</string><key>AssociatedBundleIdentifiers</key><array><string>{}</string></array><key>ProgramArguments</key><array><string>{}</string><string>--managed-backup-worker</string><string>--data-dir</string><string>{}</string><string>{}</string><string>{}</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>30</integer></dict></plist>"#,
        xml(label),
        xml(app_identifier),
        xml(&executable.to_string_lossy()),
        xml(&data_dir.to_string_lossy()),
        xml(crate::data_dir::WORKER_SECRET_KEY_POLICY_ARG),
        xml(secret_key_policy_arg)
    )
}

#[cfg(target_os = "macos")]
fn register(data_dir: &Path, app_identifier: &str, secret_key_policy_arg: &str) -> Result<(), String> {
    let (label, path, domain) = launch_agent(data_dir)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // Associate this legacy LaunchAgent with the app bundle that registered it.
    let content = launch_agent_plist(&label, &exe, data_dir, app_identifier, secret_key_policy_arg);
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
fn register(data_dir: &Path, _app_identifier: &str, secret_key_policy_arg: &str) -> Result<(), String> {
    let path = unit_path(data_dir)?;
    let exe = service_executable(&tauri::Env::default())?;
    if data_dir.to_string_lossy().chars().chain(exe.to_string_lossy().chars()).any(char::is_control) {
        return Err("Service paths contain control characters".into());
    }
    // Plain ascii token like `platform` needs no systemd quoting; data_dir and exe use systemd_arg.
    let content = format!("[Unit]\nDescription=DBX database backups\nAfter=network-online.target\n[Service]\nExecStart={} --managed-backup-worker --data-dir {} {} {}\nRestart=on-failure\nRestartSec=30\nTimeoutStopSec=90\n[Install]\nWantedBy=default.target\n", systemd_arg(&exe.to_string_lossy()), systemd_arg(&data_dir.to_string_lossy()), crate::data_dir::WORKER_SECRET_KEY_POLICY_ARG, secret_key_policy_arg);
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
    /// The data directory's credential policy changed while this worker was
    /// running (the desktop relaunched the same profile in another mode).
    /// Finish the active job under the old store, release the worker lock, and
    /// reopen storage with the new policy instead of waiting to be restarted.
    ReloadPolicy,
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

/// Whether the UI lease was renewed recently enough for the desktop to count
/// as alive. A stale lease makes the UI worker drain and exit instead of
/// keeping the data directory's backup worker alive forever.
fn ui_lease_alive(lease: Option<&Path>) -> bool {
    lease
        .and_then(|path| std::fs::metadata(path).ok())
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.elapsed().ok())
        .is_some_and(|age| age < Duration::from_secs(10))
}

fn worker_loop_action(managed: bool, ui: bool, ui_alive: bool, enabled: bool, policy_stale: bool) -> WorkerAction {
    // Stopping (background disabled) and losing the UI lease take precedence
    // over a credential-policy reload: a disabled or orphaned worker must not
    // reopen storage and start a new scheduler just because the profile's
    // policy changed at the same time.
    match worker_action(managed, ui, ui_alive, enabled) {
        WorkerAction::Continue if policy_stale => WorkerAction::ReloadPolicy,
        action => action,
    }
}

/// After a policy drain, re-checks the stop conditions before starting a new
/// scheduler. Background may have been disabled, or the UI lease may have
/// expired, while the drained job finished.
fn worker_restarts_after_reload(managed: bool, ui: bool, ui_alive: bool, enabled: bool) -> bool {
    worker_action(managed, ui, ui_alive, enabled) == WorkerAction::Continue
}

/// Decision state of one worker session loop. Kept separate from the async
/// select so the reload/exit precedence can be tested sequence by sequence.
#[derive(Default)]
struct WorkerLoopState {
    /// A policy change was observed: drain the active job and reopen storage
    /// with the new policy unless a stop decision takes over.
    reload: bool,
    /// The worker is leaving for good: either background was disabled
    /// (`stop`) or the scheduler task finished on its own.
    exit: bool,
    /// The drain token must be cancelled: for a policy reload or a stop.
    drain: bool,
}

impl WorkerLoopState {
    fn on_tick(&mut self, action: WorkerAction) {
        if self.exit {
            return;
        }
        match action {
            // Drain instead of cancelling: an in-flight backup finishes with
            // the store it started under, then the lock drops and the outer
            // loop reopens storage with the new policy.
            WorkerAction::ReloadPolicy => {
                self.reload = true;
                self.drain = true;
            }
            // Lease lost: finish the active job (drain, not cancel), then exit
            // without restarting.
            WorkerAction::Drain => {
                self.reload = false;
                self.drain = true;
            }
            // Background disabled: exit without restarting. A pending reload is
            // cleared, and any active job is drained before the stop below.
            WorkerAction::Stop => {
                self.reload = false;
                self.exit = true;
                self.drain = true;
            }
            WorkerAction::Continue => {}
        }
    }

    fn should_restart(&self, finished: bool, shutdown: bool, can_restart: bool) -> bool {
        // Never start a second scheduler while the previous one may still be
        // running (a timed-out stop leaves the old service alive).
        !shutdown && !self.exit && self.reload && finished && can_restart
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
            // The desktop records the profile's credential policy in the data
            // directory on every launch. Prefer that record over the launch
            // flag: a managed worker outlives the desktop, so its service
            // definition can still say `managed` after the profile was
            // relaunched as a CLI profile (or the reverse). Old registrations
            // without either keep the marker-derived policy. The worker's own
            // `--data-dir` is never re-run through desktop CLI resolution
            // (portable install launched with `--data-dir` at its data dir is
            // a CLI profile on desktop).
            let args_policy = crate::data_dir::parse_worker_secret_key_policy_arg(&args);
            let fallback_policy = profile.backup_secret_key_policy(&dir);
            let mut shutdown = false;
            loop {
                let secret_key_policy =
                    crate::data_dir::resolve_worker_secret_key_policy(&dir, args_policy, || fallback_policy);
                let storage = Storage::open_unmigrated(&dir.join("dbx.db"))
                    .await?
                    .with_secret_key_policy(secret_key_policy);
                let state = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
                let stop = CancellationToken::new();
                let drain = CancellationToken::new();
                // Claims are refused once the recorded policy moved on (the desktop
                // relaunched this data directory in another mode) or a stop/drain
                // began between enqueue_due and claim. The check runs inside the
                // claim transaction, so a job enqueued after the switch stays
                // queued for the next worker instead of running with this store.
                let guard_dir = dir.clone();
                let guard_stop = stop.clone();
                let guard_drain = drain.clone();
                let guarded_service = BackupService::new(state.clone(), &dir, None).with_claim_guard(move || {
                    !guard_stop.is_cancelled()
                        && !guard_drain.is_cancelled()
                        && crate::data_dir::resolve_worker_secret_key_policy_strict(&guard_dir, args_policy, || {
                            fallback_policy
                        }) == Some(secret_key_policy)
                });
                let worker = guarded_service.start_with_drain(stop.clone(), drain.clone());
                #[cfg(unix)]
                let mut terminate =
                    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
                let mut loop_state = WorkerLoopState::default();
                loop {
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => { shutdown = true; break; }
                        _ = async { #[cfg(unix)] { terminate.recv().await; } #[cfg(not(unix))] { std::future::pending::<()>().await; } } => { shutdown = true; break; }
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {
                            if worker.is_finished() { break; }
                            // Re-check the recorded policy until a drain for a policy change started.
                            // An unreadable record is neither confirmation nor a change:
                            // the claim guard already refuses claims, and the poll
                            // waits for a readable value instead of draining for a
                            // transient read failure.
                            let observed = crate::data_dir::resolve_worker_secret_key_policy_strict(&dir, args_policy, || fallback_policy);
                            let policy_stale = !loop_state.reload && observed.is_some_and(|policy| policy != secret_key_policy);
                            loop_state.on_tick(worker_loop_action(managed, ui, ui_lease_alive(lease.as_deref()), marker(&dir).exists(), policy_stale));
                            if loop_state.drain {
                                drain.cancel();
                            }
                            if loop_state.exit {
                                break;
                            }
                        }
                    }
                }
                stop.cancel();
                let finished = matches!(tokio::time::timeout(Duration::from_secs(60), worker).await, Ok(Ok(())));
                state.shutdown(Duration::from_secs(3)).await;
                // A finish and a disable (or lease expiry) can land in the same
                // tick: re-check the stop conditions now before reopening.
                let can_restart = worker_restarts_after_reload(
                    managed,
                    ui,
                    ui_lease_alive(lease.as_deref()),
                    marker(&dir).exists(),
                );
                if !loop_state.should_restart(finished, shutdown, can_restart) {
                    break;
                }
            }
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
    fn ui_worker_command_carries_the_credential_policy_flag() {
        let command = ui_worker_command(
            PathBuf::from("dbx"),
            Path::new("/tmp/dbx&test/data"),
            "platform",
            Path::new("/tmp/dbx&test/data/database-backups/ui-test.lease"),
        );
        let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(
            args,
            vec![
                "--ui-backup-worker",
                "--data-dir",
                "/tmp/dbx&test/data",
                "--secret-key-policy",
                "platform",
                "--ui-lease",
                "/tmp/dbx&test/data/database-backups/ui-test.lease",
            ]
        );
        // A worker launched with these args resolves the same policy the desktop chose.
        let os_args: Vec<_> = args.iter().map(std::ffi::OsString::from).collect();
        assert_eq!(
            crate::data_dir::parse_worker_secret_key_policy_arg(&os_args),
            Some(SecretKeyPolicy::PlatformDefault)
        );
    }

    #[test]
    fn launch_agent_is_associated_with_its_registering_app_bundle() {
        let plist = launch_agent_plist(
            "app.dbx.backup-test",
            Path::new("/Applications/DBX Dev.app/Contents/MacOS/dbx"),
            Path::new("/tmp/dbx&test"),
            "com.dbx.app.dev.issue-11332",
            "managed",
        );

        assert!(plist.contains(
            "<key>AssociatedBundleIdentifiers</key><array><string>com.dbx.app.dev.issue-11332</string></array>"
        ));
        assert!(plist.contains("/Applications/DBX Dev.app/Contents/MacOS/dbx"));
        assert!(plist.contains("/tmp/dbx&amp;test"));
        assert!(plist.contains("<string>--secret-key-policy</string><string>managed</string>"));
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
        // A stale credential policy drains a running worker so it reopens storage
        // with the desktop's current policy, even while the UI lease is alive.
        assert_eq!(worker_loop_action(true, false, false, true, true), WorkerAction::ReloadPolicy);
        assert_eq!(worker_loop_action(false, true, true, true, true), WorkerAction::ReloadPolicy);
        assert_eq!(worker_loop_action(true, false, false, true, false), WorkerAction::Continue);
        // Disabled or lost UI lease wins over a concurrent policy change: the
        // worker must stop instead of reopening a scheduler for the new policy.
        assert_eq!(worker_loop_action(true, false, false, false, true), WorkerAction::Stop);
        assert_eq!(worker_loop_action(false, true, false, true, true), WorkerAction::Drain);
        assert_eq!(worker_loop_action(false, true, false, false, true), WorkerAction::Stop);
        assert_eq!(worker_loop_action(false, true, true, false, true), WorkerAction::ReloadPolicy);
        // After a policy drain, restarting is only allowed while the profile
        // still wants the worker (enabled, or UI lease alive for the UI worker).
        assert!(worker_restarts_after_reload(true, false, false, true));
        assert!(!worker_restarts_after_reload(true, false, false, false));
        assert!(worker_restarts_after_reload(false, true, true, true));
        assert!(!worker_restarts_after_reload(false, true, false, true));
        assert!(!worker_restarts_after_reload(false, true, false, false));
    }

    #[test]
    fn worker_loop_stop_conditions_take_precedence_over_policy_reloads() {
        // Stale policy and background disabled observed on the same tick: the
        // worker must drain and exit, not reopen a scheduler.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(true, false, false, false, true));
        assert!(state.exit);
        assert!(!state.reload);
        assert!(state.drain);
        assert!(!state.should_restart(true, false, true));

        // Reload requested, then background disabled while the drained job was
        // finishing: the later stop clears the reload, and the re-check before
        // reopening also blocks the restart.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(true, false, false, true, true));
        assert!(state.reload);
        assert!(state.drain);
        state.on_tick(worker_loop_action(true, false, false, false, false));
        assert!(!state.reload);
        assert!(state.exit);
        let mut reloading = WorkerLoopState::default();
        reloading.on_tick(worker_loop_action(true, false, false, true, true));
        assert!(!reloading.should_restart(true, false, false));

        // A stale UI worker whose desktop lease expired must drain the
        // scheduler task and exit instead of reloading for the new policy.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(false, true, false, true, true));
        assert_eq!((state.reload, state.exit), (false, false));
        assert!(state.drain, "a lost UI lease must cancel the drain token");
        assert!(!state.should_restart(true, false, true));
        // A healthy UI worker with an active lease reloads.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(false, true, true, true, true));
        assert!(state.reload);
        assert!(state.drain);
        assert!(state.should_restart(true, false, true));
        // A timed-out stop (worker not finished) must never start a second
        // scheduler, even when a reload was requested.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(true, false, false, true, true));
        assert!(!state.should_restart(false, false, true));
        // Ctrl+C/SIGTERM overrides a pending reload.
        assert!(!state.should_restart(true, true, true));
        // Disabled then re-enabled while the worker is still running: the
        // normal stop/continue decisions still apply.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(true, false, false, false, false));
        state.on_tick(worker_loop_action(true, false, false, true, false));
        assert!(state.exit);
        assert!(!state.should_restart(true, false, true));
        // A plain (non-policy) lease loss drains and does not reload or restart.
        let mut state = WorkerLoopState::default();
        state.on_tick(worker_loop_action(false, true, false, true, false));
        assert!(state.drain);
        assert!(!state.reload && !state.exit);
        assert!(!state.should_restart(true, false, true));
        // A drained scheduler task owns leadership until it observes the
        // cancelled drain token and drops its worker lock, so a replacement
        // scheduler cannot take over before the old session finishes.
    }

    #[test]
    fn policy_record_verification_blocks_new_jobs_until_the_record_is_repaired() {
        let directory = tempfile::tempdir().unwrap();
        let backups = directory.path().join("database-backups");
        std::fs::create_dir_all(&backups).unwrap();
        let record = crate::data_dir::worker_secret_key_policy_path(directory.path());

        // First launch, record written.
        ensure_policy_record(directory.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        assert_eq!(
            crate::data_dir::read_worker_secret_key_policy(directory.path()),
            Some(SecretKeyPolicy::ManagedDataDir)
        );
        // Profile relaunched as a CLI profile: the record is rewritten and verified.
        ensure_policy_record(directory.path(), SecretKeyPolicy::PlatformDefault).unwrap();
        assert_eq!(
            crate::data_dir::read_worker_secret_key_policy(directory.path()),
            Some(SecretKeyPolicy::PlatformDefault)
        );

        // A record path blocked by a directory fails the verification while the
        // rest of database-backups stays writable (queries and disabling work).
        std::fs::remove_file(&record).unwrap();
        std::fs::create_dir(&record).unwrap();
        let error = ensure_policy_record(directory.path(), SecretKeyPolicy::ManagedDataDir).unwrap_err();
        assert!(error.contains("credential policy record"), "{error}");
        assert!(std::fs::write(backups.join("other"), b"1").is_ok());

        // Repairing the path lets the next call retry and recover without restart.
        std::fs::remove_dir(&record).unwrap();
        ensure_policy_record(directory.path(), SecretKeyPolicy::ManagedDataDir).unwrap();
        assert_eq!(
            crate::data_dir::read_worker_secret_key_policy(directory.path()),
            Some(SecretKeyPolicy::ManagedDataDir)
        );

        // An unwritable backup directory is reported as well.
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let holder = std::fs::OpenOptions::new().read(true).share_mode(0).open(&record).unwrap();
            assert!(ensure_policy_record(directory.path(), SecretKeyPolicy::PlatformDefault).is_err());
            drop(holder);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let original = std::fs::metadata(&backups).unwrap().permissions();
            std::fs::set_permissions(&backups, std::fs::Permissions::from_mode(0o555)).unwrap();
            assert!(ensure_policy_record(directory.path(), SecretKeyPolicy::PlatformDefault).is_err());
            std::fs::set_permissions(&backups, original).unwrap();
        }
        ensure_policy_record(directory.path(), SecretKeyPolicy::PlatformDefault).unwrap();
    }

    #[test]
    fn only_job_creating_commands_require_a_verified_policy_record() {
        let parse = |value: serde_json::Value| serde_json::from_value::<BackupCommand>(value).unwrap();
        for value in [
            serde_json::json!({"action": "run", "request": {"scheduleId": null, "config": null, "displayName": null, "timeZone": null}}),
            serde_json::json!({"action": "migrate", "migration": {}}),
        ] {
            assert!(command_requires_policy_record(&parse(value)));
        }
        for value in [
            serde_json::json!({"action": "import", "files": []}),
            serde_json::json!({"action": "snapshot"}),
            serde_json::json!({"action": "cancel", "id": "run-1"}),
            serde_json::json!({"action": "deleteSchedule", "id": "daily"}),
            serde_json::json!({"action": "rename", "id": "run-1", "name": "x"}),
            serde_json::json!({"action": "deleteRuns", "ids": []}),
        ] {
            assert!(!command_requires_policy_record(&parse(value)));
        }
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
            secret_key_policy_arg: "platform",
            secret_key_policy: SecretKeyPolicy::PlatformDefault,
        };
        tokio::time::timeout(Duration::from_secs(2), backup.shutdown()).await.unwrap();
        backup.shutdown().await;
        assert!(stop.is_cancelled());
        assert!(backup.worker.lock().await.is_none());
        assert!(!lease.exists());
        assert!(marker(directory.path()).exists());
    }
}
