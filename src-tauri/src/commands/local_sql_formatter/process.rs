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
    let mut child = tokio::process::Command::new(path)
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "launch".to_owned())?;
    let mut input = child.stdin.take().ok_or("launch")?;
    let stdout = child.stdout.take().ok_or("launch")?;
    let task = async {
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
            let status = child.wait().await.map_err(|_| "failure")?;
            if status.success() {
                Ok(())
            } else {
                Err("failure")
            }
        };
        let (_, output, _) = tokio::try_join!(writer, reader, waiter)?;
        let text = String::from_utf8(output).map_err(|_| "output")?;
        if text.trim().is_empty() || text.contains('\0') {
            return Err("output");
        }
        Ok(text)
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), task)
        .await
        .map_err(|_| "timeout".to_owned())?
        .map_err(str::to_owned)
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
}
