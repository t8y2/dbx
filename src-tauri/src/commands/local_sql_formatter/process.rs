//! Bounded UTF-8 pipe transport for a locally selected SQL formatter.
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

const LIMIT: usize = 4 * 1024 * 1024;

pub(super) fn validate(sql: &str, args: &[String], timeout_ms: u64) -> Result<(), String> {
    if sql.trim().is_empty()
        || sql.len() > LIMIT
        || sql.contains('\0')
        || !(100..=30000).contains(&timeout_ms)
        || args.len() > 32
        || args.iter().map(String::len).sum::<usize>() > 1024
        || args
            .iter()
            .any(|a| a.chars().any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')))
    {
        return Err("invalid".into());
    }
    Ok(())
}

pub(super) fn allowed_program(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(windows)]
    if !path.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("exe")) {
        return false;
    }
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { return false };
    !matches!(
        stem.to_ascii_lowercase().as_str(),
        "cmd" | "powershell" | "pwsh" | "bash" | "dash" | "sh" | "zsh" | "fish" | "ksh" | "csh" | "tcsh"
    )
}

pub(super) async fn run(path: &Path, args: &[String], sql: &str, timeout_ms: u64) -> Result<String, String> {
    validate(sql, args, timeout_ms)?;
    if !allowed_program(path) {
        return Err("invalid".into());
    }
    let mut command = tokio::process::Command::new(path);
    command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    command.process_group(0);

    // Windows: the shared owner assigns the suspended launcher to a Job
    // before resuming it. Always close the whole Job, even on a clean exit.
    let mut child = dbx_platform::process::spawn_managed_child(&mut command).await.map_err(|_| "launch")?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let mut group = unix_group::Group::new(child.id().ok_or("launch")?)?;

    let task = async {
        let mut input = child.take_stdin().ok_or("launch")?;
        let stdout = child.take_stdout().ok_or("launch")?;
        let writer = async move {
            input.write_all(sql.as_bytes()).await.map_err(|_| "failure")?;
            drop(input);
            Ok::<(), &str>(())
        };
        let reader = async move {
            let mut output = Vec::new();
            stdout.take((LIMIT + 1) as u64).read_to_end(&mut output).await.map_err(|_| "failure")?;
            if output.len() > LIMIT {
                return Err("output");
            }
            Ok(output)
        };
        let waiter = async {
            loop {
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                let status = group.exit_success()?;
                #[cfg(not(any(target_os = "linux", target_os = "macos")))]
                let status = child.try_wait().map_err(|_| "failure")?.map(|status| status.success());
                if let Some(success) = status {
                    return if success { Ok(()) } else { Err("failure") };
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let (_, output, _) = tokio::try_join!(writer, reader, waiter)?;
        let text = String::from_utf8(output).map_err(|_| "output")?;
        if text.trim().is_empty() || text.contains('\0') {
            return Err("output");
        }
        Ok(text)
    };
    // Keep ownership outside the timeout. Dropping the pipe futures does
    // not imply that either the launcher or its descendants stopped.
    let result = tokio::time::timeout(Duration::from_millis(timeout_ms), task).await.unwrap_or(Err("timeout"));
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let stopped = group.stop();
    child.terminate().await.map_err(|_| "failure")?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    stopped?;
    result.map_err(str::to_owned)
}

/// Own the private group only while the launcher's PID is reserved. A child
/// that explicitly detaches into another process group/session is outside the
/// Unix boundary. The launcher is reaped by ManagedChild after signalling.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix_group {
    use std::io;

    pub(super) struct Group(Option<libc::pid_t>);

    impl Group {
        pub(super) fn new(pid: u32) -> Result<Self, &'static str> {
            let pid = libc::pid_t::try_from(pid).map_err(|_| "launch")?;
            if pid <= 1 {
                return Err("launch");
            }
            Ok(Self(Some(pid)))
        }

        pub(super) fn exit_success(&mut self) -> Result<Option<bool>, &'static str> {
            let pid = self.0.ok_or("failure")?;
            // WNOWAIT keeps the leader waitable even if it exits before a
            // worker closes stdout. Reaping now could recycle the group ID.
            // SAFETY: info is a writable, zero-initialized siginfo_t. Only
            // read child-status fields when waitid reports this exact PID.
            unsafe {
                let mut info: libc::siginfo_t = std::mem::zeroed();
                if libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                ) == -1
                {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        return Ok(None);
                    }
                    if err.raw_os_error() == Some(libc::ECHILD) {
                        self.0 = None;
                    }
                    return Err("failure");
                }
                if info.si_pid() != pid {
                    return Ok(None);
                }
                Ok(Some(info.si_code == libc::CLD_EXITED && info.si_status() == 0))
            }
        }

        pub(super) fn stop(&mut self) -> Result<(), &'static str> {
            let Some(pid) = self.0.take() else {
                return Ok(());
            };
            // SAFETY: the positive ID is the unreaped group leader created
            // with process_group(0). Never signal the caller's own group.
            if unsafe { libc::killpg(pid, libc::SIGKILL) } == -1
                && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
            {
                return Err("failure");
            }
            Ok(())
        }
    }

    impl Drop for Group {
        fn drop(&mut self) {
            // Also covers cancellation of the command future. This guard
            // was declared after ManagedChild so it drops first.
            let _ = self.stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_arguments_and_input() {
        assert!(validate("x", &[], 2000).is_ok());
        assert!(validate("x", &["bad\narg".into()], 2000).is_err());
        assert!(validate("x", &[], 30001).is_err());
        assert!(validate(&"x".repeat(LIMIT + 1), &[], 2000).is_err());
        assert!(!allowed_program(Path::new("formatter")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pipes_utf8_without_shell_expansion() {
        let sql = "select '中文', '$HOME';\n";
        assert_eq!(run(Path::new("/bin/cat"), &[], sql, 2000).await.unwrap(), sql);
        assert!(!allowed_program(Path::new("/bin/sh")));
        assert_eq!(run(Path::new("/usr/bin/false"), &[], sql, 2000).await.unwrap_err(), "failure");
        assert!(run(Path::new("/usr/bin/true"), &[], sql, 2000).await.is_err());
        assert_eq!(run(Path::new("/bin/sleep"), &["3".into()], sql, 200).await.unwrap_err(), "timeout");
    }

    // Use the test binary as a launcher and a worker so the same regression
    // exercises both Windows Job ownership and Unix process groups.
    fn fixture_args() -> Vec<String> {
        let module = module_path!().split_once("::").unwrap().1;
        vec![
            "--exact".into(),
            format!("{module}::formatter_fixture"),
            "--nocapture".into(),
            "--skip=__dbx_fixture_only".into(),
        ]
    }

    #[test]
    fn formatter_fixture() {
        use std::{env, fs, thread};
        const WORKER: &str = "DBX_TEST_FORMATTER_WORKER_DIR";
        if let Some(directory) = env::var_os(WORKER) {
            let dir = Path::new(&directory);
            fs::write(dir.join("ready"), b"ready").unwrap();
            for _ in 0..800 {
                if dir.join("probe").exists() {
                    fs::write(dir.join("leak"), b"worker survived cleanup").unwrap();
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            return;
        }
        if !env::args().any(|arg| arg == "--skip=__dbx_fixture_only") {
            return;
        }
        let input = std::io::read_to_string(std::io::stdin()).unwrap();
        let Some((mode, path)) = input.split_once('\n') else { return };
        let dir = Path::new(path);
        let mut worker = std::process::Command::new(env::current_exe().unwrap());
        worker.args(fixture_args()).env(WORKER, dir).stdin(Stdio::null());
        if mode == "success" {
            worker.stdout(Stdio::null());
        }
        let mut worker = worker.spawn().unwrap();
        for _ in 0..500 {
            if dir.join("ready").exists() {
                // A timeout also needs to stop a worker that inherited stdout
                // after its launcher exited successfully.
                match mode {
                    "failure" => std::process::exit(2),
                    "oversize" => {
                        use std::io::Write;
                        let _ = std::io::stdout().write_all(&vec![b'x'; LIMIT + 1]);
                        let _ = worker.wait();
                    }
                    _ => std::process::exit(0),
                }
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let _ = worker.kill();
        let _ = worker.wait();
        panic!("worker did not start");
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn reclaims_workers_on_every_formatter_exit() {
        for (mode, expected) in [
            ("timeout", Some("timeout")),
            ("failure", Some("failure")),
            ("oversize", Some("output")),
            ("success", None),
            ("cancel", None),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let sql = format!("{mode}\n{}", dir.path().display());
            let executable = std::env::current_exe().unwrap();
            let args = fixture_args();
            if mode == "cancel" {
                let task = tokio::spawn(async move { run(&executable, &args, &sql, 5000).await });
                tokio::time::timeout(Duration::from_secs(4), async {
                    while !dir.path().join("ready").exists() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
                task.abort();
                assert!(task.await.unwrap_err().is_cancelled());
            } else {
                let result = run(&executable, &args, &sql, if mode == "timeout" { 1400 } else { 5000 }).await;
                assert_eq!(result.as_ref().err().map(String::as_str), expected, "{mode}");
            }
            assert!(dir.path().join("ready").exists(), "{mode} never started");
            std::fs::write(dir.path().join("probe"), b"check").unwrap();
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(!dir.path().join("leak").exists(), "worker still running after {mode}");
        }
    }
}
