//! 后端（静态 musl `dbx-web-bin`）的生命周期管理。
//!
//! 设计约束：麒麟 V10 / UOS 的 WebKitGTK 只到 4.0，外壳只负责窗口与进程管理，
//! 所有数据库能力都在 `dbx-web-bin` 里。后端必须
//!   * 只监听回环（`DBX_BIND_ADDR=127.0.0.1`），
//!   * 用一次性随机口令启动并立即换出会话 cookie，
//!   * 固定端口优先，保证 WebView 源稳定（localStorage 按源隔离），
//!   * 退出时整组回收，避免残留 driver agent 进程。

use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 桌面外壳专用端口段。
///
/// 绝不能再用 4224：那是 dbx-web 的默认端口，用户已有的 web 部署几乎都占着它，
/// 外壳去抢会造成「装了桌面端把 web 服务挤掉」的端口冲突。
/// 端口会持久化到数据目录（`shell-port`），保证 WebView 的源稳定（localStorage 按源隔离）。
const DESKTOP_PORT_RANGE: std::ops::RangeInclusive<u16> = 47100..=47199;
const PORT_STATE_FILE: &str = "shell-port";
const LOG_TAIL_LINES: usize = 200;
const READY_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Debug)]
pub struct Paths {
    pub package_root: PathBuf,
    pub backend_bin: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
    pub icon: Option<PathBuf>,
}

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key).map(PathBuf::from)
}

/// 解析安装布局：`$PKG/{bin/dbx-desktop,libexec/dbx-web-bin,share/dbx/dist}`。
/// 每个组件都可用环境变量覆盖，便于开发期直接指向 `target/` 产物。
pub fn resolve_paths() -> Result<Paths, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身可执行文件: {e}"))?;
    let package_root = exe.parent().and_then(Path::parent).map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));

    let backend_bin = env_path("DBX_WEB_BIN").unwrap_or_else(|| package_root.join("libexec/dbx-web-bin"));
    if !backend_bin.is_file() {
        return Err(format!(
            "找不到后端运行时 {}；请确认安装目录完整，或用 DBX_WEB_BIN 指定 dbx-web-bin",
            backend_bin.display()
        ));
    }

    let static_dir = env_path("DBX_STATIC_DIR").or_else(|| {
        let bundled = package_root.join("share/dbx/dist");
        bundled.join("index.html").is_file().then_some(bundled)
    });

    let data_dir = env_path("DBX_DATA_DIR").unwrap_or_else(default_data_dir);
    let icon = package_root.join("share/icons/dbx.png");
    let icon = icon.is_file().then_some(icon);

    Ok(Paths { package_root, backend_bin, static_dir, data_dir, icon })
}

fn default_data_dir() -> PathBuf {
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("com.dbx.desktop/data")
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    match File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)) {
        Ok(()) => {}
        Err(_) => {
            // /dev/urandom 不可用时退化为时间 + pid 混合（仅本机回环使用）。
            let seed = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0)
                ^ u64::from(std::process::id());
            for (index, slot) in buf.iter_mut().enumerate() {
                *slot = (seed >> ((index % 8) * 8)) as u8 ^ (index as u8).wrapping_mul(31);
            }
        }
    }
    buf.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub struct Backend {
    child: Option<Child>,
    pub port: u16,
    pub password: String,
    pub session_cookie: Option<String>,
    log: Arc<Mutex<VecDeque<String>>>,
}

