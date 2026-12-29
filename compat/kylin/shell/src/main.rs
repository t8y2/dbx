//! dbx 桌面外壳：把静态 musl `dbx-web` 运行时装进 GTK3 + WebKitGTK 4.0 窗口。
//!
//! 目标环境是 glibc 2.31 / WebKitGTK 4.0 的国产信创桌面（银河麒麟 V10 SP1、
//! 统信 UOS 20）。Tauri 2 在这类系统上不可用（绑定 webkit2gtk-4.1 + soup3），
//! 所以桌面壳与后端运行时在这里被拆开：后端是零 glibc 依赖的静态二进制，
//! 外壳只链接系统自带的 GTK3 / WebKitGTK 4.0。

mod apt_info;
mod backend;
mod deb_update;
mod pty;
mod render;
mod tray;
mod update_bridge;
// 见 compat_shim.rs：去掉 glibc 2.29 唯一符号依赖
mod compat_shim;
mod file_bridge;
mod sql_files;
mod ui;
mod workspace;

use std::io::Write;
use std::os::unix::io::AsRawFd;
use std::path::PathBuf;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--install-verified-update") {
        if let Err(error) = deb_update::install_verified() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    // Kylin GTK dereferences a missing XDG_CURRENT_DESKTOP in its file chooser.
    if std::env::var_os("XDG_CURRENT_DESKTOP").is_none() {
        std::env::set_var("XDG_CURRENT_DESKTOP", "");
    }
    let code = real_main();
    if update_bridge::restart_requested() {
        use std::os::unix::process::CommandExt;
        let error = std::process::Command::new(deb_update::EXE).exec();
        eprintln!("重启失败: {error}");
        std::process::exit(1);
    }
    std::process::exit(code);
}

fn print_help() {
    println!(
        "DBX 桌面外壳（麒麟 V10 / UOS 兼容版）\n\
         \n\
         用法: dbx-desktop [选项]\n\
         \n\
         选项:\n\
           --smoke-test            仅启动后端、登录并校验会话后退出（CI 用）\n\
           --ui-smoke <目录>        真渲染探针，报告写入 <目录>/ui-smoke-report.json
           --hold <秒>             探针完成后保持窗口存活，便于外部抓屏
           --disable-gpu           软件渲染兜底（关 DMABUF/合成器/强制 llvmpipe），白屏时用
           --safe-mode             同 --disable-gpu\n\
           --verbose, -v           把后端日志透传到 stderr\n\
           --version, -V           打印版本\n\
           --help, -h              打印本帮助\n\
         \n\
         环境变量:\n\
           DBX_WEB_BIN             覆盖 libexec/dbx-web-bin 路径\n\
           DBX_STATIC_DIR          覆盖前端产物目录\n\
           DBX_DATA_DIR            覆盖数据目录（默认 $XDG_DATA_HOME/com.dbx.desktop/data）\n\
           DBX_PORT                指定后端端口（默认桌面专用段 47100..47199，并记住上次端口）
                                   —— 刻意避开 dbx-web 默认的 4224，避免与已有 web 部署抢端口\n\
           DBX_SHELL_VERBOSE=1     等于 --verbose
           DBX_SHELL_SAFE_RENDER=1 等于 --disable-gpu"
    );
}

/// 取得单实例锁；返回 None 表示已有实例在运行。
fn acquire_instance_lock(data_dir: &std::path::Path) -> Option<std::fs::File> {
    std::fs::create_dir_all(data_dir).ok()?;
    let path = data_dir.join("shell-instance.lock");
    let file = std::fs::OpenOptions::new().create(true).write(true).truncate(false).open(&path).ok()?;
    unsafe {
        if libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 {
            Some(file)
        } else {
            None
        }
    }
}

/// 命令行参数 → 打开目标：`dbx://` 深链原样透传，文件路径则读好内容。
pub fn open_target_from_arg(raw: &str) -> Option<serde_json::Value> {
    if raw.starts_with("dbx://") {
        return Some(serde_json::json!({ "kind": "url", "url": raw }));
    }
    read_file_target(raw)
}

/// 把命令行里的文件路径读成前端可直接打开的目标（大小上限 64MB，非 UTF-8 用有损替换）。
fn read_file_target(raw: &str) -> Option<serde_json::Value> {
    const MAX_BYTES: u64 = 64 * 1024 * 1024;
    let path = PathBuf::from(raw);
    if !path.is_file() {
        return None;
    }
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() > MAX_BYTES {
        // 不静默丢弃：交给前端提示用户（否则“双击没反应”）
        eprintln!("[dbx-shell] 文件过大，跳过: {}（{} 字节）", path.display(), metadata.len());
        let name = path.file_name().map(|value| value.to_string_lossy().to_string()).unwrap_or_default();
        return Some(serde_json::json!({
            "kind": "too-large",
            "path": path.display().to_string(),
            "name": name,
            "limitMb": MAX_BYTES / (1024 * 1024),
        }));
    }
    let bytes = std::fs::read(&path).ok()?;
    let content = String::from_utf8_lossy(&bytes).to_string();
    let name = path.file_name().map(|value| value.to_string_lossy().to_string()).unwrap_or_default();
    Some(serde_json::json!({
        "kind": "file",
        "path": path.display().to_string(),
        "name": name,
        "content": content,
    }))
}

