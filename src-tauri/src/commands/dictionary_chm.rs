//! Compile the existing self-contained dictionary without exposing a file
//! path to the webview. The save dialog still grants only the final path.
use std::{process::Stdio, time::Duration};
use tokio::{fs, process::Command};

fn project(title: &str) -> String {
    // The HHP project is an INI file. A multiline title must remain a single
    // value and must not be able to append another option or a file entry.
    let clean = title.replace(|c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'), " ");
    let title = if clean.trim().is_empty() { "DBX" } else { clean.trim() };
    format!("[OPTIONS]\r\nCompiled file=dictionary.chm\r\nDefault topic=index.html\r\nTitle={title}\r\n[FILES]\r\nindex.html\r\n")
}

async fn compile(html: &str, title: &str) -> Result<Vec<u8>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    fs::write(dir.path().join("index.html"), format!("\u{feff}{html}")).await.map_err(|e| e.to_string())?;
    fs::write(dir.path().join("dictionary.hhp"), project(title)).await.map_err(|e| e.to_string())?;
    // The CHM compiler consumes only the fixed file list. Do not auto-add
    // external resources based on text encountered in a database comment.
    let mut command = Command::new("chmcmd");
    command
        .current_dir(dir.path())
        .args(["--no-html-scan", "dictionary.hhp"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut compiler = command.spawn().map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "CHM export requires Free Pascal chmcmd on PATH.".to_owned(),
        _ => error.to_string(),
    })?;
    wait_for_compiler(&mut compiler, Duration::from_secs(120)).await?;
    let bytes = fs::read(dir.path().join("dictionary.chm")).await.map_err(|e| e.to_string())?;
    validate_output(bytes)
}

async fn wait_for_compiler(compiler: &mut tokio::process::Child, timeout: Duration) -> Result<(), String> {
    let status = match tokio::time::timeout(timeout, compiler.wait()).await {
        Ok(status) => status.map_err(|error| error.to_string())?,
        Err(_) => {
            let _ = compiler.kill().await;
            return Err("CHM compilation timed out".into());
        }
    };
    if !status.success() {
        return Err(format!("chmcmd failed ({status})"));
    }
    Ok(())
}

fn validate_output(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if !bytes.starts_with(b"ITSF") {
        return Err("Invalid CHM output".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn compile_dictionary_chm(html: String, title: String) -> Result<tauri::ipc::Response, String> {
    compile(&html, &title).await.map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    #[test]
    fn project_keeps_unicode_title_on_one_line_and_a_fixed_file_list() {
        let project = super::project(" 订单\r\n[FILES]\nother.htm\0\u{2028} ");
        let lines: Vec<_> = project.lines().collect();
        assert_eq!(
            lines,
            [
                "[OPTIONS]",
                "Compiled file=dictionary.chm",
                "Default topic=index.html",
                "Title=订单  [FILES] other.htm",
                "[FILES]",
                "index.html"
            ]
        );
        assert!(super::project(" \r\n").contains("Title=DBX\r\n"));
    }

    #[test]
    fn rejects_non_archive_output() {
        assert!(super::validate_output(Vec::new()).is_err());
        assert!(super::validate_output(b"<html>missing archive</html>".to_vec()).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_terminates_and_reaps_the_compiler() {
        let mut child = tokio::process::Command::new("sleep").arg("10").kill_on_drop(true).spawn().unwrap();
        let error = super::wait_for_compiler(&mut child, std::time::Duration::from_millis(10)).await.unwrap_err();
        assert_eq!(error, "CHM compilation timed out");
        assert!(child.try_wait().unwrap().is_some_and(|status| !status.success()));
    }

    #[tokio::test]
    #[ignore = "requires Free Pascal chmcmd and chmls on PATH"]
    async fn compiles_unicode_dictionary_and_preserves_links() {
        let html = r##"<html><head><meta charset="utf-8"></head><body><a href="#t1">目录</a><h1 id="t1">订单</h1></body></html>"##;
        let title = "订单 Catalog";
        let archive = super::compile(html, title).await.unwrap();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.chm");
        tokio::fs::write(&path, archive).await.unwrap();
        let status = tokio::process::Command::new("chmls")
            .current_dir(temp.path())
            .args(["extract", "test.chm", "/index.html", "index.html"])
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let metadata = tokio::process::Command::new("chmls")
            .current_dir(temp.path())
            .args(["extract", "test.chm", "/#SYSTEM", "system.bin"])
            .status()
            .await
            .unwrap();
        assert!(metadata.success());
        let system = tokio::fs::read(temp.path().join("system.bin")).await.unwrap();
        assert!(system.windows(title.len()).any(|w| w == title.as_bytes()));
        let contents = tokio::fs::read_to_string(temp.path().join("index.html")).await.unwrap();
        assert_eq!(contents.trim_start_matches('\u{feff}'), html);
    }
}
