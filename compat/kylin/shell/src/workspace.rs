//! Lifecycle of the embedded DBX workspace. Keep the backend and origin alive
//! across WebKit process restarts. Never replay a request or an SQL statement.
use gio::prelude::ApplicationExt;
use gtk::prelude::*;
use std::{
    cell::Cell,
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};
use webkit2gtk::{LoadEvent, WebView, WebViewExt};

pub fn request_close(window: &gtk::ApplicationWindow, view: &WebView, quit: bool) {
    window.present();
    // A slow prompt, cancelled close, or failed draft save must never turn
    // into an implicit approval. Only finishClose can complete the request.
    let target = if quit { "quit" } else { "settings" };
    let script = format!(
        "if(window.dispatchEvent(new CustomEvent('dbx-shell-request-close',{{cancelable:true,detail:'{target}'}}))) window.webkit.messageHandlers.dbxShell.postMessage('close-unavailable')"
    );
    view.run_javascript(&script, None::<&gio::Cancellable>, |_| {});
}

pub fn confirm_unavailable(window: &gtk::ApplicationWindow, app: &gtk::Application) {
    let dialog = gtk::MessageDialog::new(
        Some(window),
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Warning,
        gtk::ButtonsType::None,
        "工作区未就绪，无法确认草稿和任务状态。强制退出可能丢失未保存的内容。",
    );
    dialog.add_button("取消", gtk::ResponseType::Cancel);
    dialog.add_button("强制退出", gtk::ResponseType::Accept);
    dialog.set_default_response(gtk::ResponseType::Cancel);
    let response = dialog.run();
    dialog.close();
    if response == gtk::ResponseType::Accept {
        app.quit();
    }
}

pub fn set_zoom(view: &WebView, input: &str) {
    if let Ok(scale) = input.parse::<f64>() {
        if (0.7..=2.0).contains(&scale) {
            view.set_zoom_level(scale);
        }
    }
}

fn sync_theme(view: &WebView, settings: &gtk::Settings) {
    // UKUI uses ukui-black / ukui-white, which WebKit 2.38 may not expose
    // via prefers-color-scheme. Leave unrecognized names to the media query.
    let name = settings.property::<Option<String>>("gtk-theme-name").unwrap_or_default().to_ascii_lowercase();
    let dark = if settings.property::<bool>("gtk-application-prefer-dark-theme")
        || name.contains("dark")
        || name.ends_with("-black")
    {
        "true"
    } else if name.contains("light") || name.ends_with("-white") {
        "false"
    } else {
        "undefined"
    };
    let script = format!("if(window.__DBX_SHELL__){{window.__DBX_SHELL__.dark={dark};window.dispatchEvent(new Event('dbx-shell-theme'))}}");
    view.run_javascript(&script, None::<&gio::Cancellable>, |_| {});
}

pub fn follow_theme(view: &WebView) {
    let Some(settings) = gtk::Settings::default() else { return };
    settings.connect_notify_local(
        Some("gtk-theme-name"),
        glib::clone!(@weak view => move |settings, _| sync_theme(&view, settings)),
    );
    settings.connect_notify_local(
        Some("gtk-application-prefer-dark-theme"),
        glib::clone!(@weak view => move |settings, _| sync_theme(&view, settings)),
    );
    view.connect_load_changed(move |view, event| {
        if event == LoadEvent::Finished {
            sync_theme(view, &settings);
        }
    });
}

pub fn recover_on_crash(view: &WebView, window: &gtk::ApplicationWindow, port: u16, data_dir: Rc<PathBuf>) {
    let home = format!("http://127.0.0.1:{port}/");
    let last = Cell::new(None::<Instant>);
    view.connect_web_process_terminated(glib::clone!(@weak window => move |view, reason| {
        if reason == webkit2gtk::WebProcessTerminationReason::TerminatedByApi { return; }
        let repeated = last.replace(Some(Instant::now())).is_some_and(|t| t.elapsed() < Duration::from_secs(60));
        crate::render::log(&data_dir, &format!("WebProcess 终止：{reason:?}，短时间重复终止={repeated}"));
        if repeated {
            crate::render::mark_safe_render(&data_dir, "渲染进程在一分钟内连续终止");
            window.present();
            let dialog = gtk::MessageDialog::new(Some(&window), gtk::DialogFlags::MODAL,
                gtk::MessageType::Warning, gtk::ButtonsType::None,
                "渲染进程再次停止。可重试恢复工作区，或退出后用软件渲染重启。尚未保存的编辑可能丢失。");
            dialog.add_button("重试恢复", gtk::ResponseType::Accept);
            dialog.add_button("退出 DBX", gtk::ResponseType::Reject);
            dialog.set_default_response(gtk::ResponseType::Accept);
            let response = dialog.run();
            dialog.close();
            if response == gtk::ResponseType::Reject {
                if let Some(app) = window.application() { app.quit(); }
                return;
            }
        }
        let home = home.clone();
        glib::idle_add_local_once(glib::clone!(@weak view => move || view.load_uri(&home)));
    }));
}
