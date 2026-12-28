//! 本地 PTY 支持：给“需要本地 shell”的插件（或终端类插件）提供会话。
//!
//! 通过 `portable-pty` 起 `bash`/自定义命令，读写走 WebKit 消息桥：
//! 前端 `__DBX_SHELL__.pty*` → 壳 `pty|create|write|resize|close` → 数据回调
//! `window.__DBX_PTY_DATA__(id, base64)`。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};

pub struct PtySession {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
}

pub type Registry = Arc<Mutex<HashMap<String, PtySession>>>;

pub fn registry() -> Registry {
    Arc::new(Mutex::new(HashMap::new()))
}

/// 创建会话；输出通过 `tx` 回到 GTK 主线程（WebView 不能跨线程用）。
pub fn spawn(
    registry: Registry,
    id: String,
    command: Option<String>,
    cols: u16,
    rows: u16,
    tx: std::sync::mpsc::Sender<(String, String)>,
) -> Result<(), String> {
    let pty_system = native_pty_system();
    let size = PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 };
    let pair = pty_system.openpty(size).map_err(|error| format!("openpty 失败: {error}"))?;

    let shell = command.unwrap_or_else(|| std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()));
    let mut builder = CommandBuilder::new(shell);
    builder.env("TERM", "xterm-256color");

    let mut child = pair.slave.spawn_command(builder).map_err(|error| format!("启动 shell 失败: {error}"))?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|error| format!("读取 PTY 失败: {error}"))?;
    let writer = pair.master.take_writer().map_err(|error| format!("写入 PTY 失败: {error}"))?;

    {
        let mut guard = registry.lock().map_err(|_| "PTY 注册表被占用".to_string())?;
        guard.insert(id.clone(), PtySession { writer, master: pair.master });
    }

    let session_id = id.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    use base64::Engine as _;
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buffer[..read]);
                    if tx.send((session_id.clone(), encoded)).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = child.wait();
    });

    Ok(())
}

pub fn write(registry: Registry, id: &str, data: &str) -> Result<(), String> {
    let mut guard = registry.lock().map_err(|_| "PTY 注册表被占用".to_string())?;
    let session = guard.get_mut(id).ok_or_else(|| format!("会话不存在: {id}"))?;
    session.writer.write_all(data.as_bytes()).map_err(|error| format!("写入失败: {error}"))?;
    session.writer.flush().map_err(|error| format!("刷新失败: {error}"))
}

pub fn resize(registry: Registry, id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let guard = registry.lock().map_err(|_| "PTY 注册表被占用".to_string())?;
    let session = guard.get(id).ok_or_else(|| format!("会话不存在: {id}"))?;
    session
        .master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 })
        .map_err(|error| format!("调整大小失败: {error}"))
}

pub fn close(registry: Registry, id: &str) {
    if let Ok(mut guard) = registry.lock() {
        guard.remove(id);
    }
}
