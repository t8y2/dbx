//! The pages of plugins. What belongs to DBX's window is done by the application; this has
//! the document, the files beside it and what a page may ask of the core.

use std::time::Duration;

use base64::Engine;
use dbx_core::query::plugin_data::query_plugin_data;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::ai_context;
use crate::plugins::PluginId;
use crate::session::Session;

const LONGEST_CALL: u64 = 120_000;

#[derive(Deserialize)]
pub(crate) struct PageOf {
    plugin: String,
    /// The address of the directory with its files.
    base: String,
    /// The same as the page has it, which is another on Windows.
    address: String,
    theme: Value,
}

#[derive(Serialize)]
pub(crate) struct Page {
    /// Where the document is among the files.
    entry: String,
    html: String,
}

#[derive(Deserialize)]
pub(crate) struct FileOf {
    plugin: String,
    path: String,
}

#[derive(Serialize)]
pub(crate) struct PageFile {
    mime: String,
    /// In base64.
    data: String,
}

/// What a page asks: `dispatch` of pluginHostBridge.ts. The page is not trusted, and so
/// neither are the parameters.
#[derive(Deserialize)]
pub(crate) struct PageRequest {
    plugin: String,
    method: String,
    params: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackendCall {
    method: String,
    #[serde(default)]
    params: Value,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

impl BackendCall {
    fn read(params: Value) -> Result<Self, String> {
        let call: Self = serde_json::from_value(params).map_err(|error| error.to_string())?;
        let fits = |c: char| c.is_ascii_alphanumeric() || "._:/-".contains(c);
        if call.method.len() > 256
            || !call.method.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !call.method.chars().all(fits)
        {
            return Err("backend method is invalid".into());
        }
        Ok(call)
    }
}

impl Session {
    pub(crate) fn plugin_page(&self, wanted: PageOf) -> Result<Page, String> {
        let plugins = &self.state.plugins;
        let html = plugins.read_ui_entry(&wanted.plugin)?;
        let plugin = plugins.find_plugin(&wanted.plugin)?.ok_or("The plugin is no longer installed")?;
        let places = plugin.compatibility.ui_entry.zip(plugin.compatibility.ui_root);
        let entry =
            places.as_ref().and_then(|(entry, root)| entry.strip_prefix(root).ok()).ok_or("The plugin has no page")?;
        let entry = entry.to_string_lossy().replace('\\', "/");
        let directory = entry.rsplit_once('/').map(|(directory, _)| format!("{directory}/")).unwrap_or_default();
        let html = ai_context::plugin_page(json!({
            "html": String::from_utf8_lossy(&html.bytes),
            "permissions": plugin.manifest.permissions,
            "theme": wanted.theme,
            "base": wanted.base + &directory,
            "address": wanted.address + &directory,
        }))?;
        Ok(Page { entry, html })
    }

    pub(crate) fn plugin_file(&self, wanted: FileOf) -> Result<PageFile, String> {
        let file = self.state.plugins.read_ui_asset(&wanted.plugin, &wanted.path)?;
        Ok(PageFile { mime: file.content_type, data: base64::engine::general_purpose::STANDARD.encode(file.bytes) })
    }

    pub(crate) fn plugin_request(&self, asked: PageRequest) -> Result<Value, String> {
        self.run(|state| async move {
            let (plugin, params) = (asked.plugin.as_str(), asked.params);
            match asked.method.as_str() {
                "backend.invoke" => {
                    let call = BackendCall::read(params)?;
                    let patience = call.timeout_ms.map(|wait| Duration::from_millis(wait.clamp(1, LONGEST_CALL)));
                    state.plugin_host.invoke(plugin, &call.method, call.params, None, patience).await
                }
                "backend.notify" => {
                    let call = BackendCall::read(params)?;
                    state.plugin_host.notify(plugin, &call.method, call.params, None).await.map(|()| Value::Null)
                }
                "ui.readAsset" => {
                    let path = params["path"].as_str().unwrap_or_default();
                    let file = state.plugins.read_ui_asset(plugin, path)?;
                    let data = base64::engine::general_purpose::STANDARD.encode(file.bytes);
                    Ok(json!({"contentType": file.content_type, "dataBase64": data, "etag": file.etag}))
                }
                "host.queryData" => {
                    // It looks at the permission and at what the user has granted.
                    let query = serde_json::from_value(params).map_err(|error| error.to_string())?;
                    let rows = query_plugin_data(&state, plugin, query).await?;
                    serde_json::to_value(rows).map_err(|error| error.to_string())
                }
                method => Err(format!("Unsupported plugin host method '{method}'")),
            }
        })
    }

    /// Tells what the program of a plugin reports, until it is cancelled.
    pub(crate) fn plugin_events(&self, plugin: PluginId) -> Result<String, String> {
        self.start(move |state, task| async move {
            let mut events = state.plugin_host.subscribe_events();
            loop {
                let event = tokio::select! {
                    event = events.recv() => event,
                    () = task.cancellation.cancelled() => return Ok(()),
                };
                match event {
                    Ok(event) if event.plugin_id == plugin.id => task.tell(&event),
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return Ok(()),
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::BackendCall;
    use crate::ai_context;

    #[test]
    fn the_name_of_a_backend_method_is_checked() {
        assert!(BackendCall::read(json!({"method": "a/b.c", "timeoutMs": 5})).is_ok());
        for method in ["", "/a", "a b", "a\n"] {
            assert!(BackendCall::read(json!({"method": method})).is_err(), "{method:?}");
        }
    }

    #[test]
    fn a_page_reaches_its_own_files_and_the_declared_origins() {
        let page = |permissions, address| {
            let wanted = json!({"html": "<head></head><p>x</p>", "permissions": permissions, "base": "dbx-plugin://localhost/files/", "address": address,
                "theme": {"appearance": "dark", "tokens": {}}});
            ai_context::plugin_page(wanted).unwrap()
        };
        let plain = page(json!([]), "dbx-plugin://localhost/files/");
        assert!(plain.contains("default-src 'none'; script-src 'unsafe-inline' blob: dbx-plugin:"), "{plain}");
        assert!(plain.contains("style-src 'unsafe-inline' blob: dbx-plugin:") && plain.contains("connect-src 'none'"));
        assert!(
            page(json!(["host.network:https://a.test"]), "dbx-plugin://localhost/files/")
                .contains("connect-src https://a.test;")
        );

        let windows = page(json!([]), "https://x.test/files/");
        assert!(windows.contains("blob: https://x.test; style-src 'unsafe-inline' blob: https://x.test;"), "{windows}");
        assert!(windows.contains(r#"<base href="https://x.test/files/">"#) && !windows.contains("dbx-plugin:"));
    }
}
