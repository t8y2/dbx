//! GTK3 + WebKitGTK 4.0 窗口层。
//!
//! 只做四件事：预置会话 cookie、加载回环地址、把外链交给系统浏览器、把下载
//! 交给 GTK 文件对话框。`--ui-smoke` 的真渲染探针结果通过 `document.title`
//! 回传（不依赖 javascriptcore 绑定），由 CI 检查 JSON 报告。

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gio::prelude::*;
use glib::Cast;
use gtk::prelude::*;
use webkit2gtk::{
    CookieManager, CookieManagerExt, DownloadExt, NavigationPolicyDecision, NavigationPolicyDecisionExt,
    NetworkProxyMode, PolicyDecisionExt, PolicyDecisionType, SettingsExt as WebkitSettingsExt, URIRequestExt,
    UserContentInjectedFrames, UserContentManagerExt, UserScript, UserScriptInjectionTime, WebContext, WebContextExt,
    WebContextExtManual, WebView, WebViewExt,
};

use crate::backend::Backend;

/// 渲染探针（ES5，兼容 JSC 2.38）。结果写进 `document.title` 供外壳读取。
const PROBE_JS: &str = r#"(function () {
  try {
    var state = window.__dbxSmoke || { errors: [], rejections: [] };
    var root = document.getElementById('app') || document.body || document.documentElement;
    document.title = JSON.stringify({
      url: String(location.href),
      readyState: String(document.readyState || ''),
      elements: document.getElementsByTagName('*').length,
      appChildren: root ? root.getElementsByTagName('*').length : 0,
      passwordInputs: document.querySelectorAll('input[type=password]').length,
      errors: (state.errors || []).slice(0, 5),
      rejections: (state.rejections || []).slice(0, 5)
    });
  } catch (error) {
    document.title = JSON.stringify({ fatal: String(error) });
  }
})();"#;

/// 轻量错误收集器：页面加载完成后注入，捕获首屏之后的运行时错误。
const ERROR_COLLECTOR_JS: &str = r#"(function () {
  if (window.__dbxSmoke) { return; }
  window.__dbxSmoke = { errors: [], rejections: [] };
  window.addEventListener('error', function (event) {
    try {
      var target = event && event.target;
      var detail = (event && event.message) || (target && target.tagName) || (event && event.type) || 'error';
      window.__dbxSmoke.errors.push(String(detail));
    } catch (ignored) {}
  }, true);
  window.addEventListener('unhandledrejection', function (event) {
    try { window.__dbxSmoke.rejections.push(String(event.reason)); } catch (ignored) {}
  });
})();"#;

#[derive(Clone)]
struct LaunchInfo {
    port: u16,
    cookie: Option<(String, String)>,
    icon: Option<PathBuf>,
    /// 一次性口令：会话失效（用户点了退出登录 / 后端重启）时用来兜底重新登录。
    password: String,
    /// 是否画自绘标题栏（DBX_SHELL_TITLEBAR=1 时才画，默认 0 标题栏）。
    titlebar: bool,
    /// 是否保留系统标题栏。默认关闭：与 Tauri 版一致（lib.rs 对 linux 强制
    /// set_decorations(false)），否则会出现用户看到的「多余窗口外框」。
    decorated: bool,
}

fn local_port(uri: &str) -> Option<u16> {
    let authority = uri.strip_prefix("http://")?.split(['/', '?', '#']).next()?;
    let (host, port) = authority.rsplit_once(':')?;
    (host == "127.0.0.1").then(|| port.parse().ok()).flatten()
}

fn is_local_uri(uri: &str, port: u16) -> bool {
    local_port(uri) == Some(port)
}

fn is_local_blob_uri(uri: &str, port: u16) -> bool {
    uri.strip_prefix("blob:").is_some_and(|uri| is_local_uri(uri, port))
}

/// 注入到每个文档最前面的外壳桥：窗口按钮与拖拽转成 WebKit 消息，由 GTK 执行。
/// 官方 Tauri 版在 Linux 上就是「无系统标题栏 + 前端自绘按钮」，这里等价实现。
const SHELL_BRIDGE_JS: &str = r#"(function (origin, token) {
  if (location.origin !== origin || location.protocol !== "http:" || window !== window.top) return;
  if (window.__DBX_SHELL__) { return; }
  function post(message) {
    try { window.webkit.messageHandlers.dbxShell.postMessage(token + "|" + message); } catch (ignored) {}
  }
  var dragOrigin = null;
  window.__DBX_SHELL__ = {
    isShell: true,
    minimize: function () { post("minimize"); },
    toggleMaximize: function () { post("maximize"); },
    close: function () { post("close"); },
    closeUnavailable: function () { post("close-unavailable"); },
    finishClose: function (action) { post("finish-close|" + action); },
    setZoom: function (scale) { post("zoom|" + scale); },
    // JSON keeps clipboard contents intact when either value contains pipes,
    // newlines, quotes, or non-ASCII text. The Rust side validates the page
    // origin before accepting this privileged message.
    setClipboard: function (text, html) {
      post("clip-json|" + JSON.stringify({ text: String(text), html: String(html || "") }));
    },
    notify: function (title, body) { post("notify|" + String(title) + "|" + String(body)); },
    openWindow: function (label, url) { post("open-window:" + String(label) + "|" + String(url)); },
    closeWindow: function (label) { post("close-window:" + String(label)); },
    focusWindow: function (label) { post("focus-window:" + String(label)); },
    ptyCreate: function (id, cols, rows, command) { post("pty-create|" + String(id) + "|" + String(cols) + "|" + String(rows) + "|" + String(command || "")); },
    ptyWrite: function (id, data) { post("pty-write|" + String(id) + "|" + String(data)); },
    ptyResize: function (id, cols, rows) { post("pty-resize|" + String(id) + "|" + String(cols) + "|" + String(rows)); },
    ptyClose: function (id) { post("pty-close|" + String(id)); },
    moveWindow: function (x, y) { post("move:" + Math.round(x) + ":" + Math.round(y)); },
    resize: function (direction) {
      var pointer = window.__dbxPointer || { x: 0, y: 0 };
      post("resize:" + String(direction) + ":" + pointer.x + ":" + pointer.y);
    },
  };
  if (window.__DBX_PLUGIN_DEBUG__) {
    function report(kind, text) {
      try { post("log|" + kind + "|" + location.href.slice(0, 120) + "|" + String(text).slice(0, 400)); } catch (ignored) {}
    }
    window.addEventListener("error", function (event) {
      report("error", (event && event.message) || (event && event.target && event.target.src) || "unknown");
    }, true);
    window.addEventListener("unhandledrejection", function (event) {
      var reason = event && event.reason;
      report("rejection", (reason && (reason.stack || reason.message)) || reason);
    });
    ["error", "warn"].forEach(function (level) {
      var original = console[level] ? console[level].bind(console) : function () {};
      console[level] = function () {
        try {
          var text = Array.prototype.map.call(arguments, function (arg) {
            try { return typeof arg === "string" ? arg : JSON.stringify(arg); } catch (e) { return String(arg); }
          }).join(" ");
          report("console." + level, text);
        } catch (ignored) {}
        original.apply(null, arguments);
      };
    });
    if (window.fetch) {
      var originalFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        var url = typeof input === "string" ? input : (input && input.url) || "";
        return originalFetch(input, init).then(function (response) {
          if (!response.ok) { report("fetch", url + " -> " + response.status); }
          return response;
        }, function (error) {
          report("fetch-failed", url + " -> " + (error && error.message));
          throw error;
        });
      };
    }
  }
  document.addEventListener("mouseup", function () { dragOrigin = null; }, true);
  document.addEventListener(
    "mousedown",
    function (event) {
      if (event.button !== 0) { return; }
      try { window.__dbxPointer = { x: Math.round(event.screenX), y: Math.round(event.screenY) }; } catch (ignored) {}
      var target = event.target;
      if (!target || !target.closest) { return; }
      // 工具栏整体是 drag region，按钮/输入框都在里面：命中交互元素时必须放行，
      // 否则 begin_move_drag 抢走指针，点击事件永远到不了按钮。
      if (target.closest("button, a, input, select, textarea, label, summary, [role=\"button\"], [role=\"menuitem\"], [data-slot=\"button\"]")) { return; }
      var region = target.closest("[data-tauri-drag-region]");
      if (!region) { return; }
      // 不要立刻开始拖动：GTK 一旦 begin_move_drag 就抢走指针，
      // 单击/双击（最大化/还原）永远收不到第二次点击。改成移动超过阈值才拖。
      dragOrigin = { x: event.screenX, y: event.screenY };
    },
    true,
  );
  document.addEventListener(
    "mousemove",
    function (event) {
      if (!dragOrigin) { return; }
      var dx = event.screenX - dragOrigin.x;
      var dy = event.screenY - dragOrigin.y;
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) { return; }
      var origin = dragOrigin;
      dragOrigin = null;
      post("drag:" + Math.round(origin.x) + ":" + Math.round(origin.y));
    },
    true,
  );
})"#;