impl Backend {
    /// 启动后端：优先固定端口，被占用则退到临时端口（此时 WebView 源会变，配置缓存可能重置）。
    pub fn start(paths: &Paths, verbose: bool) -> Result<Self, String> {
        std::fs::create_dir_all(&paths.data_dir)
            .map_err(|e| format!("无法创建数据目录 {}: {e}", paths.data_dir.display()))?;

        let password = random_hex(16);
        let mut last_error = String::new();
        let mut candidates: Vec<u16> = Vec::new();

        if let Some(explicit) = std::env::var("DBX_PORT").ok().and_then(|value| value.parse::<u16>().ok()) {
            candidates.push(explicit);
        } else if let Some(remembered) = read_persisted_port(&paths.data_dir) {
            // 用上次成功过的端口，保住 WebView 的源（localStorage 里的主题/布局）。
            if port_is_free(remembered) {
                candidates.push(remembered);
            }
        }
        candidates.extend(DESKTOP_PORT_RANGE.filter(|port| port_is_free(*port)));
        // 兜底：全被占用时交给内核分配一个临时端口（源会变，配置缓存可能重置）。
        candidates.push(0);

        for port in candidates {
            match Self::spawn_on(paths, port, &password, verbose) {
                Ok(mut backend) => match backend.login() {
                    // 端口就绪但口令被拒 = 该端口上跑着别的 dbx 实例，换下一个端口。
                    Ok(()) => {
                        write_persisted_port(&paths.data_dir, backend.port);
                        return Ok(backend);
                    }
                    Err(error) => {
                        last_error = error;
                        backend.shutdown();
                    }
                },
                Err(error) => last_error = error,
            }
        }
        Err(format!("后端启动失败：{last_error}"))
    }

    fn spawn_on(paths: &Paths, requested_port: u16, password: &str, verbose: bool) -> Result<Self, String> {
        let port = if requested_port == 0 { pick_ephemeral_port()? } else { requested_port };

        let mut command = Command::new(&paths.backend_bin);
        command
            .env("DBX_DATA_DIR", &paths.data_dir)
            .env("DBX_PORT", port.to_string())
            .env("DBX_BIND_ADDR", "127.0.0.1")
            .env("DBX_KYLIN_DESKTOP", "1")
            .env("DBX_PASSWORD", password)
            // 壳内口令是一次性随机值，禁止界面「查看密码」，避免把本地后端暴露给浏览器
            .env("DBX_DISABLE_PASSWORD_VIEWER", "1")
            .env("no_proxy", "127.0.0.1,localhost,::1")
            .env("NO_PROXY", "127.0.0.1,localhost,::1")
            .env_remove("DBX_DISABLE_PASSWORD")
            .env("HOME", std::env::var_os("HOME").unwrap_or_default())
            // 不设 current_dir：std 会为此引用 glibc 2.29 的 addchdir_np，
            // 数据目录已由 DBX_DATA_DIR 显式传入。
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(Stdio::null());
        if let Some(static_dir) = &paths.static_dir {
            command.env("DBX_STATIC_DIR", static_dir);
        }
        // 独立进程组：退出时 killpg 连带回收 driver agent。
        let parent = std::process::id() as libc::pid_t;
        unsafe {
            command.pre_exec(move || {
                // Normal quit drains the process group below. Also stop the
                // private backend when the GTK host itself crashes.
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                }
                libc::setpgid(0, 0);
                Ok(())
            });
        }

