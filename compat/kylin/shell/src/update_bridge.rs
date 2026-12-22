use crate::deb_update::{self, Offer, Prepared};
use gio::prelude::*;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use webkit2gtk::{
    UserContentInjectedFrames, UserContentManager, UserContentManagerExt, UserScript, UserScriptInjectionTime, WebView,
    WebViewExt,
};

static INSTALLING: AtomicBool = AtomicBool::new(false);
static RESTART: AtomicBool = AtomicBool::new(false);
pub fn installing() -> bool {
    INSTALLING.load(Ordering::Acquire)
}
pub fn restart_requested() -> bool {
    RESTART.load(Ordering::Acquire)
}

#[derive(Default)]
struct State {
    offer: Option<Offer>,
    ready: Option<Prepared>,
    active: Option<(String, Arc<AtomicBool>)>,
    installed: bool,
}
type Reply = glib::Sender<String>;

fn run(state: &mut State, req: &Value, reply: &Reply) -> Result<Value, String> {
    let op = req["op"].as_str().unwrap_or_default();
    let attempt = req["attempt"].as_str().unwrap_or_default();
    match op {
        "packageVersions" => Ok(json!(crate::apt_info::versions())),
        "check" => {
            let offer = deb_update::check()?;
            let info = offer.info(deb_update::system_install())?;
            state.offer = Some(offer);
            Ok(info)
        }
        "download" => {
            let offer = state.offer.as_ref().ok_or("请重新检查更新")?;
            if !deb_update::system_install() || req["version"] != offer.version {
                return Err("请重新检查更新".into());
            }
            let flag = state.active.as_ref().ok_or("cancelled")?.1.clone();
            let prepared = offer.download(&flag, |downloaded, total| {
                let progress =
                    json!({"attempt_id":attempt,"version":offer.version,"downloaded":downloaded,"total":total});
                let _ = reply.send(format!(
                    "window.dispatchEvent(new CustomEvent('dbx-update-progress',{{detail:{progress}}}))"
                ));
            })?;
            if flag.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            let info = prepared.info();
            state.ready = Some(prepared);
            Ok(info)
        }
        "get" => Ok(state.ready.as_ref().map(Prepared::info).unwrap_or(Value::Null)),
        "discard" => {
            if state.ready.as_ref().is_some_and(|p| p.info()["cache_id"] == req["cache"]) {
                state.ready = None;
            }
            Ok(Value::Null)
        }
        "install" => {
            let p = state.ready.as_ref().ok_or("请重新下载更新")?;
            p.install(req["cache"].as_str().unwrap_or_default(), req["version"].as_str().unwrap_or_default())?;
            state.installed = true;
            state.ready = None;
            Ok(Value::Null)
        }
        _ => Err("无效的更新请求".into()),
    }
}

pub fn install(
    manager: &UserContentManager,
    view: &WebView,
    app: &gtk::Application,
    port: u16,
    windows: Rc<RefCell<std::collections::HashMap<String, gtk::ApplicationWindow>>>,
    pty: crate::pty::Registry,
) {
    let origin = format!("http://127.0.0.1:{port}/");
    let token = crate::ui::bridge_token();
    let source = format!(
        "if(location.protocol==='http:' && location.origin==='http://127.0.0.1:{port}'){{ {}('{token}'); }}",
        include_str!("update_bridge.js")
    );
    manager.register_script_message_handler("dbxUpdate");
    manager.add_script(&UserScript::new(
        &source,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
    let (reply, results) = glib::MainContext::channel::<String>(glib::PRIORITY_DEFAULT);
    let local = origin.clone();
    let weak_view = view.downgrade();
    results.attach(None, move |js| {
        let Some(view) = weak_view.upgrade() else { return glib::Continue(false) };
        if view.uri().is_some_and(|uri| uri.starts_with(&local)) {
            view.run_javascript(&js, None::<&gio::Cancellable>, |_| {});
        }
        glib::Continue(true)
    });
    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    let current = Arc::new(Mutex::new(None::<(String, Arc<AtomicBool>)>));
    let worker = current.clone();
    let installed = Arc::new(AtomicBool::new(false));
    let done = installed.clone();
    let responses = reply.clone();
    std::thread::spawn(move || {
        let mut state = State::default();
        for req in rx {
            let op = req["op"].as_str().unwrap_or_default();
            if op == "download" {
                state.active = worker.lock().unwrap().clone();
            }
            let outcome = run(&mut state, &req, &responses);
            if op == "download" {
                state.active = None;
                worker.lock().unwrap().take();
            }
            if op == "install" {
                done.store(state.installed, Ordering::Release);
                if !state.installed {
                    INSTALLING.store(false, Ordering::Release);
                }
            }
            let (value, error) = match outcome {
                Ok(v) => (v, Value::Null),
                Err(e) => (Value::Null, json!(e)),
            };
            if responses.send(format!("window.__dbxUpdateReply?.({},{value},{error})", req["id"])).is_err() {
                break;
            }
        }
    });
    let weak_view = view.downgrade();
    let weak_app = app.downgrade();
    manager.connect_script_message_received(Some("dbxUpdate"), move |_, result| {
        let (Some(view), Some(app)) = (weak_view.upgrade(), weak_app.upgrade()) else { return };
        if !view.uri().is_some_and(|uri| uri.starts_with(&origin)) {
            return;
        }
        let Some(msg) = result.js_value() else { return };
        let Ok(req) = serde_json::from_str::<Value>(&msg.to_string()) else { return };
        let Some(id) = req["id"].as_str() else { return };
        if req["token"] != token || id.len() > 64 || !id.bytes().all(|c| c.is_ascii_digit() || c == b'-') {
            return;
        }
        let respond = |error: Value| {
            let _ = reply.send(format!("window.__dbxUpdateReply?.({},null,{error})", req["id"]));
        };
        match req["op"].as_str() {
            Some("cancel") => {
                if let Some((id, flag)) = current.lock().unwrap().as_ref() {
                    if req["attempt"] == *id {
                        flag.store(true, Ordering::Release);
                    }
                }
                return respond(Value::Null);
            }
            Some("download") => {
                let mut active = current.lock().unwrap();
                if active.is_some() {
                    return respond(json!("UPDATE_BUSY"));
                }
                *active =
                    Some((req["attempt"].as_str().unwrap_or_default().to_owned(), Arc::new(AtomicBool::new(false))));
            }
            Some("install") => {
                if windows.borrow().len() != 1 || !pty.lock().unwrap().is_empty() {
                    return respond(json!("请先关闭其他 DBX 窗口及终端会话"));
                }
                if INSTALLING.swap(true, Ordering::AcqRel) {
                    return respond(json!("正在安装更新"));
                }
            }
            Some("restart") => {
                if !installed.load(Ordering::Acquire) {
                    return respond(json!("更新尚未安装"));
                }
                RESTART.store(true, Ordering::Release);
                app.quit();
                return;
            }
            _ => (),
        }
        let _ = tx.send(req);
    });
}