const TITLEBAR_CSS: &str = "#dbx-titlebar { background-color: #12161f; }
#dbx-titlebar button {
  min-width: 34px; min-height: 24px; padding: 0 6px;
  background: transparent; border: none; box-shadow: none;
  color: #c8d0e0; font-size: 13px;
}
#dbx-titlebar button:hover { background-color: rgba(255,255,255,0.10); }
#dbx-titlebar button#dbx-close:hover { background-color: #c0392b; color: #ffffff; }";

pub fn run(
    icon: Option<PathBuf>,
    backend: Backend,
    smoke_out: Option<PathBuf>,
    hold_seconds: u32,
    data_dir: PathBuf,
    open_targets: Vec<serde_json::Value>,
    new_window_url: Option<String>,
    notify_test: bool,
    clipboard_test: bool,
    plugin_debug: bool,
    pty_test: bool,
) -> i32 {
    // 待打开目标：启动参数 + 二次启动转发进来的。页面已就绪就立刻派发，否则排队。
    let sink = TargetSink::new(open_targets);
    let plugin_debug_js = if plugin_debug { Some("window.__DBX_PLUGIN_DEBUG__ = true;".to_string()) } else { None };
    let windows: Rc<RefCell<std::collections::HashMap<String, gtk::ApplicationWindow>>> =
        Rc::new(RefCell::new(std::collections::HashMap::new()));
    // 默认既不要系统标题栏，也不要自绘条：窗口控件由前端渲染（与官方 Tauri 版一致）。
    // 需要排障时可用 DBX_SHELL_TITLEBAR=1 换回自绘条，或 DBX_SHELL_DECORATED=1 换回系统标题栏。
    let decorated = std::env::var("DBX_SHELL_DECORATED").map(|value| value == "1").unwrap_or(false);
    let titlebar = std::env::var("DBX_SHELL_TITLEBAR").map(|value| value == "1").unwrap_or(false);
    let launch = LaunchInfo {
        port: backend.port,
        cookie: backend.cookie_parts(),
        icon,
        password: backend.password.clone(),
        titlebar,
        decorated,
    };

    let app = gtk::Application::new(Some("com.dbx.desktop"), gio::ApplicationFlags::HANDLES_COMMAND_LINE);
    let (tray_tx, tray_rx) = std::sync::mpsc::channel::<crate::tray::TrayCommand>();
    let tray_rx = Rc::new(RefCell::new(tray_rx));
    {
        let sink = sink.clone();
        app.connect_command_line(move |app, command_line| {
            for arg in command_line.arguments().iter().skip(1) {
                let arg = arg.to_string_lossy().to_string();
                if let Some(target) = crate::open_target_from_arg(&arg) {
                    sink.push(target);
                }
            }
            app.activate();
            0
        });
    }
    let backend_state = Rc::new(RefCell::new(Some(backend)));
    let smoke_state = Rc::new(RefCell::new(smoke_out));
    let launch_state = Rc::new(launch);
    let smoke_result: Rc<RefCell<Option<bool>>> = Rc::new(RefCell::new(None));
    let data_dir = Rc::new(data_dir);

    {
        let smoke_state = smoke_state.clone();
        let launch_state = launch_state.clone();
        let smoke_result_for_ui = smoke_result.clone();
        let windows_for_activate = windows.clone();
        app.connect_activate(move |app| {
            let windows = windows_for_activate.clone();
            let new_window_url = new_window_url.clone();
            if let Some(window) = app.windows().first() {
                crate::render::log(&data_dir, "已有实例在运行：激活现有窗口（本次进程不生效任何参数）");
                eprintln!("[dbx-shell] 已有实例在运行，已激活现有窗口");
                window.present();
                return;
            }
            crate::render::log(&data_dir, &format!("创建主窗口 pid={}", std::process::id()));
            let launch = launch_state.clone();
            let smoke = smoke_state.borrow_mut().take();
            let watchdog = smoke.is_none();
            let tray_available = Rc::new(std::cell::Cell::new(false));
            let (window, webview) = build_window(
                app,
                tray_available.clone(),
                &launch,
                data_dir.clone(),
                watchdog,
                sink.clone(),
                windows.clone(),
                new_window_url.clone(),
                plugin_debug_js.clone(),
            );
            if pty_test {
                let registry = crate::pty::registry();
                let sink_log = data_dir.clone();
                let (tx, rx) = std::sync::mpsc::channel::<(String, String)>();
                {
                    let sink_log = sink_log.clone();
                    glib::timeout_add_local(std::time::Duration::from_millis(60), move || loop {
                        match rx.try_recv() {
                            Ok((_, data)) => {
                                use base64::Engine as _;
                                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&data) {
                                    let text = String::from_utf8_lossy(&bytes);
                                    eprintln!("[dbx-shell] PTY 输出: {text:?}");
                                    crate::render::log(&sink_log, &format!("PTY 输出: {text:?}"));
                                }
                            }
                            Err(std::sync::mpsc::TryRecvError::Empty) => return glib::Continue(true),
                            Err(std::sync::mpsc::TryRecvError::Disconnected) => return glib::Continue(false),
                        }
                    });
                }
                match crate::pty::spawn(registry.clone(), "selftest".to_string(), None, 80, 24, tx) {
                    Ok(()) => {
                        std::thread::sleep(std::time::Duration::from_millis(600));
                        let _ = crate::pty::write(registry.clone(), "selftest", "echo PTY_OK\n");
                        std::thread::sleep(std::time::Duration::from_millis(900));
                        let _ = crate::pty::write(registry, "selftest", "exit\n");
                    }
                    Err(error) => eprintln!("[dbx-shell] PTY 自检失败: {error}"),
                }
            }
            if clipboard_test {
                clipboard_self_test(&data_dir);
            }
            if notify_test {
                let notification = gio::Notification::new("DBX 通知自检");
                notification.set_body(Some("如果你看到这条通知，说明系统通知通道可用。"));
                notification.set_icon(&gio::ThemedIcon::new("dbx"));
                app.send_notification(Some("dbx-notify-test"), &notification);
                crate::render::log(&data_dir, "系统通知自检已发送");
                eprintln!("[dbx-shell] 系统通知自检已发送");
            }
            windows.borrow_mut().insert("main".to_string(), window.clone());
            window.show_all();

            match smoke {
                Some(out_dir) => {
                    attach_ui_smoke(&webview, &out_dir, hold_seconds, smoke_result_for_ui.clone(), app.clone())
                }
                None => {
                    window.connect_delete_event(
                        glib::clone!(@weak webview => @default-return glib::signal::Inhibit(true), move |window, _| {
                            crate::workspace::request_close(window, &webview, false);
                            glib::signal::Inhibit(true)
                        }),
                    );
                }
            }

            // 托盘：启动服务 + 在主循环里消费命令
            crate::tray::spawn(launch.icon.as_deref(), tray_tx.clone());
            {
                let window = window.clone();
                let webview = webview.clone();
                let tray_rx = tray_rx.clone();
                glib::timeout_add_local(std::time::Duration::from_millis(300), move || {
                    let mut received = Vec::new();
                    if let Ok(rx) = tray_rx.try_borrow() {
                        while let Ok(command) = rx.try_recv() {
                            received.push(command);
                        }
                    }
                    for command in received {
                        match command {
                            crate::tray::TrayCommand::Show => window.present(),
                            crate::tray::TrayCommand::Available(available) => {
                                if !available && tray_available.get() && !window.is_visible() {
                                    window.present();
                                }
                                tray_available.set(available);
                            }
                            crate::tray::TrayCommand::Quit => crate::workspace::request_close(&window, &webview, true),
                        }
                    }
                    glib::Continue(true)
                });
            }

            webview.load_uri(&format!("http://127.0.0.1:{}/", launch.port));
        });
    }

    let state_for_shutdown = backend_state.clone();
    app.connect_shutdown(move |app| {
        // The close guards and draft flush have finished. Unmap every
        // window before waiting for the private backend to release resources.
        for window in app.windows() {
            window.hide();
        }
        if let Some(display) = gtk::gdk::Display::default() {
            display.flush();
        }
        if let Ok(mut guard) = state_for_shutdown.try_borrow_mut() {
            if let Some(mut backend) = guard.take() {
                backend.shutdown();
            }
        }
    });

    // 不要把外壳自己的参数交给 GApplication：它会把未知选项当错误退出。
    let exit_code = app.run_with_args(&["dbx-desktop"]);
    if let Ok(mut guard) = backend_state.try_borrow_mut() {
        if let Some(mut backend) = guard.take() {
            backend.shutdown();
        }
    }
    let smoke_outcome = smoke_result.borrow().to_owned();
    match smoke_outcome {
        Some(true) => 0,
        Some(false) => 1,
        None => exit_code,
    }
}

