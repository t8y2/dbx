use x11rb::connection::RequestConnection;

#[tauri::command]
pub async fn get_x11_clipboard_text_limit() -> Result<Option<usize>, String> {
    tauri::async_runtime::spawn_blocking(x11_clipboard_text_limit).await.map_err(|error| error.to_string())
}

fn x11_clipboard_text_limit() -> Option<usize> {
    // Match arboard's backend selection. Ok(false) still supports the regular Wayland clipboard.
    if std::env::var_os("WAYLAND_DISPLAY").is_some() && wl_clipboard_rs::utils::is_primary_selection_supported().is_ok()
    {
        return None;
    }

    let (connection, _) = x11rb::connect(None).ok()?;
    let max_request_bytes = connection.maximum_request_bytes();

    // arboard sends one ChangeProperty per flavor. Its 24-byte header gains
    // a 4-byte length field with BIG-REQUESTS. The remaining capacity is word-aligned.
    let header_bytes = if max_request_bytes > usize::from(u16::MAX) * 4 { 28 } else { 24 };
    Some(max_request_bytes.saturating_sub(header_bytes))
}

#[tauri::command]
pub async fn write_x11_clipboard(app: tauri::AppHandle, text: String, html: Option<String>) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let _ = tx.send(set_gtk_clipboard(&clipboard, text, html));
    })
    .map_err(|error| error.to_string())?;
    rx.await.map_err(|error| error.to_string())
}

// arboard 3.6.1 on X11 advertises the UTF-8 MIME aliases but only answers
// UTF8_STRING requests. Chromium on Wayland can request a MIME alias via
// XWayland. Serve the bytes under the exact target requested (#17720).
fn set_gtk_clipboard(clipboard: &gtk::Clipboard, text: String, html: Option<String>) -> bool {
    use gtk::glib::translate::ToGlibPtr;

    let text = std::rc::Rc::new(text);
    let owner = std::rc::Rc::downgrade(&text);
    let mut targets = ["UTF8_STRING", "text/plain;charset=utf-8", "text/plain;charset=UTF-8", "text/plain"]
        .into_iter()
        .map(|name| gtk::TargetEntry::new(name, gtk::TargetFlags::empty(), 0))
        .collect::<Vec<_>>();
    if html.is_some() {
        targets.push(gtk::TargetEntry::new("text/html", gtk::TargetFlags::empty(), 1));
    }
    let claimed = clipboard.set_with_data(&targets, move |_, selection, info| {
        let payload = if info == 1 { html.as_deref().unwrap_or_default() } else { text.as_str() };
        selection.set(&selection.target(), 8, payload.as_bytes());
    });
    if claimed {
        CURRENT_WRITE.replace(owner);
        // Match arboard's SAVE_TARGETS handoff. GTK resets the hint on ownership
        // changes. gtk-rs 0.18 has no safe wrapper for gtk_clipboard_set_can_store.
        // SAFETY: the clipboard is borrowed on the GTK thread. NULL with zero
        // entries is GTK's documented way to allow storing all offered formats.
        unsafe {
            gtk::ffi::gtk_clipboard_set_can_store(clipboard.to_glib_none().0, std::ptr::null(), 0);
        }
    }
    claimed
}

// GTK shares its clipboard across the process. Only the callback above owns
// this String. Replacing it (even from another GTK widget) drops that owner.
thread_local! {
    static CURRENT_WRITE: std::cell::RefCell<std::rc::Weak<String>> = const { std::cell::RefCell::new(std::rc::Weak::new()) };
}

fn owns_gtk_clipboard(selection: &gtk::gdk::Atom) -> bool {
    // Another process can take the selection just before exit, while GTK's
    // SelectionClear event is still queued. Check the server before saving.
    CURRENT_WRITE.with_borrow(|write| write.strong_count() != 0)
        && gtk::gdk::selection_owner_get(selection)
            .is_some_and(|owner| owner.window_type() != gtk::gdk::WindowType::Foreign)
}

// Tao iterates GTK without gtk_main_quit(), so request the handoff explicitly.
pub(crate) fn store_clipboard_on_exit() {
    if gtk::is_initialized_main_thread() && owns_gtk_clipboard(&gtk::gdk::SELECTION_CLIPBOARD) {
        gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).store();
    }
}

#[cfg(test)]
mod tests {
    use super::{owns_gtk_clipboard, set_gtk_clipboard};
    use gtk::gdk::Atom;

    #[test]
    #[ignore = "requires an X11 display, run under xvfb-run"]
    fn gtk_serves_utf8_for_each_requested_target_with_and_without_html() {
        gtk::init().unwrap();
        let selection = Atom::intern("DBX_TEST_CLIPBOARD");
        let clipboard = gtk::Clipboard::get(&selection);
        assert!(!owns_gtk_clipboard(&selection));
        let text = "SELECT '数据'\nFROM t";
        for html in [Some("<pre>数据</pre>"), None] {
            assert!(set_gtk_clipboard(&clipboard, text.to_owned(), html.map(str::to_owned)));
            assert!(owns_gtk_clipboard(&selection));
            for name in ["UTF8_STRING", "text/plain;charset=utf-8", "text/plain;charset=UTF-8", "text/plain"] {
                let target = Atom::intern(name);
                let response = clipboard.wait_for_contents(&target).unwrap();
                assert!(response.data_type() == target, "wrong response type for {name}");
                assert_eq!(response.data(), text.as_bytes());
            }
            let rich = clipboard.wait_for_contents(&Atom::intern("text/html"));
            assert_eq!(rich.map(|response| response.data()), html.map(|value| value.as_bytes().to_vec()));
        }
        clipboard.set_text("another GTK widget");
        assert!(!owns_gtk_clipboard(&selection));
        assert!(set_gtk_clipboard(&clipboard, String::new(), Some(String::new())));
        assert!(clipboard.wait_for_contents(&Atom::intern("text/plain;charset=utf-8")).unwrap().data().is_empty());
        assert!(clipboard.wait_for_contents(&Atom::intern("text/html")).unwrap().data().is_empty());
        clipboard.clear();
        assert!(!owns_gtk_clipboard(&selection));

        // Lose the selection without pumping the GTK event queue before exit.
        assert!(set_gtk_clipboard(&clipboard, text.to_owned(), None));
        assert!(gtk::gdk::selection_owner_set(None, &selection, 0, false));
        assert!(!owns_gtk_clipboard(&selection));
    }
}
