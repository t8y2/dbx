//! The pages of plugins. What belongs to DBX's window is done by the application; this has
//! the document, the files beside it and what a page may ask of the core.

use std::time::Duration;

use base64::Engine;
use dbx_core::connection::AppState;
use dbx_core::query::plugin_data::query_plugin_data;
use dbx_core::query::plugin_plan::{explain_estimated_plan, plugin_plan_capabilities};
use dbx_core::schema::plugin_metadata::get_table_metadata;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::ai_context;
use crate::plugin_storage;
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

/// The name of a method or a channel: requireProtocolName.
fn check_name(name: &str) -> Result<(), String> {
    let fits = |c: char| c.is_ascii_alphanumeric() || "._:/-".contains(c);
    if name.len() <= 256 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(fits) {
        Ok(())
    } else {
        Err("backend method is invalid".into())
    }
}

fn text<'a>(params: &'a Value, name: &str) -> &'a str {
    params[name].as_str().unwrap_or_default()
}

fn told(result: Result<impl Serialize, String>) -> Result<Value, String> {
    serde_json::to_value(result?).map_err(|error| error.to_string())
}

fn read<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|error| error.to_string())
}

pub(crate) fn declared(state: &AppState, plugin: &str, permission: &str) -> Result<(), String> {
    let found = state.plugins.find_plugin(plugin)?;
    if found.is_some_and(|plugin| plugin.manifest.permissions.iter().any(|declared| declared == permission)) {
        Ok(())
    } else {
        Err(format!("Plugin has not declared permission '{permission}'"))
    }
}

impl BackendCall {
    fn read(params: Value) -> Result<Self, String> {
        let call: Self = read(params)?;
        check_name(&call.method)?;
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
                    let file = state.plugins.read_ui_asset(plugin, text(&params, "path"))?;
                    let data = base64::engine::general_purpose::STANDARD.encode(file.bytes);
                    Ok(json!({"contentType": file.content_type, "dataBase64": data, "etag": file.etag}))
                }
                "host.queryData" => {
                    // It looks at the permission and at what the user has granted.
                    told(query_plugin_data(&state, plugin, read(params)?).await)
                }
                "host.getTableMetadata" => {
                    declared(&state, plugin, "host.schema:read")?;
                    told(get_table_metadata(&state, read(params)?).await)
                }
                "host.getPlanCapabilities" => {
                    declared(&state, plugin, "host.plans:read")?;
                    told(plugin_plan_capabilities(&state, text(&params, "connectionId")).await)
                }
                "host.explainPlan" => {
                    declared(&state, plugin, "host.plans:read")?;
                    told(explain_estimated_plan(&state, read(params)?).await)
                }
                "host.storageGet" | "host.storageSet" | "host.storageDelete" => {
                    declared(&state, plugin, "host.storage")?;
                    let change = match asked.method.as_str() {
                        "host.storageGet" => None,
                        "host.storageSet" => Some(Some(params["value"].clone())),
                        _ => Some(None),
                    };
                    plugin_storage::access(&state.plugins.plugin_data_dir(plugin), text(&params, "key"), change)
                }
                "backend.sendBinary" => {
                    declared(&state, plugin, "host.binary")?;
                    let channel = text(&params, "channel");
                    check_name(channel)?;
                    let data = base64::engine::general_purpose::STANDARD.decode(text(&params, "dataBase64"));
                    let data = data.map_err(|error| error.to_string())?;
                    state.plugin_host.send_binary(plugin, channel, &data, None).await.map(|()| Value::Null)
                }
                "host.ai.openConversation" => {
                    declared(&state, plugin, "host.ai")?;
                    let found = state.plugins.find_plugin(plugin)?.ok_or("The plugin is no longer installed")?;
                    let of = json!({"id": found.manifest.id, "name": found.manifest.name});
                    ai_context::plugin_opening(json!({"plugin": of, "wanted": params}))
                }
                method => {
                    if method.starts_with("host.ai.") {
                        declared(&state, plugin, "host.ai")?;
                    }
                    let asked = crate::plugin_ai::ask(&state, method, &params).await;
                    asked.unwrap_or_else(|| Err(format!("Unsupported plugin host method '{method}'")))
                }
            }
        })
    }

    /// Tells what the program of a plugin reports, until it is cancelled.
    pub(crate) fn plugin_events(&self, plugin: PluginId) -> Result<String, String> {
        self.start(move |state, task| async move {
            let mut events = state.plugin_host.subscribe_events();
            let mut binary = state.plugin_host.subscribe_binary();
            loop {
                let event = tokio::select! {
                    event = events.recv() => event,
                    bytes = binary.recv() => match bytes {
                        Ok(bytes) if bytes.plugin_id == plugin.id => {
                            let data = base64::engine::general_purpose::STANDARD.encode(&bytes.data);
                            task.tell(&json!({"channel": bytes.channel, "data": data}));
                            continue;
                        }
                        Ok(_) | Err(RecvError::Lagged(_)) => continue,
                        Err(RecvError::Closed) => return Ok(()),
                    },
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