fn real_main() -> i32 {
    let mut smoke_backend = false;
    let mut smoke_ui: Option<PathBuf> = None;
    let mut hold_seconds: u32 = 0;
    // 待打开的目标：.sql/.db 文件（壳读好内容）与 dbx:// 深链
    let mut open_targets: Vec<serde_json::Value> = Vec::new();
    let mut new_window_url: Option<String> = None;
    let mut notify_test = false;
    let mut clipboard_test = false;
    let mut plugin_debug = false;
    let mut pty_test = false;
    let mut force_safe_render = false;
    let mut verbose = std::env::var_os("DBX_SHELL_VERBOSE").is_some();

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--smoke-test" => smoke_backend = true,
            "--ui-smoke" => {
                smoke_ui = Some(PathBuf::from(args.next().unwrap_or_else(|| "ui-smoke".to_string())));
                smoke_backend = false;
            }
            "--disable-gpu" | "--safe-mode" => force_safe_render = true,
            "--hold" => {
                hold_seconds = args.next().and_then(|value| value.parse().ok()).unwrap_or(0);
            }
            "--verbose" | "-v" => verbose = true,
            "--help" | "-h" => {
                print_help();
                return 0;
            }
            "--version" | "-V" => {
                println!("DBX {}", render::BUILD_TAG);
                return 0;
            }
            "--pty-test" => {
                pty_test = true;
            }
            "--plugin-debug" => {
                plugin_debug = true;
            }
            "--clipboard-test" => {
                clipboard_test = true;
            }
            "--notify-test" => {
                notify_test = true;
            }
            other if other.starts_with("--new-window=") => {
                new_window_url = Some(other.trim_start_matches("--new-window=").to_string());
            }
            other => {
                if let Some(target) = open_target_from_arg(&other) {
                    open_targets.push(target);
                } else {
                    eprintln!("[dbx-shell] 忽略参数: {other}");
                }
            }
        }
    }

    let paths = match backend::resolve_paths() {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("[dbx-shell] {error}");
            return 1;
        }
    };

    // 渲染兜底必须在创建 WebView 之前确定（WebKit 只读一次这些变量）。
    render::record_environment(&paths.data_dir);
    let marker_present = render::safe_render_marker_present(&paths.data_dir);
    if force_safe_render || marker_present || render::safe_render_requested_by_env() {
        let reason = if force_safe_render {
            "命令行 --disable-gpu/--safe-mode"
        } else if marker_present {
            "上次启动检测到白屏，沿用软件渲染"
        } else {
            "DBX_SHELL_SAFE_RENDER=1"
        };
        render::apply_safe_render(&paths.data_dir, reason);
    }

    // 单实例：用文件锁判定（不依赖 D-Bus 会话总线）。已有实例时把参数写进队列并退出，
    // 绝不另起一个后端 —— 早期版本正是这里漏判，导致第二个实例又起了一套 dbx-web。
    let queue_dir = paths.data_dir.join("open-queue");
    if let Some(lock_file) = acquire_instance_lock(&paths.data_dir) {
        std::mem::forget(lock_file);
        let _ = std::fs::create_dir_all(&queue_dir);
    } else {
        let _ = std::fs::create_dir_all(&queue_dir);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let mut payload = open_targets.clone();
        if payload.is_empty() {
            payload.push(serde_json::json!({ "kind": "activate" }));
        }
        let path = queue_dir.join(format!("{stamp}-{}.json", std::process::id()));
        match std::fs::File::create(&path)
            .and_then(|mut file| file.write_all(serde_json::to_string(&payload)?.as_bytes()))
        {
            Ok(()) => eprintln!("[dbx-shell] 已有实例在运行，已把 {} 个请求转交", payload.len()),
            Err(error) => {
                eprintln!("[dbx-shell] 转交请求失败: {error}");
                return 1;
            }
        }
        return 0;
    }

    let started = std::time::Instant::now();
    let mut backend = match backend::Backend::start(&paths, verbose) {
        Ok(backend) => backend,
        Err(error) => {
            eprintln!("[dbx-shell] {error}");
            return 1;
        }
    };
    let startup_ms = started.elapsed().as_millis();

    if smoke_backend {
        let report = serde_json::json!({
            "ok": true,
            "port": backend.port,
            "startupMs": startup_ms,
            "dataDir": paths.data_dir.to_string_lossy(),
            "backendBin": paths.backend_bin.to_string_lossy(),
            "staticDir": paths.static_dir.as_ref().map(|dir| dir.to_string_lossy().to_string()),
            "sessionCookie": backend.session_cookie.is_some(),
            "shellVersion": env!("CARGO_PKG_VERSION"),
        });
        println!("{report:#}");
        backend.shutdown();
        return 0;
    }

    render::log(
        &paths.data_dir,
        &format!("后端就绪 port={} 用时={}ms 数据目录={}", backend.port, startup_ms, paths.data_dir.display()),
    );
    eprintln!(
        "[dbx-shell] 后端就绪 http://127.0.0.1:{}（{} ms），数据目录 {}",
        backend.port,
        startup_ms,
        paths.data_dir.display()
    );

    ui::run(
        paths.icon.clone(),
        backend,
        smoke_ui,
        hold_seconds,
        paths.data_dir.clone(),
        open_targets,
        new_window_url,
        notify_test,
        clipboard_test,
        plugin_debug,
        pty_test,
    )
}