pub(crate) fn bridge_token() -> String {
    use std::io::Read;
    let mut bytes = [0; 16];
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).expect("无法初始化桌面通道");
    format!("{:032x}", u128::from_le_bytes(bytes))
}

// WebKitGTK exposes registered handlers to subframes too. Only the trusted
// top document receives this per-view capability in its script closure.
fn add_shell_scripts(manager: &webkit2gtk::UserContentManager, port: u16) -> String {
    let token = bridge_token();
    let bridge = format!("{SHELL_BRIDGE_JS}('http://127.0.0.1:{port}', '{token}');");
    // Both the main and detached views need the loaded libraries, independent of APT metadata.
    // SAFETY: glibc returns a static NUL-terminated version string. WebKit's
    // parameterless getters return the loaded library's version components.
    let glibc = unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) }.to_string_lossy();
    let webkit = unsafe {
        use webkit2gtk::ffi;
        format!(
            "{}.{}.{}",
            ffi::webkit_get_major_version(),
            ffi::webkit_get_minor_version(),
            ffi::webkit_get_micro_version()
        )
    };
    let info = serde_json::json!({
        "runtime": "desktop",
        "osName": linux_release_pretty(),
        "arch": std::env::consts::ARCH,
        "build": crate::render::BUILD_TAG,
        "kylin": {
            "glibc": glibc,
            "gtk": format!("{}.{}.{}", gtk::major_version(), gtk::minor_version(), gtk::micro_version()),
            "webkit": webkit,
        }
    });
    let info_js = format!("if (location.origin === 'http://127.0.0.1:{port}') window.__DBX_SHELL_INFO__ = {info};");
    for source in [include_str!("terminal_compat.js"), bridge.as_str(), info_js.as_str()] {
        manager.add_script(&UserScript::new(
            source,
            UserContentInjectedFrames::TopFrame,
            UserScriptInjectionTime::Start,
            &[],
            &[],
        ));
    }
    format!("{token}|")
}

fn restrict_navigation(webview: &WebView, bridge_port: u16) {
    webview.connect_decide_policy(move |_, decision, decision_type| {
        if decision_type != PolicyDecisionType::NavigationAction {
            return false;
        }
        let Some(navigation) = decision.downcast_ref::<NavigationPolicyDecision>() else {
            return false;
        };
        let Some(action) = navigation.navigation_action() else {
            return false;
        };
        let Some(uri) = action.request().and_then(|request| request.uri()) else {
            return false;
        };
        // DBX exports use same-origin object URLs. WebKit owns the bytes
        // and must handle the anchor's download attribute in this view.
        if is_local_uri(&uri, bridge_port)
            || is_local_blob_uri(&uri, bridge_port)
            || matches!(uri.as_str(), "about:blank" | "about:srcdoc")
        {
            return false;
        }
        if uri.starts_with("http://") || uri.starts_with("https://") {
            if let Err(error) = gtk::show_uri_on_window(None::<&gtk::Window>, &uri, gtk::current_event_time()) {
                eprintln!("[dbx-shell] 无法用系统浏览器打开 {uri}: {error}");
            }
        }
        decision.ignore();
        true
    });
}

