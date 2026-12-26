//! A recovery session is a second desktop process, never a relaxed gate on
//! the original profile. A small supervisor owns the directory so cleanup
//! runs after SQLite and WebView have exited, even if the first window quits.
use dbx_core::connection::AppState;
use std::{path::Path, process::Command, sync::Arc};
use tauri::State;

const SUPERVISOR: &str = "--dbx-temporary-workspace-supervisor";
const SESSION: &str = "--dbx-temporary-workspace";
const FAILED: &str = "TEMPORARY_WORKSPACE_FAILED";

fn requested(flag: &str) -> bool {
    let mut args = std::env::args_os().skip(1);
    args.next().is_some_and(|arg| arg == flag) && args.next().is_none()
}

pub(crate) fn active() -> bool {
    requested(SESSION)
}

fn fresh_profile(path: &Path) -> bool {
    path.is_absolute()
        && path.parent() == Some(std::env::temp_dir().as_path())
        && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("dbx-temporary-"))
        && path.symlink_metadata().is_ok_and(|metadata| metadata.is_dir())
        && path.read_dir().is_ok_and(|mut files| files.next().is_none())
}

fn session_command(executable: &Path, directory: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .arg(SESSION)
        .env("DBX_DATA_DIR", directory)
        .env_remove("DBX_SECRET_KEY_FILE")
        .env_remove("DBX_SECRET_KEY")
        .env("WEBVIEW2_USER_DATA_FOLDER", directory.join("webview"));
    command
}

fn with_temporary_profile(run: impl FnOnce(&Path) -> std::io::Result<()>) -> std::io::Result<()> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("dbx-temporary-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let directory = builder.tempdir()?;
    let result = run(directory.path());
    directory.close()?;
    result
}

fn supervise(directory: &Path) -> std::io::Result<()> {
    let status = session_command(&std::env::current_exe()?, directory).status()?;
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(FAILED))
    }
}

pub(crate) fn run_supervisor_if_requested() -> bool {
    // A child with a missing launch environment must never fall through to
    // the installed profile or open an existing database as a temporary one.
    if active()
        && (!std::env::var_os("DBX_DATA_DIR").is_some_and(|dir| fresh_profile(Path::new(&dir)))
            || std::env::var_os("DBX_SECRET_KEY").is_some()
            || std::env::var_os("DBX_SECRET_KEY_FILE").is_some())
    {
        std::process::exit(1);
    }
    if !requested(SUPERVISOR) {
        return false;
    }
    if with_temporary_profile(supervise).is_err() {
        std::process::exit(1);
    }
    true
}

#[tauri::command]
pub(crate) async fn open_temporary_workspace(
    state: State<'_, Arc<AppState>>,
    gate: State<'_, Arc<crate::migration_gate::MigrationGate>>,
) -> Result<(), String> {
    static LAUNCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _launch = LAUNCH.try_lock().map_err(|_| FAILED.to_string())?;
    if active() || gate.is_ready() {
        return Err(FAILED.into());
    }
    let status = state.storage.inspect_data_migration().await.map_err(|_| FAILED.to_string())?;
    if !status.key_recovery_required || status.needs_migration {
        return Err(FAILED.into());
    }
    tauri::async_runtime::spawn_blocking(|| {
        let result = std::env::current_exe().and_then(|exe| {
            Command::new(exe)
                .arg(SUPERVISOR)
                .env_remove("DBX_SECRET_KEY_FILE")
                .env_remove("DBX_SECRET_KEY")
                .env_remove("DBX_DATA_DIR")
                .status()
        });
        if result.is_ok_and(|status| status.success()) {
            Ok(())
        } else {
            Err(FAILED.to_string())
        }
    })
    .await
    .map_err(|_| FAILED.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporary_workspace_removes_only_its_own_profile_even_after_launch_errors() {
        let original = tempfile::tempdir().unwrap();
        let db = original.path().join("dbx.db");
        std::fs::write(&db, b"original").unwrap();
        for failed in [false, true] {
            let mut created = None;
            let result = with_temporary_profile(|path| {
                assert_ne!(path, original.path());
                assert!(fresh_profile(path));
                assert!(!fresh_profile(original.path()));
                assert!(!path.join("dbx.db").exists());
                created = Some(path.to_owned());
                std::fs::write(path.join("dbx.db"), b"temporary")?;
                assert!(!fresh_profile(path));
                if failed {
                    Err(std::io::Error::other(FAILED))
                } else {
                    Ok(())
                }
            });
            assert_eq!(result.is_err(), failed);
            assert!(!created.unwrap().exists());
            assert_eq!(std::fs::read(&db).unwrap(), b"original");
        }
    }

    #[test]
    fn temporary_workspace_uses_an_independent_directory_and_removes_key_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = session_command(Path::new("dbx"), dir.path());
        let env = cmd.get_envs().collect::<std::collections::HashMap<_, _>>();
        assert_eq!(env[std::ffi::OsStr::new("DBX_DATA_DIR")], Some(dir.path().as_os_str()));
        assert_eq!(env[std::ffi::OsStr::new("DBX_SECRET_KEY")], None);
        assert_eq!(env[std::ffi::OsStr::new("DBX_SECRET_KEY_FILE")], None);
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), [std::ffi::OsStr::new(SESSION)]);
    }
}
