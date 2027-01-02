//! The desktop's side of the MCP bridge: dbx-core serves it and this shows the window
//! what it asks for.

use std::path::PathBuf;
use std::sync::Arc;

use dbx_core::mcp_bridge::{start_mcp_bridge, McpBridgeHost};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};

use super::connection::AppState;

pub(crate) use dbx_core::mcp_bridge::{
    clear_mcp_sql_approvals, ensure_mcp_dangerous_write_allowed_by_id, ensure_mcp_mongo_aggregate_allowed_by_id,
    ensure_mcp_mongo_bulk_write_allowed_by_id, ensure_mcp_mongo_filtered_write_allowed_by_id,
    ensure_mcp_read_allowed_by_id, ensure_mcp_write_allowed_by_id,
};

struct Window(AppHandle);

impl McpBridgeHost for Window {
    fn notify(&self, event: &'static str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }

    fn ask(&self, event: &'static str, payload: serde_json::Value) -> Result<(), String> {
        self.0.emit_to("main", event, payload).map_err(|error| error.to_string())
    }

    fn attention(&self) {
        let app_handle = self.0.clone();
        if let Err(error) = self.0.run_on_main_thread(move || {
            let Some(window) = app_handle.get_webview_window("main") else {
                return;
            };
            if window.is_focused().unwrap_or(false) {
                return;
            }
            if let Err(error) = window.request_user_attention(Some(UserAttentionType::Informational)) {
                log::debug!("MCP SQL approval window attention request failed: {error}");
            }
            crate::show_main_window(&app_handle);
        }) {
            log::debug!("MCP SQL approval window could not be brought forward: {error}");
        }
    }
}

pub fn start(app_handle: AppHandle, state: Arc<AppState>, data_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = start_mcp_bridge(Arc::new(Window(app_handle)), state, data_dir).await {
            log::warn!("{error}");
        }
    });
}

#[tauri::command]
pub fn respond_mcp_sql_approval(window: tauri::Window, id: String, decision: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main DBX window can approve MCP SQL.".to_string());
    }
    dbx_core::mcp_bridge::respond_mcp_sql_approval(id, decision)
}
