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