fn build_window(
    app: &gtk::Application,
    tray_available: Rc<std::cell::Cell<bool>>,
    launch: &LaunchInfo,
    data_dir: Rc<PathBuf>,
    watchdog: bool,
    sink: Rc<TargetSink>,
    windows: Rc<RefCell<std::collections::HashMap<String, gtk::ApplicationWindow>>>,
    new_window_url: Option<String>,
    plugin_debug_js: Option<String>,
) -> (gtk::ApplicationWindow, WebView) {
    let context = WebContext::new();
    // 桌面环境常配了系统代理（UOS/麒麟自带），WebKit 默认会用代理去连本地后端，
    // 结果就是窗口出来了但页面永远加载不出来（白屏）。这里显式禁用。
    context.set_network_proxy_settings(NetworkProxyMode::NoProxy, None);
    crate::render::log(&data_dir, "WebKit 代理模式：NoProxy（忽略系统代理）");

    let cookie_manager = context.cookie_manager();
    if let (Some((name, value)), Some(manager)) = (&launch.cookie, &cookie_manager) {
        inject_cookie(manager, name, value);
    }

    let window = gtk::ApplicationWindow::new(app);
    window.set_title(&format!("DBX · {}", crate::render::BUILD_TAG));
    window.set_default_size(1400, 880);
    window.set_size_request(960, 620);

    let webview = WebView::with_context(&context);
    if let Some(ucm) = webview.user_content_manager() {
        ucm.register_script_message_handler("dbxShell");
        crate::file_bridge::install(&ucm, &window, &webview, launch.port, (*data_dir).clone());
        if let Some(debug_js) = plugin_debug_js.as_deref() {
            ucm.add_script(&UserScript::new(
                debug_js,
                UserContentInjectedFrames::TopFrame,
                UserScriptInjectionTime::Start,
                &[],
                &[],
            ));
        }
        let prefix = add_shell_scripts(&ucm, launch.port);
        let window_for_bridge = window.clone();
        let app_for_bridge = app.clone();
        let context_for_bridge = context.clone();
        let view_for_bridge = webview.clone();
        let bridge_port = launch.port;
        let pty_registry = crate::pty::registry();
        crate::update_bridge::install(&ucm, &webview, app, launch.port, windows.clone(), pty_registry.clone());
        let data_dir_for_bridge = data_dir.clone();
        let registry_for_bridge = windows.clone();
        ucm.connect_script_message_received(Some("dbxShell"), move |_, result| {
            if !view_for_bridge.uri().is_some_and(|uri| is_local_uri(&uri, bridge_port)) {
                return;
            }
            // JSC 的 Value 用 Display 取字符串（to_str 在 ValueExt trait 里，且未被 re-export）
            let message = result.js_value().map(|value| format!("{value}")).unwrap_or_default();
            let Some(message) = message.strip_prefix(&prefix) else { return };
            let kind = message.split([':', '|']).next().unwrap_or("").to_string();
            if !kind.is_empty() {
                eprintln!("[dbx-shell] 桥消息: {kind}");
            }
            match message {
                "minimize" => window_for_bridge.iconify(),
                other if other.starts_with("pty-create|") => {
                    let parts: Vec<&str> = other["pty-create|".len()..].splitn(4, '|').collect();
                    let id = parts.first().copied().unwrap_or_default().to_string();
                    let cols = parts.get(1).and_then(|v| v.parse::<u16>().ok()).unwrap_or(80);
                    let rows = parts.get(2).and_then(|v| v.parse::<u16>().ok()).unwrap_or(24);
                    let command = parts.get(3).map(|v| v.to_string()).filter(|v| !v.is_empty());
                    let (tx, rx) = std::sync::mpsc::channel::<(String, String)>();
                    let view_for_pty = view_for_bridge.clone();
                    glib::timeout_add_local(std::time::Duration::from_millis(40), move || loop {
                        match rx.try_recv() {
                            Ok((session, data)) => {
                                if !view_for_pty.uri().is_some_and(|uri| is_local_uri(&uri, bridge_port)) {
                                    continue;
                                }
                                let script = format!(
                                    "window.__DBX_PTY_DATA__?.({}, {});",
                                    serde_json::json!(session),
                                    serde_json::json!(data)
                                );
                                view_for_pty.run_javascript(&script, None::<&gio::Cancellable>, |_| {});
                            }
                            Err(std::sync::mpsc::TryRecvError::Empty) => return glib::Continue(true),
                            Err(std::sync::mpsc::TryRecvError::Disconnected) => return glib::Continue(false),
                        }
                    });
                    let registry = pty_registry.clone();
                    let result = crate::pty::spawn(registry, id.clone(), command, cols, rows, tx);
                    match result {
                        Ok(()) => eprintln!("[dbx-shell] PTY 会话已创建: {id}"),
                        Err(error) => eprintln!("[dbx-shell] PTY 创建失败: {error}"),
                    }
                }
                other if other.starts_with("pty-write|") => {
                    let rest = other.trim_start_matches("pty-write|");
                    if let Some((id, data)) = rest.split_once('|') {
                        if let Err(error) = crate::pty::write(pty_registry.clone(), id, data) {
                            eprintln!("[dbx-shell] PTY 写入失败: {error}");
                        }
                    }
                }
                other if other.starts_with("pty-resize|") => {
                    let parts: Vec<&str> = other.trim_start_matches("pty-resize|").split('|').collect();
                    if let (Some(id), Some(cols), Some(rows)) = (parts.first(), parts.get(1), parts.get(2)) {
                        let _ = crate::pty::resize(
                            pty_registry.clone(),
                            id,
                            cols.parse::<u16>().unwrap_or(80),
                            rows.parse::<u16>().unwrap_or(24),
                        );
                    }
                }
                other if other.starts_with("pty-close|") => {
                    let id = other.trim_start_matches("pty-close|");
                    crate::pty::close(pty_registry.clone(), id);
                }
                other if other.starts_with("log|") => {
                    let rest = other.trim_start_matches("log|");
                    eprintln!("[dbx-shell][plugin-debug] {rest}");
                    crate::render::log(&data_dir_for_bridge, &format!("plugin-debug {rest}"));
                }
                other if other.starts_with("clip-json|") => {
                    if let Some((text, html)) = parse_clipboard_message(other) {
                        set_clipboard(&text, &html, &data_dir_for_bridge);
                    }
                }
                other if other.starts_with("notify|") => {
                    let rest = other.trim_start_matches("notify|");
                    let (title, body) = match rest.split_once('|') {
                        Some(parts) => parts,
                        None => (rest, ""),
                    };
                    let notification = gio::Notification::new(title);
                    notification.set_body(Some(body));
                    notification.set_icon(&gio::ThemedIcon::new("dbx"));
                    app_for_bridge.send_notification(None, &notification);
                    crate::render::log(&data_dir_for_bridge, &format!("系统通知：{title} / {body}"));
                }
                other if other.starts_with("open-window:") => {
                    let rest = other.trim_start_matches("open-window:");
                    let (label, url) = match rest.split_once('|') {
                        Some(parts) => parts,
                        None => return,
                    };
                    open_secondary_window(
                        app_for_bridge.upcast_ref(),
                        &context_for_bridge,
                        bridge_port,
                        label,
                        url,
                        registry_for_bridge.clone(),
                    );
                }
                other if other.starts_with("close-window:") => {
                    let label = other.trim_start_matches("close-window:");
                    if let Some(window) = registry_for_bridge.borrow().get(label) {
                        window.close();
                    }
                }
                other if other.starts_with("focus-window:") => {
                    let label = other.trim_start_matches("focus-window:");
                    if let Some(window) = registry_for_bridge.borrow().get(label) {
                        window.present();
                    }
                }
                "maximize" => {
                    if window_for_bridge.is_maximized() {
                        window_for_bridge.unmaximize();
                    } else {
                        window_for_bridge.maximize();
                    }
                }
                "close" => crate::workspace::request_close(&window_for_bridge, &view_for_bridge, false),
                "close-unavailable" => crate::workspace::confirm_unavailable(&window_for_bridge, &app_for_bridge),
                "finish-close|quit" => app_for_bridge.quit(),
                "finish-close|hide" if tray_available.get() => window_for_bridge.hide(),
                "finish-close|hide" => window_for_bridge.iconify(),
                other if other.starts_with("zoom|") => crate::workspace::set_zoom(&view_for_bridge, &other[5..]),
                other if other.starts_with("resize:") => {
                    let mut parts = other.trim_start_matches("resize:").split(':');
                    let direction = parts.next().unwrap_or_default();
                    let x = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                    let y = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                    let edge = match direction {
                        "North" => Some(gtk::gdk::WindowEdge::North),
                        "South" => Some(gtk::gdk::WindowEdge::South),
                        "West" => Some(gtk::gdk::WindowEdge::West),
                        "East" => Some(gtk::gdk::WindowEdge::East),
                        "NorthWest" => Some(gtk::gdk::WindowEdge::NorthWest),
                        "NorthEast" => Some(gtk::gdk::WindowEdge::NorthEast),
                        "SouthWest" => Some(gtk::gdk::WindowEdge::SouthWest),
                        "SouthEast" => Some(gtk::gdk::WindowEdge::SouthEast),
                        _ => None,
                    };
                    if let Some(edge) = edge {
                        // 1 = 左键；坐标来自前端 mousedown 的 screenX/Y，GTK 接管后续拖动。
                        window_for_bridge.begin_resize_drag(edge, 1, x, y, gtk::current_event_time());
                    }
                }
                other if other.starts_with("move:") => {
                    let mut parts = other.trim_start_matches("move:").split(':');
                    let x = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
                    let y = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
                    window_for_bridge.begin_move_drag(1, x, y, gtk::current_event_time());
                }
                other => {
                    if let Some(rest) = other.strip_prefix("drag:") {
                        let mut parts = rest.split(':');
                        let x = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                        let y = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                        window_for_bridge.begin_move_drag(1, x, y, gtk::current_event_time());
                    }
                }
            }
        });
    }
    // 屏蔽 WebKit 默认右键菜单（返回/前进/重新加载）：应用自己的菜单是 HTML 的，不受影响
    crate::file_bridge::install_uploads(&window, &webview);
    webview.connect_context_menu(|_, _, _, _| true);
    {
        // target=_blank / window.open：WebKit 会请求新窗口。外部链接交系统浏览器，
        // 同源地址开二级窗口（否则插件页的「源码仓库/主页」点了没反应）。
        let app_for_new = app.clone();
        let context_for_new = context.clone();
        let windows_for_new = windows.clone();
        let bridge_port = launch.port;
        webview.connect_create(move |_, action| {
            let uri = action.request().and_then(|request| request.uri());
            if let Some(uri) = uri {
                if is_local_uri(&uri, bridge_port) {
                    open_secondary_window(
                        &app_for_new,
                        &context_for_new,
                        bridge_port,
                        &format!("popup-{uri}"),
                        &uri,
                        windows_for_new.clone(),
                    );
                } else if uri.starts_with("http://") || uri.starts_with("https://") {
                    if let Err(error) = gtk::show_uri_on_window(None::<&gtk::Window>, &uri, gtk::current_event_time()) {
                        eprintln!("[dbx-shell] 无法打开外部链接 {uri}: {error}");
                    }
                }
            }
            None
        });
    }
    attach_render_diagnostics(&webview, data_dir.clone());
    crate::workspace::follow_theme(&webview);
    if watchdog {
        crate::workspace::recover_on_crash(&webview, &window, launch.port, data_dir.clone());
    }
    if let Some(manager) = &cookie_manager {
        // 壳内不该出现登录页：万一会话失效（退出登录按钮、后端重启），自动重新登录再刷新。
        watch_login_redirect(&webview, manager.clone(), launch);
    }
    if let Some(settings) = WebViewExt::settings(&webview) {
        settings.set_enable_webgl(true);
        settings.set_enable_smooth_scrolling(true);
        settings.set_enable_page_cache(false);
    }

    let bridge_port = launch.port;
    restrict_navigation(&webview, bridge_port);

    let main_window = window.downgrade();
    context.connect_download_started(move |_, download| {
        let main_window = main_window.clone();
        download.connect_decide_destination(move |download, suggested| {
            let destination = download
                .web_view()
                .and_then(|view| view.toplevel())
                .and_then(|widget| widget.downcast::<gtk::ApplicationWindow>().ok())
                .or_else(|| main_window.upgrade())
                .and_then(|window| crate::file_bridge::download_path(&window, suggested))
                .and_then(|path| glib::filename_to_uri(&path, None).ok());
            if let Some(uri) = destination {
                // The embedded chooser already confirmed replacement.
                download.set_allow_overwrite(true);
                download.set_destination(&uri);
            } else {
                download.cancel();
            }
            true
        });
    });

    webview.connect_load_failed(|_, _event, uri, error| {
        eprintln!("[dbx-shell] 页面加载失败 {uri}: {error}");
        false
    });

    if let Some(icon) = &launch.icon {
        if let Err(error) = window.set_icon_from_file(icon) {
            eprintln!("[dbx-shell] 图标加载失败 {}: {error}", icon.display());
        }
    }

    if launch.decorated {
        window.add(&webview);
    } else if !launch.titlebar {
        // 0 标题栏：内容铺满，窗口按钮在应用工具栏里（见 SHELL_BRIDGE_JS）。
        window.set_decorated(false);
        window.add(&webview);
    } else {
        install_titlebar_css();
        let container = gtk::Box::new(gtk::Orientation::Vertical, 0);
        let titlebar = build_titlebar(&window);
        container.pack_start(&titlebar, false, false, 0);
        container.pack_start(&webview, true, true, 0);
        window.set_decorated(false);
        window.add(&container);
    }

    {
        // 把窗口激活状态同步给页面：WebKit 里 document.hasFocus() 对未激活窗口也可能为真，
        // 系统通知需要更可靠的判据。
        let webview_for_focus = webview.clone();
        window.connect_focus_in_event(move |_, _| {
            webview_for_focus.run_javascript("window.__DBX_SHELL_ACTIVE__=true", None::<&gio::Cancellable>, |_| {});
            glib::signal::Inhibit(false)
        });
        let webview_for_blur = webview.clone();
        window.connect_focus_out_event(move |_, _| {
            webview_for_blur.run_javascript("window.__DBX_SHELL_ACTIVE__=false", None::<&gio::Cancellable>, |_| {});
            glib::signal::Inhibit(false)
        });
    }

    {
        // 轮询 open-queue：二次启动转交过来的目标与激活请求
        let queue_dir = data_dir.join("open-queue");
        let sink_for_queue = sink.clone();
        let window_for_queue = window.clone();
        glib::timeout_add_local(Duration::from_millis(700), move || {
            if let Ok(entries) = std::fs::read_dir(&queue_dir) {
                let mut files: Vec<std::path::PathBuf> =
                    entries.filter_map(|entry| entry.ok().map(|entry| entry.path())).collect();
                files.sort();
                for path in files {
                    let payload = std::fs::read_to_string(&path).ok();
                    let _ = std::fs::remove_file(&path);
                    let Some(payload) = payload else { continue };
                    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(&payload) else { continue };
                    for item in items {
                        if item.get("kind").and_then(|value| value.as_str()) == Some("activate") {
                            window_for_queue.present();
                        } else {
                            sink_for_queue.push(item);
                        }
                    }
                }
            }
            glib::Continue(true)
        });
        sink.attach(&webview, &window);
        let sink_for_load = sink.clone();
        webview.connect_load_changed(move |_, event| {
            if event == webkit2gtk::LoadEvent::Started {
                sink_for_load.ready.set(false);
            } else if event == webkit2gtk::LoadEvent::Finished {
                sink_for_load.flush();
            }
        });
    }

    if watchdog && !crate::render::safe_render_marker_present(&data_dir) {
        attach_blank_screen_watchdog(&window, &webview, app.clone(), data_dir.clone());
    }

    // --new-window=<url>：主窗口起来后再开一个二级窗口（验证/命令行开窗）
    if let Some(url) = new_window_url.clone() {
        let app_for_window = app.clone();
        let context_for_window = context.clone();
        let windows_for_window = windows.clone();
        glib::timeout_add_seconds_local_once(2, move || {
            open_secondary_window(
                &app_for_window,
                &context_for_window,
                bridge_port,
                "secondary-cli",
                &url,
                windows_for_window,
            );
        });
    }

    (window, webview)
}

