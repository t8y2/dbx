//! Explicit, one-shot desktop formatting. The webview cannot provide a
//! program path. Every run requires both a native picker and native consent.
mod process;

use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[tauri::command]
pub async fn format_sql_with_local_program(
    window: tauri::Window,
    sql: String,
    args: Vec<String>,
    timeout_ms: u64,
) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("invalid".into());
    }
    process::validate(&sql, &args, timeout_ms)?;
    let (send, receive) = tokio::sync::oneshot::channel();
    window.dialog().file().set_title("选择可信 SQL 格式化程序 / Choose a trusted SQL formatter").pick_file(
        move |file| {
            let _ = send.send(file);
        },
    );
    let Some(file) = receive.await.map_err(|_| "launch")? else { return Ok(None) };
    let selected = file.into_path().map_err(|_| "invalid")?;
    let path = selected.canonicalize().map_err(|_| "invalid")?;
    if !process::allowed_program(&path) {
        return Err("invalid".into());
    }
    let message = format!(
        "运行以下程序并通过标准输入传入 SQL？仅允许可信程序。\nRun this trusted program with SQL on stdin?\n\n{:?}\n{:?}\n\n{} bytes / {} ms",
        path, args, sql.len(),timeout_ms
    );
    let (send, receive) = tokio::sync::oneshot::channel();
    window.dialog().message(message).title("DBX · SQL").buttons(MessageDialogButtons::OkCancel).show(move |allowed| {
        let _ = send.send(allowed);
    });
    if !receive.await.map_err(|_| "launch")? {
        return Ok(None);
    }
    process::run(&path, &args, &sql, timeout_ms).await.map(Some)
}
