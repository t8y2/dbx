//! No-op startup recovery for non-Windows, non-test builds. Only the fatal
//! data-directory error path has real behavior: release builds have no
//! startup-recovery dialogs, so a bad `--data-dir` or unusable profile must
//! still leave a persistent, user-visible trace.

#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::io::IsTerminal;
use std::io::Write;
use std::path::PathBuf;

const STARTUP_LOG_FILE: &str = "startup.log";
const STARTUP_LOG_DIR_ENV: &str = "DBX_STARTUP_LOG_DIR";
/// Matches the tauri bundle identifier; `startup_recovery.rs` hard-codes the
/// same directory name for the Windows startup log.
const APP_DATA_DIR_NAME: &str = "com.dbx.app";

pub(crate) fn initialize() {}

pub(crate) fn record(_message: impl AsRef<str>) {}

pub(crate) fn mark_frontend_ready(_main_window_visible: bool) {}

pub(crate) fn record_run_event() {}

pub(crate) fn run_profile_pre_tauri_hooks() {}

pub(crate) fn report_window_visibility_probe(_main_window_visible: bool) {}

pub(crate) fn probe_main_window_visible<R: tauri::Runtime>(_app: &tauri::AppHandle<R>) -> bool {
    false
}

pub(crate) fn start_watchdog<R: tauri::Runtime>(_app: &tauri::AppHandle<R>) {}

#[allow(dead_code)]
pub(crate) fn handle_missing_webview2_runtime() {}

#[allow(dead_code)]
pub(crate) fn handle_damaged_webview2_runtime(_runtime_version: Option<&str>) {}

/// Fatal pre-window input error (a malformed `--data-dir` or an unusable data
/// directory). `log_reason` is persisted path-class only; `dialog_message`
/// may include the path the user passed and is only shown locally.
pub(crate) fn report_fatal_startup_error(log_reason: &str, dialog_message: &str) {
    eprintln!("[STARTUP] {log_reason}");
    eprintln!("{dialog_message}");
    append_startup_failure_log(log_reason);
    // Launched from a desktop launcher there is no terminal to read stderr;
    // best-effort native alert so the failure is not silent (issue #17539).
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if !std::io::stderr().is_terminal() {
        show_gui_alert(dialog_message);
    }
}

fn append_startup_failure_log(log_reason: &str) {
    let dir = std::env::var_os(STARTUP_LOG_DIR_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::data_dir().map(|dir| dir.join(APP_DATA_DIR_NAME)));
    let Some(dir) = dir else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(STARTUP_LOG_FILE)) else {
        return;
    };
    let _ = writeln!(file, "[{}] {log_reason}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f"));
}

#[cfg(target_os = "macos")]
fn show_gui_alert(message: &str) {
    // The message is passed as argv (no shell); only AppleScript string-literal
    // metacharacters need escaping.
    let escaped = message.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n");
    let script = format!("display alert \"DBX\" message \"{escaped}\"");
    let _ = std::process::Command::new("osascript").arg("-e").arg(script).status();
}

#[cfg(target_os = "linux")]
fn show_gui_alert(message: &str) {
    let attempts: [(&str, &[&str]); 3] = [
        ("zenity", &["--error", "--title", "DBX", "--text", message]),
        ("kdialog", &["--title", "DBX", "--error", message]),
        ("xmessage", &["-center", message]),
    ];
    for (program, args) in attempts {
        match std::process::Command::new(program).args(args).status() {
            // Exit code 1 is zenity/kdialog's "user dismissed the dialog":
            // the alert was already shown, so do not pop up a second helper.
            // A spawn error or other failure means this helper is unusable,
            // so fall through to the next one (stderr above remains last resort).
            Ok(status) if status.success() || status.code() == Some(1) => return,
            Ok(_) | Err(_) => continue,
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[allow(dead_code)]
fn show_gui_alert(_message: &str) {}