/// 页面加载与 WebProcess 诊断。
fn attach_render_diagnostics(webview: &WebView, data_dir: Rc<PathBuf>) {
    {
        let data_dir = data_dir.clone();
        webview.connect_load_changed(move |_, event| {
            if event == webkit2gtk::LoadEvent::Started || event == webkit2gtk::LoadEvent::Finished {
                crate::render::log(&data_dir, &format!("页面加载事件：{event:?}"));
            }
        });
    }
    {
        let data_dir = data_dir.clone();
        webview.connect_load_failed(move |_, _event, uri, error| {
            crate::render::log(&data_dir, &format!("页面加载失败 {uri}: {error}"));
            eprintln!("[dbx-shell] 页面加载失败 {uri}: {error}");
            false
        });
    }
    webview.connect_web_process_terminated(move |_, reason| {
        crate::render::log(&data_dir, &format!("WebProcess 终止：{reason:?}"));
        eprintln!("[dbx-shell] WebProcess 终止：{reason:?}");
    });
}

/// 白屏看门狗：加载完成 10s 后探一次 DOM，元素数过少就判为白屏，
/// 写入软件渲染标记、提示用户重启，而不是让用户对着白窗口。
fn attach_blank_screen_watchdog(
    window: &gtk::ApplicationWindow,
    webview: &WebView,
    app: gtk::Application,
    data_dir: Rc<PathBuf>,
) {
    let window = window.clone();
    let probe_done = Rc::new(RefCell::new(false));
    {
        // 绝对兜底：窗口建好 20s 内既没探到结果、也没报加载失败，就按白屏处理。
        let probe_done = probe_done.clone();
        let window = window.clone();
        let app = app.clone();
        let data_dir = data_dir.clone();
        glib::timeout_add_seconds_local_once(20, move || {
            if *probe_done.borrow() {
                return;
            }
            *probe_done.borrow_mut() = true;
            crate::render::log(&data_dir, "20s 内未完成加载/探针（疑似卡在白屏）");
            crate::render::mark_safe_render(&data_dir, "20s 内页面未完成加载");
            crate::render::write_report(&data_dir, "watchdog-timeout", None);
            let dialog = gtk::MessageDialog::new(
                Some(&window),
                gtk::DialogFlags::empty(),
                gtk::MessageType::Warning,
                gtk::ButtonsType::Ok,
                "DBX 启动超时（页面未完成加载）\n\n已记录诊断信息并切换为软件渲染模式，请重启重试。",
            );
            dialog.set_title("DBX");
            dialog.run();
            dialog.hide();
            app.quit();
        });
    }
    webview.connect_load_changed(glib::clone!(@strong app, @strong data_dir => move |webview, event| {
        if event != webkit2gtk::LoadEvent::Finished {
            return;
        }
        let webview = webview.clone();
        let window = window.clone();
        let app = app.clone();
        let data_dir = data_dir.clone();
        let probe_done = probe_done.clone();
        glib::timeout_add_seconds_local_once(10, move || {
            if *probe_done.borrow() {
                return;
            }
            let original_title = webview.title().map(|title| title.to_string()).unwrap_or_default();
            let restore_title = format!(
                "(function(){{try{{document.title={};}}catch(e){{}}}})()",
                serde_json::to_string(&original_title).unwrap_or_else(|_| "\"DBX\"".to_string())
            );
            let probe = r#"(function(){try{var root=document.getElementById('app')||document.body||document.documentElement;document.title=JSON.stringify({elements:document.getElementsByTagName('*').length,appChildren:root?root.getElementsByTagName('*').length:0,readyState:String(document.readyState||'')});}catch(e){document.title=JSON.stringify({fatal:String(e)});}})();"#;
            webview.run_javascript(probe, None::<&gio::Cancellable>, |_| {});
            let webview_for_read = webview.clone();
            let probe_done = probe_done.clone();
            glib::timeout_add_local(Duration::from_millis(600), move || {
                let raw = webview_for_read.title().map(|title| title.to_string()).unwrap_or_default();
                webview_for_read.run_javascript(&restore_title, None::<&gio::Cancellable>, |_| {});
                let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok();
                *probe_done.borrow_mut() = true;
                let elements = parsed.as_ref().and_then(|v| v.get("elements")).and_then(|v| v.as_u64()).unwrap_or(0);
                crate::render::log(&data_dir, &format!("健康探针：{raw}"));
                if elements >= 10 {
                    crate::render::clear_safe_render_marker(&data_dir);
                    return glib::Continue(false);
                }
                crate::render::mark_safe_render(&data_dir, "加载完成后 DOM 元素过少（疑似白屏）");
                crate::render::write_report(&data_dir, &raw, None);
                let dialog = gtk::MessageDialog::new(
                    Some(&window),
                    gtk::DialogFlags::empty(),
                    gtk::MessageType::Warning,
                    gtk::ButtonsType::Ok,
                    "DBX 渲染异常（疑似白屏）\n\n已自动记录诊断信息并切换为软件渲染模式，\n请重启 DBX 后重试。",
                );
                dialog.set_title("DBX");
                dialog.run();
                dialog.hide();
                app.quit();
                glib::Continue(false)
            });
        });
    }));
}