        let mut child = command.spawn().map_err(|e| format!("无法执行 {}: {e}", paths.backend_bin.display()))?;
        let log = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, log.clone(), verbose);
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, log.clone(), verbose);
        }

        let mut backend =
            Backend { child: Some(child), port, password: password.to_string(), session_cookie: None, log };

        match backend.wait_ready() {
            Ok(()) => Ok(backend),
            Err(error) => {
                let tail = backend.log_tail(20);
                backend.shutdown();
                Err(format!("{error}\n后端日志尾部:\n{tail}"))
            }
        }
    }

    fn probe(&mut self) -> bool {
        let client = match reqwest::blocking::Client::builder().timeout(Duration::from_secs(2)).build() {
            Ok(client) => client,
            Err(_) => return false,
        };
        matches!(client.get(self.url("/api/auth/check")).send(), Ok(response) if response.status().is_success())
    }

    fn wait_ready(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + READY_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(child) = self.child.as_mut() {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return Err("后端进程已退出".to_string());
                }
            }
            if self.probe() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        Err(format!("后端 {}s 内未就绪", READY_TIMEOUT.as_secs()))
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{}", self.port, path)
    }

    /// 用一次性口令换会话 cookie，供 WebView 预置后免密进入。
    pub fn login(&mut self) -> Result<(), String> {
        self.session_cookie = Some(login_once(self.port, &self.password)?);
        Ok(())
    }

    pub fn cookie_parts(&self) -> Option<(String, String)> {
        let cookie = self.session_cookie.as_deref()?;
        let (name, value) = cookie.split_once('=')?;
        Some((name.to_string(), value.to_string()))
    }

    pub fn log_tail(&self, lines: usize) -> String {
        let guard = match self.log.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let start = guard.len().saturating_sub(lines);
        guard.iter().skip(start).cloned().collect::<Vec<_>>().join("\n")
    }

    pub fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let pid = child.id() as i32;
            unsafe {
                libc::kill(-pid, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(80)),
                    _ => {
                        unsafe {
                            libc::kill(-pid, libc::SIGKILL);
                        }
                        let _ = child.wait();
                        break;
                    }
                }
            }
        }
    }
}

/// 用一次性口令登录并校验会话，返回 `dbx_session=...`。
///
/// 抽成自由函数是为了给外壳的「登录页兜底」复用：会话失效（后端重启、用户点了
/// 退出登录、长时间空闲被清）后，外壳可以自己重新登录再刷新，不会停在登录页。
pub fn login_once(port: u16, password: &str) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))?;

    let response = client
        .post(format!("http://127.0.0.1:{port}/api/auth/login"))
        .json(&serde_json::json!({ "password": password }))
        .send()
        .map_err(|e| format!("登录请求失败: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().unwrap_or_default();
        return Err(format!("登录被拒绝（HTTP {status}）：{}", body.chars().take(200).collect::<String>()));
    }

    let cookie = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find_map(|value| value.split(';').next().map(str::trim))
        .filter(|value| value.starts_with("dbx_session="))
        .map(str::to_string)
        .ok_or_else(|| "登录成功但响应里没有 dbx_session cookie".to_string())?;

    let (name, value) = cookie.split_once('=').ok_or_else(|| format!("cookie 格式异常: {cookie}"))?;
    let check = client
        .get(format!("http://127.0.0.1:{port}/api/auth/check"))
        .header(reqwest::header::COOKIE, format!("{name}={value}"))
        .send()
        .map_err(|e| format!("会话校验请求失败: {e}"))?;
    let payload: serde_json::Value = check.json().map_err(|e| format!("会话校验响应无法解析: {e}"))?;
    if payload.get("authenticated").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err(format!("会话未生效：{payload}"));
    }

    Ok(format!("{name}={value}"))
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_log_reader<R: Read + Send + 'static>(stream: R, log: Arc<Mutex<VecDeque<String>>>, verbose: bool) {
    std::thread::spawn(move || {
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            if verbose {
                eprintln!("[dbx-web] {line}");
            }
            let mut guard = match log.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if guard.len() == LOG_TAIL_LINES {
                guard.pop_front();
            }
            guard.push_back(line);
        }
    });
}

fn port_state_file(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join(PORT_STATE_FILE)
}

fn read_persisted_port(data_dir: &std::path::Path) -> Option<u16> {
    let raw = std::fs::read_to_string(port_state_file(data_dir)).ok()?;
    let port = raw.trim().parse::<u16>().ok()?;
    (port >= 1024).then_some(port)
}

fn write_persisted_port(data_dir: &std::path::Path, port: u16) {
    if let Err(error) = std::fs::write(port_state_file(data_dir), format!("{port}\n")) {
        eprintln!("[dbx-shell] 端口记忆写入失败（不影响运行）: {error}");
    }
}

fn port_is_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn pick_ephemeral_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法分配回环端口: {e}"))?;
    listener.local_addr().map(|addr| addr.port()).map_err(|e| format!("无法读取回环端口: {e}"))
}
