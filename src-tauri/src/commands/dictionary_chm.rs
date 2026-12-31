//! Compile the existing self-contained dictionary without exposing a file
//! path to the webview. The save dialog still grants only the final path.
use std::{process::Stdio, time::Duration};
use tokio::{fs, process::Command};

const PROJECT: &str =
    "[OPTIONS]\r\nCompiled file=dictionary.chm\r\nDefault topic=index.html\r\nTitle=DBX\r\n[FILES]\r\nindex.html\r\n";

async fn compile(html: &str) -> Result<Vec<u8>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    fs::write(dir.path().join("index.html"), format!("\u{feff}{html}")).await.map_err(|e| e.to_string())?;
    fs::write(dir.path().join("dictionary.hhp"), PROJECT).await.map_err(|e| e.to_string())?;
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
    let status = match tokio::time::timeout(Duration::from_secs(120), compiler.wait()).await {
        Ok(status) => status.map_err(|error| error.to_string())?,
        Err(_) => {
            let _ = compiler.kill().await;
            return Err("CHM compilation timed out".into());
        }
    };
    if !status.success() {
        return Err(format!("chmcmd failed ({status})"));
    }
    let bytes = fs::read(dir.path().join("dictionary.chm")).await.map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"ITSF") {
        return Err("Invalid CHM output".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn compile_dictionary_chm(html: String) -> Result<tauri::ipc::Response, String> {
    compile(&html).await.map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    #[ignore = "requires Free Pascal chmcmd and chmls on PATH"]
    async fn compiles_unicode_dictionary_and_preserves_links() {
        let html = r##"<html><head><meta charset="utf-8"></head><body><a href="#t1">目录</a><h1 id="t1">订单</h1></body></html>"##;
        let archive = super::compile(html).await.unwrap();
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
        let contents = tokio::fs::read_to_string(temp.path().join("index.html")).await.unwrap();
        assert_eq!(contents.trim_start_matches('\u{feff}'), html);
    }
}