/// 打开目标队列：页面未就绪先排队，就绪后立即派发（`dbx-shell-open-target` 事件）。
struct TargetSink {
    pending: RefCell<Vec<serde_json::Value>>,
    ready: std::cell::Cell<bool>,
    view: RefCell<Option<WebView>>,
    window: RefCell<Option<gtk::ApplicationWindow>>,
}

impl TargetSink {
    fn new(initial: Vec<serde_json::Value>) -> Rc<Self> {
        Rc::new(Self {
            pending: RefCell::new(initial),
            ready: std::cell::Cell::new(false),
            view: RefCell::new(None),
            window: RefCell::new(None),
        })
    }

    fn attach(&self, webview: &WebView, window: &gtk::ApplicationWindow) {
        *self.view.borrow_mut() = Some(webview.clone());
        *self.window.borrow_mut() = Some(window.clone());
        let sink_state = Rc::new(());
        let _ = sink_state;
    }

    fn push(&self, target: serde_json::Value) {
        eprintln!("[dbx-shell] 打开目标入队: {}", target);
        if self.ready.get() {
            self.dispatch(&target);
        } else {
            self.pending.borrow_mut().push(target);
        }
    }

    fn flush(&self) {
        self.ready.set(true);
        eprintln!("[dbx-shell] 页面就绪，排空打开目标队列（{} 个）", self.pending.borrow().len());
        loop {
            let target = self.pending.borrow_mut().pop();
            match target {
                Some(target) => self.dispatch(&target),
                None => break,
            }
        }
    }

    fn dispatch(&self, target: &serde_json::Value) {
        // 从文件管理器/命令行打开时，把应用带到前台（否则窗口可能被埋在后面）
        if let Some(window) = self.window.borrow().as_ref() {
            window.present();
        }
        let Some(view) = self.view.borrow().clone() else {
            eprintln!("[dbx-shell] 无 WebView 可派发，丢弃目标");
            return;
        };
        eprintln!("[dbx-shell] 派发打开目标: {}", target);
        let payload = match serde_json::to_string(target) {
            Ok(payload) => payload,
            Err(error) => {
                eprintln!("[dbx-shell] 打开目标序列化失败: {error}");
                return;
            }
        };
        let script =
            format!("window.__dbxPendingOpen = {payload}; window.dispatchEvent(new Event('dbx-shell-open-target'));");
        view.run_javascript(&script, None::<&gio::Cancellable>, |_| {});
    }
}

fn inject_cookie(manager: &CookieManager, name: &str, value: &str) {
    let mut cookie = soup::Cookie::new(name, value, "127.0.0.1", "/", -1);
    cookie.set_http_only(true);
    cookie.set_secure(false);
    manager.add_cookie(&mut cookie, None::<&gio::Cancellable>, |result| {
        if let Err(error) = result {
            eprintln!("[dbx-shell] 会话 cookie 写入失败: {error}");
        }
    });
}

