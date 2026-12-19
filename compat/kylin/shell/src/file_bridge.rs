use gtk::prelude::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use webkit2gtk::{
    FileChooserRequest, FileChooserRequestExt, UserContentInjectedFrames, UserContentManager, UserContentManagerExt,
    UserScript, UserScriptInjectionTime, WebView, WebViewExt,
};

enum Selection<'a> {
    Open(&'a FileChooserRequest),
    Folder,
    Save(&'a str),
    Download(&'a str),
}

fn choose(window: &gtk::ApplicationWindow, mode: Selection<'_>) -> Vec<PathBuf> {
    use gtk::FileChooserAction::{Open, Save, SelectFolder};
    let (title, action, accept) = match mode {
        Selection::Open(_) => ("选择文件 - DBX", Open, "打开"),
        Selection::Folder => ("打开 SQL 文件夹", SelectFolder, "打开"),
        Selection::Save(_) => ("保存 SQL 文件", Save, "保存"),
        Selection::Download(_) => ("保存文件 - DBX", Save, "保存"),
    };
    // UKUI replaces GtkFileChooserDialog with a portal even when the
    // service is absent. Embed the native chooser widget in our own dialog.
    let dialog = gtk::Dialog::with_buttons(
        Some(title),
        Some(window),
        gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
        &[("取消", gtk::ResponseType::Cancel), (accept, gtk::ResponseType::Accept)],
    );
    dialog.set_default_size(850, 560);
    dialog.set_default_response(gtk::ResponseType::Accept);
    let chooser = gtk::FileChooserWidget::new(action);
    chooser.set_local_only(true);
    chooser.set_current_folder(glib::home_dir());
    match mode {
        Selection::Open(request) => {
            chooser.set_select_multiple(request.selects_multiple());
            if let Some(filter) = request.mime_types_filter() {
                filter.set_name(Some("支持的文件"));
                chooser.add_filter(&filter);
                let all = gtk::FileFilter::new();
                all.set_name(Some("所有文件"));
                all.add_pattern("*");
                chooser.add_filter(&all);
            }
        }
        Selection::Save(name) | Selection::Download(name) => {
            chooser.set_current_name(name.rsplit(['/', '\\']).next().unwrap_or("query.sql"));
        }
        Selection::Folder => {}
    }
    chooser.connect_file_activated(glib::clone!(@weak dialog => move |_| dialog.response(gtk::ResponseType::Accept)));
    dialog.content_area().pack_start(&chooser, true, true, 0);
    dialog.show_all();
    dialog.present();
    let selected = loop {
        if dialog.run() != gtk::ResponseType::Accept {
            break Vec::new();
        }
        if action == Open {
            let files = chooser.filenames();
            if let [path] = files.as_slice() {
                if path.is_dir() {
                    chooser.set_current_folder(path);
                    continue;
                }
            }
            if !files.is_empty() && files.iter().all(|path| path.is_file() && path.to_str().is_some()) {
                break files;
            }
            continue;
        }
        let folder = action == SelectFolder;
        let Some(path) = chooser.filename().or_else(|| if folder { chooser.current_folder() } else { None }) else {
            continue;
        };
        if folder && !path.is_dir() {
            continue;
        }
        if !folder && path.is_dir() {
            chooser.set_current_folder(path);
            continue;
        }
        if !folder && path.exists() {
            let confirm = gtk::MessageDialog::new(
                Some(&dialog),
                gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
                gtk::MessageType::Question,
                gtk::ButtonsType::None,
                &format!("文件已存在，确认替换？\n{}", path.display()),
            );
            confirm.add_button("取消", gtk::ResponseType::Cancel);
            confirm.add_button("替换", gtk::ResponseType::Accept);
            confirm.set_default_response(gtk::ResponseType::Cancel);
            let replace = confirm.run() == gtk::ResponseType::Accept;
            confirm.close();
            if !replace {
                continue;
            }
        }
        break vec![path];
    };
    dialog.close();
    selected
}

// Return from the WebKit callback before entering GTK's dialog loop. Every
// request needs a reply, including Escape, window close and parent teardown.
pub fn install_uploads(window: &gtk::ApplicationWindow, view: &WebView) {
    let parent = window.downgrade();
    view.connect_run_file_chooser(move |_, request| {
        let parent = parent.clone();
        let request = request.clone();
        glib::idle_add_local_once(move || {
            let paths = parent
                .upgrade()
                .filter(|w| w.is_visible())
                .map(|w| choose(&w, Selection::Open(&request)))
                .unwrap_or_default();
            let files: Vec<_> = paths.iter().filter_map(|p| p.to_str()).collect();
            if files.is_empty() {
                request.cancel();
            } else {
                request.select_files(&files);
            }
        });
        true
    });
}

pub fn download_path(window: &gtk::ApplicationWindow, name: &str) -> Option<PathBuf> {
    choose(window, Selection::Download(name)).pop()
}

pub fn install(
    manager: &UserContentManager,
    window: &gtk::ApplicationWindow,
    view: &WebView,
    port: u16,
    data: PathBuf,
) {
    let origin = format!("http://127.0.0.1:{port}/");
    use std::io::Read;
    let mut bytes = [0u8; 16];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).is_err() {
        eprintln!("[dbx-shell] 无法初始化 SQL 文件通道");
        return;
    }
    let token = format!("{:x}", u128::from_le_bytes(bytes));
    let source = format!(
        "if (location.origin === 'http://127.0.0.1:{port}') {{ {}({}); }}",
        include_str!("sql_files.js"),
        json!(token)
    );
    manager.register_script_message_handler("dbxFiles");
    manager.add_script(&UserScript::new(
        &source,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
    let (jobs, work) = std::sync::mpsc::channel::<(Value, Option<PathBuf>)>();
    let (reply, results) = glib::MainContext::channel::<String>(glib::PRIORITY_DEFAULT);
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    };
    let searches = Arc::new(Mutex::new(std::collections::HashMap::<String, Arc<AtomicBool>>::new()));
    let running = searches.clone();
    std::thread::spawn(move || {
        let mut files = crate::sql_files::Files::new(&data);
        let mut watches = std::collections::HashMap::<String, inotify::Inotify>::new();
        let mut buffer = [0u8; 8192];
        loop {
            let job = if watches.is_empty() {
                work.recv().map_err(|_| std::sync::mpsc::RecvTimeoutError::Disconnected)
            } else {
                work.recv_timeout(std::time::Duration::from_millis(150))
            };
            for (id, watch) in &mut watches {
                if watch.read_events(&mut buffer).is_ok_and(|mut events| events.next().is_some()) {
                    let _ = reply.send(format!(
                        "window.dispatchEvent(new CustomEvent('dbx-sql-change',{{detail:{}}}));",
                        json!(id)
                    ));
                }
            }
            let (req, path) = match job {
                Ok(j) => j,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            };
            let id = req["watchId"].as_str().unwrap_or_default();
            let result = match req["op"].as_str() {
                Some("watch") => files
                    .watch(std::path::Path::new(req["path"].as_str().unwrap_or_default()), req["recursive"] == true)
                    .map(|watch| {
                        watches.insert(id.to_owned(), watch);
                        Value::Null
                    }),
                Some("unwatch") => {
                    watches.remove(id);
                    Ok(Value::Null)
                }
                Some("reset") => {
                    watches.clear();
                    continue;
                }
                Some("cancel") => Ok(Value::Null),
                Some("global" | "search") => {
                    let search = req["searchId"].as_str().unwrap_or_default();
                    let cancel = running.lock().unwrap().get(search).cloned().unwrap_or_default();
                    let result = files.search(&req, &cancel);
                    running.lock().unwrap().remove(search);
                    result
                }
                _ => files.handle(&req, path),
            };
            let (value, error) = match result {
                Ok(v) => (v, Value::Null),
                Err(e) => (Value::Null, json!(e.to_string())),
            };
            let js = format!("window.__dbxFileReply?.({},{},{});", req["id"], value, error);
            if reply.send(js).is_err() {
                break;
            }
        }
    });
    let local = origin.clone();
    results.attach(
        None,
        glib::clone!(@weak view => @default-return glib::Continue(false),move |script|{
            if view.uri().is_some_and(|uri|uri.starts_with(&local)){
                view.run_javascript(&script,None::<&gio::Cancellable>, |_| {});
            }
            glib::Continue(true)
        }),
    );
    let reset = jobs.clone();
    view.connect_load_changed(move |_, event| {
        if event == webkit2gtk::LoadEvent::Started {
            let _ = reset.send((json!({"op":"reset"}), None));
        }
    });
    manager.connect_script_message_received(
        Some("dbxFiles"),
        glib::clone!(@weak view,@weak window => move |_,result|{
            if !view.uri().is_some_and(|uri|uri.starts_with(&origin)){return;}
            let Some(message)=result.js_value() else{return};
            let Ok(req)=serde_json::from_str::<Value>(&message.to_string()) else{return};
            if req["token"]!=token || !req["id"].is_string(){return;}
            if let Some(id)=req["searchId"].as_str(){
                let mut active=searches.lock().unwrap();
                match req["op"].as_str(){
                    Some("global")=>{active.insert(id.to_owned(),Arc::new(AtomicBool::new(false)));},
                    Some("cancel")=>if let Some(flag)=active.get(id){flag.store(true,Ordering::Relaxed)},
                    _=>()
                }
            }
            // Return to WebKit before GTK starts the dialog's nested event loop.
            let jobs=jobs.clone();
            glib::idle_add_local_once(glib::clone!(@weak window => move || {
                let path=match req["op"].as_str(){
                    Some("folder")=>choose(&window,Selection::Folder).pop(),
                    Some("save")=>choose(&window,Selection::Save(req["name"].as_str().unwrap_or("query.sql"))).pop(),
                    Some("archive")=>download_path(&window,req["name"].as_str().unwrap_or("export.zip")),
                    _=>None
                };
                let _=jobs.send((req,path));
            }));
        }),
    );
}
