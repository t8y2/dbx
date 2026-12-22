//! 渲染兜底与自诊断。
//!
//! 信创机器上常见两类白屏：显卡/EGL 路径不兼容（DMABUF、合成器），或者 WebKit 的
//! bwrap 沙箱起不来把 WebProcess 打死。WebKitGTK 没有 `--disable-gpu` 这种开关，
//! 对应的全是环境变量，而且必须在 WebKit 初始化前设置。
//!
//! 这里提供：显式开关（`--disable-gpu` / `--safe-mode`）、白屏自动检测后的记忆式
//! 兜底（下次启动自动走软件渲染）、以及一份可回收的诊断日志。

use std::io::Write;
use std::path::{Path, PathBuf};

/// 构建标识：由 CI 注入（`DBX_SHELL_BUILD=<release-tag>`），从日志/`--version` 就能确认用户跑的是哪一版。
pub const BUILD_TAG: &str = match option_env!("DBX_SHELL_BUILD") {
    Some(tag) => tag,
    None => "dev",
};

/// 软件渲染兜底要设的变量。用户自己设过的值优先（不覆盖）。
const SAFE_RENDER_ENV: &[(&str, &str)] = &[
    // 关掉 WebKit 的 DMABUF 渲染器：老显卡 / 虚拟机 / 远程桌面下最常见的白屏原因
    ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
    // 关掉加速合成，退回 CPU 合成
    ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
    // 强制 Mesa 软件光栅化，避开厂商 GL 驱动
    ("LIBGL_ALWAYS_SOFTWARE", "1"),
    // 无特权 user namespace 的系统（麒麟/UOS 常见）上 bwrap 起不来，WebProcess 会被打死。
    // 2.40+ 认 DISABLE_SANDBOX_THIS_IS_DANGEROUS，2.38（麒麟自带的 2.38.6）只认 FORCE_SANDBOX=0，两个都设。
    ("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "1"),
    ("WEBKIT_FORCE_SANDBOX", "0"),
];

fn marker_file(data_dir: &Path) -> PathBuf {
    data_dir.join("render-safe")
}

fn diagnostics_file(data_dir: &Path) -> PathBuf {
    data_dir.join("shell-diagnostics.log")
}

pub fn safe_render_requested_by_env() -> bool {
    std::env::var("DBX_SHELL_SAFE_RENDER")
        .map(|value| matches!(value.trim(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
}

pub fn safe_render_marker_present(data_dir: &Path) -> bool {
    marker_file(data_dir).is_file()
}

pub fn mark_safe_render(data_dir: &Path, reason: &str) {
    let _ = std::fs::create_dir_all(data_dir);
    let _ = std::fs::write(marker_file(data_dir), format!("{reason}\n"));
    log(data_dir, &format!("已记录软件渲染标记：{reason}"));
}

pub fn clear_safe_render_marker(data_dir: &Path) {
    let _ = std::fs::remove_file(marker_file(data_dir));
}

/// 必须在创建 WebView（乃至 GTK 初始化）之前调用。
pub fn apply_safe_render(data_dir: &Path, reason: &str) {
    let mut applied = Vec::new();
    for (key, value) in SAFE_RENDER_ENV {
        if std::env::var_os(key).is_none() {
            std::env::set_var(key, value);
            applied.push(*key);
        }
    }
    let summary = format!("启用软件渲染兜底（{reason}）：{}", applied.join(", "));
    eprintln!("[dbx-shell] {summary}");
    log(data_dir, &summary);
}

/// 记录一行诊断信息（追加写，最多保留 64KB）。
pub fn log(data_dir: &Path, message: &str) {
    let path = diagnostics_file(data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let trimmed = if path.metadata().map(|meta| meta.len() > 64 * 1024).unwrap_or(false) {
        std::fs::read_to_string(&path)
            .map(|existing| {
                let target = existing.len().saturating_sub(48 * 1024);
                let keep_from =
                    existing.char_indices().find(|(index, _)| *index >= target).map(|(index, _)| index).unwrap_or(0);
                existing[keep_from..].to_string()
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let line = format!("[{stamp}] {message}\n");
    let _ = std::fs::write(&path, format!("{trimmed}{line}"));
}

pub fn diagnostics_path(data_dir: &Path) -> PathBuf {
    diagnostics_file(data_dir)
}

/// 把当前渲染相关环境与平台信息写进诊断日志，方便用户回传。
pub fn record_environment(data_dir: &Path) {
    let mut parts = vec![
        format!("shell={}", env!("CARGO_PKG_VERSION")),
        format!("build={}", BUILD_TAG),
        format!("pid={}", std::process::id()),
    ];
    for key in [
        "XDG_SESSION_TYPE",
        "WAYLAND_DISPLAY",
        "DISPLAY",
        "GDK_BACKEND",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "WEBKIT_DISABLE_DMABUF_RENDERER",
        "LIBGL_ALWAYS_SOFTWARE",
        "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS",
        "DBX_SHELL_SAFE_RENDER",
    ] {
        if let Ok(value) = std::env::var(key) {
            parts.push(format!("{key}={value}"));
        }
    }
    if let Ok(release) = std::fs::read_to_string("/etc/os-release") {
        if let Some(pretty) = release.lines().find(|line| line.starts_with("PRETTY_NAME=")) {
            parts.push(format!("os={}", pretty.trim_start_matches("PRETTY_NAME=").trim_matches('"')));
        }
    }
    if let Ok(libc) = std::fs::read_to_string("/proc/self/maps") {
        if let Some(line) = libc.lines().find(|line| line.contains("libc.so")) {
            parts.push(format!("libc={}", line.split_whitespace().last().unwrap_or("?")));
        }
    }
    log(data_dir, &format!("启动环境 {}", parts.join(" | ")));
}

/// 写一份人可读的报告（含 WebKit 版本与最近一次探针结果），供用户/我们排障。
pub fn write_report(data_dir: &Path, probe: &str, webkit: Option<String>) {
    let report = format!(
        "DBX shell {}\nOS: {}\nWEBKIT: {}\nPROBE: {}\nDIAGNOSTICS: {}\n",
        env!("CARGO_PKG_VERSION"),
        std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|text| text
                .lines()
                .find(|line| line.starts_with("PRETTY_NAME="))
                .map(|line| line.trim_start_matches("PRETTY_NAME=").trim_matches('"').to_string()))
            .unwrap_or_else(|| "unknown".to_string()),
        webkit.unwrap_or_else(|| "unknown".to_string()),
        probe,
        diagnostics_path(data_dir).display(),
    );
    let path = data_dir.join("render-report.txt");
    let _ = std::fs::create_dir_all(data_dir);
    let mut file = match std::fs::File::create(&path) {
        Ok(file) => file,
        Err(error) => {
            eprintln!("[dbx-shell] 诊断报告写入失败: {error}");
            return;
        }
    };
    let _ = file.write_all(report.as_bytes());
    eprintln!("[dbx-shell] 渲染诊断报告：{}", path.display());
}

#[cfg(test)]
mod tests {
    use super::log;

    #[test]
    fn log_truncation_keeps_utf8_boundaries() {
        let dir = tempfile::tempdir().expect("temporary diagnostics directory");
        log(dir.path(), &"界".repeat(40_000));
        log(dir.path(), "tail");
        let bytes = std::fs::read(dir.path().join("shell-diagnostics.log")).expect("diagnostics log");
        let text = String::from_utf8(bytes).expect("diagnostics remain valid UTF-8");
        assert!(text.ends_with("tail\n"));
        assert!(text.len() <= 64 * 1024 + 32);
    }
}