/// 兜底：页面停在 /login 时自己用一次性口令重新登录，注入新 cookie 后刷新。
/// 最多重试 3 次，避免口令被改（例如用户在后端里重置）导致死循环。
fn watch_login_redirect(webview: &WebView, cookie_manager: CookieManager, launch: &LaunchInfo) {
    let port = launch.port;
    let password = launch.password.clone();
    let attempts = Rc::new(RefCell::new(0u32));

    webview.connect_load_changed(move |view, event| {
        if event != webkit2gtk::LoadEvent::Finished {
            return;
        }
        let uri = view.uri().map(|value| value.to_string()).unwrap_or_default();
        if !is_local_uri(&uri, port) || !uri.contains("/login") {
            return;
        }
        if *attempts.borrow() >= 3 {
            eprintln!("[dbx-shell] 会话仍无效，已重试 3 次；请重启应用");
            return;
        }
        *attempts.borrow_mut() += 1;
        eprintln!("[dbx-shell] 检测到登录页，自动重新登录（第 {} 次）", attempts.borrow());

        let (sender, receiver) = std::sync::mpsc::channel::<Result<String, String>>();
        let password = password.clone();
        std::thread::spawn(move || {
            let _ = sender.send(crate::backend::login_once(port, &password));
        });

        let view = view.clone();
        let cookie_manager = cookie_manager.clone();
        glib::timeout_add_local(Duration::from_millis(200), move || match receiver.try_recv() {
            Ok(Ok(cookie)) => {
                if let Some((name, value)) = cookie.split_once('=') {
                    inject_cookie(&cookie_manager, name, value);
                    view.reload();
                }
                glib::Continue(false)
            }
            Ok(Err(error)) => {
                eprintln!("[dbx-shell] 自动重新登录失败: {error}");
                glib::Continue(false)
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => glib::Continue(true),
            Err(std::sync::mpsc::TryRecvError::Disconnected) => glib::Continue(false),
        });
    });
}

fn install_titlebar_css() {
    let provider = gtk::CssProvider::new();
    if let Err(error) = provider.load_from_data(TITLEBAR_CSS.as_bytes()) {
        eprintln!("[dbx-shell] 标题栏样式加载失败: {error}");
        return;
    }
    if let Some(screen) = gtk::gdk::Screen::default() {
        gtk::StyleContext::add_provider_for_screen(&screen, &provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
}

fn build_titlebar(window: &gtk::ApplicationWindow) -> gtk::Box {
    let bar = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    bar.set_widget_name("dbx-titlebar");
    bar.set_size_request(-1, 30);

    let spacer = gtk::Box::new(gtk::Orientation::Horizontal, 0);
    spacer.set_hexpand(true);
    bar.pack_start(&spacer, true, true, 0);

    let minimize = titlebar_button("−", "dbx-min", "最小化");
    let maximize = titlebar_button("□", "dbx-max", "最大化/还原");
    let close = titlebar_button("✕", "dbx-close", "关闭");

    {
        let window = window.clone();
        minimize.connect_clicked(move |_| window.iconify());
    }
    {
        let window = window.clone();
        maximize.connect_clicked(move |_| {
            if window.is_maximized() {
                window.unmaximize();
            } else {
                window.maximize();
            }
        });
    }
    {
        close.connect_clicked(glib::clone!(@weak window => move |_| window.close()));
    }

    bar.pack_start(&minimize, false, false, 0);
    bar.pack_start(&maximize, false, false, 0);
    bar.pack_start(&close, false, false, 0);

    // 整条栏都是拖拽区（GTK3 没有 CSD 时由应用负责移动窗口）。
    bar.add_events(gtk::gdk::EventMask::BUTTON_PRESS_MASK);
    let window_for_drag = window.clone();
    bar.connect_button_press_event(move |_, event| {
        if event.button() == 1 {
            let (root_x, root_y) = event.root();
            window_for_drag.begin_move_drag(1, root_x as i32, root_y as i32, event.time());
        }
        glib::signal::Inhibit(false)
    });

    bar
}

fn titlebar_button(label: &str, name: &str, tooltip: &str) -> gtk::Button {
    let button = gtk::Button::with_label(label);
    button.set_widget_name(name);
    button.set_relief(gtk::ReliefStyle::None);
    button.set_tooltip_text(Some(tooltip));
    button.set_focus_on_click(false);
    button
}

fn attach_ui_smoke(
    webview: &WebView,
    out_dir: &Path,
    hold_seconds: u32,
    smoke_result: Rc<RefCell<Option<bool>>>,
    app: gtk::Application,
) {
    let out_dir: PathBuf = out_dir.to_path_buf();
    let webview = webview.clone();

    {
        let smoke_result = smoke_result.clone();
        let out_dir = out_dir.clone();
        let app = app.clone();
        glib::timeout_add_seconds_local_once(45, move || {
            if smoke_result.borrow().is_some() {
                return;
            }
            *smoke_result.borrow_mut() = Some(false);
            eprintln!("UI_SMOKE_TIMEOUT: 45s 内未完成探针（页面未加载完成？）");
            let report = serde_json::json!({ "ok": false, "timeout": true });
            let _ = std::fs::create_dir_all(&out_dir);
            let _ = std::fs::write(out_dir.join("ui-smoke-report.json"), format!("{report:#}\n"));
            app.quit();
        });
    }

    webview.connect_load_changed(move |webview, event| {
        if event != webkit2gtk::LoadEvent::Finished {
            return;
        }
        let webview = webview.clone();
        let out_dir = out_dir.clone();
        let smoke_result = smoke_result.clone();
        let app = app.clone();
        let started = Instant::now();

        // 首屏挂载与首轮接口请求需要时间；8s 后注入收集器并打点。
        glib::timeout_add_seconds_local_once(8, move || {
            webview.run_javascript(ERROR_COLLECTOR_JS, None::<&gio::Cancellable>, |_| {});
            webview.run_javascript(PROBE_JS, None::<&gio::Cancellable>, |_| {});

            let webview = webview.clone();
            let out_dir = out_dir.clone();
            let smoke_result = smoke_result.clone();
            // 给 JSC 一点时间把 title 写回。
            glib::timeout_add_local_once(Duration::from_millis(600), move || {
                let raw_title = webview.title().map(|title| title.to_string()).unwrap_or_default();
                let probe = serde_json::from_str::<serde_json::Value>(&raw_title)
                    .unwrap_or_else(|_| serde_json::json!({ "fatal": format!("探针结果无法解析: {raw_title}") }));

                let probe_ok = probe.get("fatal").is_none()
                    && probe
                        .get("errors")
                        .and_then(|value| value.as_array())
                        .map(|items| items.is_empty())
                        .unwrap_or(false)
                    && probe.get("elements").and_then(|value| value.as_u64()).unwrap_or(0) >= 10
                    && probe.get("passwordInputs").and_then(|value| value.as_u64()).unwrap_or(1) == 0;

                let report = serde_json::json!({
                    "ok": probe_ok,
                    "launchToProbeMs": started.elapsed().as_millis(),
                    "probe": probe,
                    "holdSeconds": hold_seconds,
                });
                let report_path = out_dir.join("ui-smoke-report.json");
                if let Some(parent) = report_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&report_path, format!("{report:#}\n"));
                println!("{report:#}");
                *smoke_result.borrow_mut() = Some(probe_ok);

                if probe_ok {
                    println!("UI_SMOKE_PASS");
                } else {
                    eprintln!("UI_SMOKE_FAIL: {}", report_path.display());
                }

                if hold_seconds > 0 {
                    // 给外部抓屏留出窗口存活时间。
                    let app = app.clone();
                    glib::timeout_add_seconds_local_once(hold_seconds, move || {
                        app.quit();
                    });
                } else {
                    app.quit();
                }
            });
        });
    });
}

/// 创建二级窗口（多窗口）：与主窗口共享同一个 WebContext（cookie/会话），
/// 自己拥有独立的 WebView 与消息桥。label 由前端给出（如 `detached-tab-<id>`）。
fn open_secondary_window(
    app: &gtk::Application,
    context: &WebContext,
    bridge_port: u16,
    label: &str,
    url: &str,
    windows: Rc<RefCell<std::collections::HashMap<String, gtk::ApplicationWindow>>>,
) {
    if !is_local_uri(url, bridge_port) || crate::update_bridge::installing() {
        return;
    }
    if let Some(existing) = windows.borrow().get(label) {
        existing.present();
        return;
    }

    let window = gtk::ApplicationWindow::new(app);
    window.set_title(&format!("DBX · {}", crate::render::BUILD_TAG));
    window.set_default_size(1100, 720);
    window.set_size_request(760, 600);
    window.set_decorated(false);

    let webview = WebView::with_context(context);
    {
        let window_for_bridge = window.clone();
        let app_for_bridge = app.clone();
        let registry_for_bridge = windows.clone();
        let view_for_bridge = webview.clone();
        restrict_navigation(&webview, bridge_port);
        if let Some(ucm) = webview.user_content_manager() {
            ucm.register_script_message_handler("dbxShell");
            let prefix = add_shell_scripts(&ucm, bridge_port);
            ucm.connect_script_message_received(Some("dbxShell"), move |_, result| {
                if !view_for_bridge.uri().is_some_and(|uri| is_local_uri(&uri, bridge_port)) {
                    return;
                }
                let message = result.js_value().map(|value| format!("{value}")).unwrap_or_default();
                let Some(message) = message.strip_prefix(&prefix) else { return };
                if message == "close" {
                    // 二级窗口的关闭按钮：只关这个窗口
                    window_for_bridge.close();
                    return;
                }
                if message == "minimize" {
                    window_for_bridge.iconify();
                    return;
                }
                if message == "maximize" {
                    if window_for_bridge.is_maximized() {
                        window_for_bridge.unmaximize();
                    } else {
                        window_for_bridge.maximize();
                    }
                    return;
                }
                if let Some(rest) = message.strip_prefix("move:") {
                    let mut parts = rest.split(':');
                    let x = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
                    let y = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
                    window_for_bridge.begin_move_drag(1, x, y, gtk::current_event_time());
                    return;
                }
                if let Some(rest) = message.strip_prefix("resize:") {
                    let mut parts = rest.split(':');
                    let direction = parts.next().unwrap_or_default();
                    let x = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                    let y = parts.next().and_then(|value| value.parse::<i32>().ok()).unwrap_or(0);
                    let edge = match direction {
                        "North" => Some(gtk::gdk::WindowEdge::North),
                        "South" => Some(gtk::gdk::WindowEdge::South),
                        "West" => Some(gtk::gdk::WindowEdge::West),
                        "East" => Some(gtk::gdk::WindowEdge::East),
                        "NorthWest" => Some(gtk::gdk::WindowEdge::NorthWest),
                        "NorthEast" => Some(gtk::gdk::WindowEdge::NorthEast),
                        "SouthWest" => Some(gtk::gdk::WindowEdge::SouthWest),
                        "SouthEast" => Some(gtk::gdk::WindowEdge::SouthEast),
                        _ => None,
                    };
                    if let Some(edge) = edge {
                        window_for_bridge.begin_resize_drag(edge, 1, x, y, gtk::current_event_time());
                    }
                    return;
                }
                if let Some(rest) = message.strip_prefix("close-window:") {
                    let target = rest.to_string();
                    if let Some(target_window) = registry_for_bridge.borrow().get(&target) {
                        target_window.close();
                    }
                }
                let _ = &app_for_bridge;
            });
        }
    }

    crate::file_bridge::install_uploads(&window, &webview);
    webview.connect_context_menu(|_, _, _, _| true);
    window.add(&webview);
    window.show_all();
    webview.load_uri(url);

    windows.borrow_mut().insert(label.to_string(), window.clone());
    let registry = windows.clone();
    let label_owned = label.to_string();
    window.connect_destroy(move |_| {
        registry.borrow_mut().remove(&label_owned);
    });
}

/// 用 GTK 剪贴板写文本（可选同时写 `text/html`）。
/// WebKit 的异步剪贴板在无用户手势时会被拒绝，桌面壳不需要这层限制。
fn set_clipboard(text: &str, html: &str, data_dir: &Path) {
    let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    if html.is_empty() {
        clipboard.set_text(text);
        return;
    }
    let targets = vec![
        gtk::TargetEntry::new("text/html", gtk::TargetFlags::empty(), 0),
        gtk::TargetEntry::new("UTF8_STRING", gtk::TargetFlags::empty(), 1),
        gtk::TargetEntry::new("text/plain;charset=utf-8", gtk::TargetFlags::empty(), 2),
        gtk::TargetEntry::new("text/plain", gtk::TargetFlags::empty(), 3),
    ];
    let text_owned = text.to_string();
    let html_owned = html.to_string();
    let data_dir_owned = data_dir.to_path_buf();
    let stored = std::rc::Rc::new(std::cell::RefCell::new(Some((html_owned, text_owned))));
    clipboard.set_with_data(&targets, move |_, selection, info| {
        let guard = stored.borrow();
        let Some((html, text)) = guard.as_ref() else { return };
        let payload = match info {
            0 => html.as_bytes().to_vec(),
            _ => text.as_bytes().to_vec(),
        };
        let target = gtk::gdk::Atom::intern(match info {
            0 => "text/html",
            1 => "UTF8_STRING",
            2 => "text/plain;charset=utf-8",
            _ => "text/plain",
        });
        selection.set(&target, 8, &payload);
    });
    crate::render::log(&data_dir_owned, "剪贴板已写入（text/html + text/plain）");
}

fn parse_clipboard_message(message: &str) -> Option<(String, String)> {
    let payload = message.strip_prefix("clip-json|")?;
    let value = serde_json::from_str::<serde_json::Value>(payload).ok()?;
    Some((value.get("text")?.as_str()?.to_owned(), value.get("html")?.as_str()?.to_owned()))
}

/// `--clipboard-test`：写入 text/html + text/plain 并读回校验。
fn clipboard_self_test(data_dir: &Path) {
    set_clipboard("DBX_CLIP_PLAIN", "<b>DBX_CLIP_HTML</b>", data_dir);
    let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
    let data_dir = data_dir.to_path_buf();
    glib::timeout_add_local_once(std::time::Duration::from_millis(600), move || {
        let text = clipboard.wait_for_text().map(|value| value.to_string()).unwrap_or_default();
        eprintln!("[dbx-shell] 剪贴板自检：text={text:?}");
        crate::render::log(&data_dir, &format!("剪贴板自检：text={text:?}"));
    });
}

/// 读 /etc/os-release 拼出可读的系统名（如 “Kylin Linux Advanced Server V10 (SP1)”）。
fn linux_release_pretty() -> String {
    let raw = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    let mut name = String::new();
    let mut version = String::new();
    for line in raw.lines() {
        if let Some(value) = line.strip_prefix("PRETTY_NAME=") {
            name = value.trim_matches('"').to_string();
        } else if let Some(value) = line.strip_prefix("VERSION=") {
            version = value.trim_matches('"').to_string();
        }
    }
    if !name.is_empty() {
        name
    } else if !version.is_empty() {
        version
    } else {
        "Linux".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::{is_local_blob_uri, is_local_uri, parse_clipboard_message};

    #[test]
    fn clipboard_message_preserves_delimiters_and_unicode() {
        let message = r##"clip-json|{"text":"a|b\n中文","html":"<b title=\"x|y\">中文</b>"}"##;
        assert_eq!(
            parse_clipboard_message(message),
            Some(("a|b\n中文".to_owned(), "<b title=\"x|y\">中文</b>".to_owned()))
        );
    }

    #[test]
    fn malformed_clipboard_messages_are_ignored() {
        assert_eq!(parse_clipboard_message("clip-json|not-json"), None);
        assert_eq!(parse_clipboard_message("clip|plain|html"), None);
    }

    #[test]
    fn bridge_origin_rejects_userinfo_and_other_hosts() {
        assert!(is_local_uri("http://127.0.0.1:47100/workspace", 47100));
        assert!(is_local_blob_uri("blob:http://127.0.0.1:47100/uuid", 47100));
        assert!(!is_local_uri("http://127.0.0.1:47100@evil.example/", 47100));
        assert!(!is_local_uri("http://127.0.0.1:47100.evil/", 47100));
        assert!(!is_local_uri("https://127.0.0.1:47100/", 47100));
    }
}
