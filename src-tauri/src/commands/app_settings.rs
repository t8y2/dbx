use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use dbx_core::storage::{
    AppAppearanceSettings, AppAppearanceSettingsPatch, DesktopSettings, McpGlobalPolicy, McpGlobalPolicyState,
    SavedSqlEditorPositionsUpdate,
};
use tauri::{AppHandle, Emitter, Manager, State, Window};

use super::connection::AppState;
use crate::{
    apply_debug_log_level, apply_desktop_settings, clear_startup_probe_after_frontend_ready,
    emit_workspace_close_request, hide_main_window_for_close, is_workspace_window_label, other_workspace_window_labels,
    promoted_build::PromotedBuildState, refresh_native_menus, AppLocaleState, CloseBehaviorState, WindowOwnershipState,
};

const DEVELOPMENT_OPEN_TABS_STATE_KEY: &str = "development_open_tabs";
const DETACHED_TABS_STATE_KEY: &str = "detached_tabs";
static DETACHED_TABS_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static APPROVED_DETACHED_CLOSES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static EDITOR_SETTINGS_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static WORKSPACE_WINDOW_NAMES_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn detached_tabs_lock() -> &'static tokio::sync::Mutex<()> {
    DETACHED_TABS_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn approved_detached_closes() -> &'static Mutex<HashSet<String>> {
    APPROVED_DETACHED_CLOSES.get_or_init(|| Mutex::new(HashSet::new()))
}

pub(crate) fn take_approved_detached_window_close(label: &str) -> bool {
    approved_detached_closes().lock().map(|mut labels| labels.remove(label)).unwrap_or(false)
}

async fn load_detached_tabs_map(state: &AppState) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    Ok(state
        .storage
        .load_open_tabs_state_with_key(DETACHED_TABS_STATE_KEY)
        .await?
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default())
}

fn open_tabs_state_key(debug_build: bool) -> &'static str {
    if debug_build {
        DEVELOPMENT_OPEN_TABS_STATE_KEY
    } else {
        "open_tabs"
    }
}

/// Workspace-window snapshots are namespaced by the backend. `cfg!(debug_assertions)`
/// stays the single source of truth for the dev namespace (shared with
/// `open_tabs_state_key` and the single-instance guard), so a debug build never
/// reads or overwrites the installed app's snapshots. The frontend must not
/// derive this marker from `import.meta.env.DEV`: `tauri build --debug` bundles a
/// production frontend with debug assertions, and the two signals disagree.
fn workspace_window_snapshot_key(window_label: &str) -> String {
    format!("workspace-window:{}{window_label}", if cfg!(debug_assertions) { "development:" } else { "" })
}

/// Workspace records carry their own discriminator so they are never mistaken for
/// legacy single-tab handoffs stored in the same map.
fn is_current_workspace_window_snapshot(value: &serde_json::Value) -> bool {
    if value.get("kind").and_then(|kind| kind.as_str()) != Some("workspace-window") {
        return false;
    }
    let Some(label) = value.get("windowLabel").and_then(|label| label.as_str()) else {
        return false;
    };
    let key = workspace_window_snapshot_key(label);
    value.get("key").and_then(|value_key| value_key.as_str()) == Some(key.as_str())
        && value.get("payload").and_then(|payload| payload.get("tabs")).is_some_and(|tabs| tabs.is_array())
}

fn workspace_window_names_key() -> &'static str {
    if cfg!(debug_assertions) {
        "development_workspace_window_names"
    } else {
        "workspace_window_names"
    }
}

async fn load_workspace_window_names(state: &AppState) -> Result<std::collections::BTreeMap<String, String>, String> {
    state
        .storage
        .load_open_tabs_state_with_key(workspace_window_names_key())
        .await?
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| error.to_string())
        .map(Option::unwrap_or_default)
}

#[tauri::command]
pub async fn list_workspace_window_names(
    state: State<'_, Arc<AppState>>,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    load_workspace_window_names(state.inner()).await
}

#[tauri::command]
pub async fn rename_workspace_window(
    app: AppHandle,
    window: Window,
    state: State<'_, Arc<AppState>>,
    label: String,
    name: String,
) -> Result<(), String> {
    let name = name.trim();
    if name.chars().count() > 48 || name.chars().any(char::is_control) {
        return Err("Invalid workspace window name".into());
    }
    let _guard = WORKSPACE_WINDOW_NAMES_LOCK.lock().await;
    if !is_workspace_window_label(window.label())
        || !is_workspace_window_label(&label)
        || app.get_webview_window(&label).is_none()
    {
        return Err("Workspace window is no longer available".into());
    }
    let mut names = load_workspace_window_names(state.inner()).await?;
    if name.is_empty() {
        names.remove(&label);
    } else {
        names.insert(label.clone(), name.to_string());
    }
    state.storage.save_open_tabs_state_with_key(workspace_window_names_key(), &serde_json::json!(names)).await?;
    let _ = app.emit("dbx:workspace-windows-changed", &label);
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DriverStoreMigrationResult {
    pub driver_store_dir: Option<String>,
    pub plugin_store_dir: Option<String>,
    pub agent_store_dir: Option<String>,
    pub plugins_dir: String,
    pub agents_dir: String,
    pub migrated_plugins: bool,
    pub migrated_agents: bool,
}

// A distributed notification tracks system changes even if the application
// forces an independent appearance. Retain the registration on the main loop.
#[cfg(target_os = "macos")]
pub fn observe_system_appearance(on_change: impl Fn() + Send + Sync + 'static) -> impl Drop {
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2_foundation::{NSDistributedNotificationCenter, NSNotification, NSObjectProtocol, NSString};
    struct Observer(Retained<ProtocolObject<dyn NSObjectProtocol>>);
    impl Drop for Observer {
        fn drop(&mut self) {
            // SAFETY: this is the token returned by the same distributed center.
            unsafe { NSDistributedNotificationCenter::defaultCenter().removeObserver(self.0.as_ref()) }
        }
    }
    let name = NSString::from_str("AppleInterfaceThemeChangedNotification");
    let notify = block2::RcBlock::new(move |_: std::ptr::NonNull<NSNotification>| on_change());
    // SAFETY: no object or queue is supplied. The callback is Send + Sync,
    // retains no notification data, and only signals a fresh preference read.
    Observer(unsafe {
        NSDistributedNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(&name),
            None,
            None,
            &notify,
        )
    })
}

// A forced NSApplication appearance also overrides the WebView media query.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn macos_system_dark_mode() -> bool {
    use objc2_foundation::{NSString, NSUserDefaults};

    NSUserDefaults::standardUserDefaults()
        .stringForKey(&NSString::from_str("AppleInterfaceStyle"))
        .is_some_and(|style| style.to_string().eq_ignore_ascii_case("dark"))
}

#[tauri::command]
pub async fn load_desktop_settings(state: State<'_, Arc<AppState>>) -> Result<DesktopSettings, String> {
    state.storage.load_desktop_settings().await
}

#[tauri::command]
pub async fn save_desktop_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: DesktopSettings,
) -> Result<(), String> {
    state.storage.save_desktop_settings(&settings).await?;
    state.apply_duckdb_worker_process_isolation(settings.duckdb_worker_process_isolation).await;
    apply_debug_log_level(settings.debug_logging_enabled);
    if let Err(err) = apply_desktop_settings(&app, &settings) {
        eprintln!("Failed to apply desktop settings: {err}");
    }
    let _ = app.emit("dbx:desktop-settings-changed", &settings);
    Ok(())
}

#[tauri::command]
pub async fn load_max_agent_turns(state: State<'_, Arc<AppState>>) -> Result<u32, String> {
    state.storage.load_max_agent_turns().await
}

#[tauri::command]
pub async fn load_app_appearance_settings(state: State<'_, Arc<AppState>>) -> Result<AppAppearanceSettings, String> {
    state.storage.load_app_appearance_settings().await
}

#[tauri::command]
pub async fn update_app_appearance_settings(
    state: State<'_, Arc<AppState>>,
    patch: AppAppearanceSettingsPatch,
) -> Result<(), String> {
    state.storage.update_app_appearance_settings(&patch).await
}

#[tauri::command]
pub async fn set_app_locale(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    locale_state: State<'_, AppLocaleState>,
    locale: String,
) -> Result<(), String> {
    locale_state.set(locale);
    let persistence = state
        .storage
        .update_app_appearance_settings(&AppAppearanceSettingsPatch {
            locale: Some(locale_state.get()),
            ..Default::default()
        })
        .await;
    let refresh = refresh_native_menus(&app).map_err(|err| format!("failed to refresh native menus: {err}"));
    persistence?;
    refresh
}

/// Display-only: records the beta build the renderer recognised as promoted,
/// mirroring how `set_app_locale` feeds the native menus. Persisted next to the
/// other app state because the renderer's localStorage is not reliable across
/// macOS restarts and the About panel is built before the webview runs. Must
/// stay callable while the data migration gate is closed, so the panel is right
/// for migration users too.
#[tauri::command]
pub async fn set_promoted_build(
    app: AppHandle,
    promoted_build: State<'_, PromotedBuildState>,
    build_version: String,
) -> Result<(), String> {
    let normalize = dbx_platform::version::normalize_version;
    let build_version = normalize(&build_version);
    // A report about some other build says nothing about this one: the renderer
    // can still hold a marker from before an upgrade. Ignore it rather than
    // overwrite the value seeded from storage.
    if build_version.is_empty() || build_version != normalize(env!("CARGO_PKG_VERSION")) {
        return Ok(());
    }
    if !promoted_build.record(&build_version) {
        return Ok(());
    }
    // `AppState` only exists once setup reaches storage; the renderer may call
    // this while startup is still running (that is why the migration gate lets
    // the command through), and the marker is re-reported on the next launch.
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        if let Err(error) = state.storage.save_promoted_build(&build_version).await {
            log::warn!("[ABOUT] failed to persist the promoted build: {error}");
        }
    }
    // Runs once per process at most: the check above returns early unless the
    // marker actually changed.
    refresh_native_menus(&app).map_err(|err| format!("failed to refresh native menus: {err}"))
}

#[tauri::command]
pub async fn save_max_agent_turns(state: State<'_, Arc<AppState>>, max_agent_turns: u32) -> Result<(), String> {
    state.storage.save_max_agent_turns(max_agent_turns).await
}

#[tauri::command]
pub async fn load_history_retention_limit(state: State<'_, Arc<AppState>>) -> Result<u32, String> {
    state.storage.load_history_retention_limit().await
}

#[tauri::command]
pub async fn save_history_retention_limit(state: State<'_, Arc<AppState>>, limit: u32) -> Result<(), String> {
    state.storage.save_history_retention_limit(limit).await
}

#[tauri::command]
pub async fn load_mcp_history_retention_limit(state: State<'_, Arc<AppState>>) -> Result<u32, String> {
    state.storage.load_mcp_history_retention_limit().await
}

#[tauri::command]
pub async fn save_mcp_history_retention_limit(state: State<'_, Arc<AppState>>, limit: u32) -> Result<(), String> {
    state.storage.save_mcp_history_retention_limit(limit).await
}

#[tauri::command]
pub async fn load_max_retries(state: State<'_, Arc<AppState>>) -> Result<u32, String> {
    state.storage.load_max_retries().await
}

#[tauri::command]
pub async fn save_max_retries(state: State<'_, Arc<AppState>>, max_retries: u32) -> Result<(), String> {
    state.storage.save_max_retries(max_retries).await
}

#[tauri::command]
pub async fn complete_app_close(
    app: AppHandle,
    window: Window,
    action: String,
    quit_request_id: Option<String>,
    disconnect_connection_ids: Option<Vec<String>>,
) -> Result<Option<crate::workspace_session::QuitDisconnectPlan>, String> {
    use crate::workspace_session::QuitStep;

    match action.as_str() {
        "quit" => {
            let labels = crate::workspace_session::quit_window_labels(&app);
            let next = app.state::<crate::workspace_session::WorkspaceSessionState>().approve(
                window.label(),
                quit_request_id.as_deref(),
                &labels,
                disconnect_connection_ids.unwrap_or_default(),
            )?;
            match next {
                QuitStep::Ask(id, label) => {
                    crate::workspace_session::send_quit_request(&app, &id, &label);
                    return Ok(None);
                }
                QuitStep::Disconnect(plan) => return Ok(Some(plan)),
                QuitStep::Exit => {}
            }
            if let Some(state) = app.try_state::<CloseBehaviorState>() {
                state.allow_next_exit();
            }
            #[cfg(target_os = "macos")]
            {
                // Take the whole app off-screen first so WKWebView teardown during
                // process exit cannot flash the window red on macOS 12. `AppHandle::hide`
                // is macOS-only, so this block is compiled per-platform.
                // Hiding can blank the frame, and the window-state plugin saves
                // at exit; keep the geometry `request_app_close` captured while
                // the window was still visible (issue #13168).
                crate::window_state_guard::remember_main_window_geometry(&app);
                let _ = window.hide();
                let _ = app.hide();
                tokio::time::sleep(std::time::Duration::from_millis(crate::EXIT_HIDE_GRACE_MS)).await;
            }
            app.exit(0);
        }
        "hide" => {
            hide_main_window_for_close(&app, &window);
        }
        _ => return Err(format!("unsupported close action: {action}")),
    }
    Ok(None)
}

#[tauri::command]
pub fn cancel_app_quit(app: AppHandle, quit_request_id: Option<String>) -> Result<(), String> {
    if app.state::<crate::workspace_session::WorkspaceSessionState>().cancel(quit_request_id.as_deref()) {
        let _ = app.emit("dbx-app-quit-cancelled", ());
    }
    Ok(())
}

#[tauri::command]
pub fn mark_frontend_ready(app: AppHandle, window: Window) -> Result<(), String> {
    app.state::<crate::workspace_session::WorkspaceSessionState>().set_ready(window.label(), true);
    let state =
        app.try_state::<CloseBehaviorState>().ok_or_else(|| "close behavior state is unavailable".to_string())?;
    state.set_frontend_ready(true);
    clear_startup_probe_after_frontend_ready(&app);
    if let Some(id) = app.state::<crate::workspace_session::WorkspaceSessionState>().pending_for(window.label()) {
        crate::workspace_session::send_quit_request(&app, &id, window.label());
    }
    Ok(())
}

#[tauri::command]
pub async fn request_app_close_from_window_controls(app: AppHandle, window: Window) -> Result<(), String> {
    let target = if other_workspace_window_labels(&app, window.label()).is_empty() { "settings" } else { "window" };
    emit_workspace_close_request(&window, target);
    Ok(())
}

#[tauri::command]
pub async fn complete_window_close(app: AppHandle, window: Window) -> Result<(), String> {
    let remaining_labels = other_workspace_window_labels(&app, window.label());
    if remaining_labels.is_empty() {
        return Err("last workspace window must use the app close flow".to_string());
    }
    if let Some(state) = app.try_state::<WindowOwnershipState>() {
        if let Some(next_primary) = state.complete_close(window.label(), &remaining_labels) {
            log::info!("[WINDOW] logical primary transferred: {} -> {}", window.label(), next_primary);
        }
    }
    // `close` emits CloseRequested again. The close has already been confirmed
    // by this window's frontend, so destroy it without re-entering that flow.
    window.destroy().map_err(|err| format!("failed to close workspace window: {err}"))?;
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        let _guard = detached_tabs_lock().lock().await;
        let mut tabs = load_detached_tabs_map(state.inner()).await?;
        tabs.remove(&workspace_window_snapshot_key(window.label()));
        state.storage.save_open_tabs_state_with_key(DETACHED_TABS_STATE_KEY, &serde_json::Value::Object(tabs)).await?;
        if window.label() == "main" {
            state
                .storage
                .save_open_tabs_state_with_key(
                    open_tabs_state_key(cfg!(debug_assertions)),
                    &serde_json::json!({ "tabs": [], "activeTabId": null }),
                )
                .await?;
        }
    }
    if window.label() != "main" {
        if let Some(state) = app.try_state::<Arc<AppState>>() {
            let _guard = WORKSPACE_WINDOW_NAMES_LOCK.lock().await;
            let mut names = load_workspace_window_names(state.inner()).await?;
            if names.remove(window.label()).is_some() {
                state
                    .storage
                    .save_open_tabs_state_with_key(workspace_window_names_key(), &serde_json::json!(names))
                    .await?;
            }
        }
        log::info!("[WINDOW] child workspace window destroyed: {}", window.label());
    }
    Ok(())
}

#[tauri::command]
pub async fn load_pinned_tree_node_ids(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    state.storage.load_pinned_tree_node_ids().await
}

#[tauri::command]
pub async fn save_pinned_tree_node_ids(state: State<'_, Arc<AppState>>, ids: Vec<String>) -> Result<(), String> {
    state.storage.save_pinned_tree_node_ids(&ids).await
}

#[tauri::command]
pub async fn load_mcp_global_policy(state: State<'_, Arc<AppState>>) -> Result<McpGlobalPolicyState, String> {
    state.storage.load_mcp_global_policy().await
}

#[tauri::command]
pub fn load_mcp_tool_catalog() -> dbx_core::mcp_catalog::McpToolCatalog {
    dbx_mcp::DbxMcpServer::tool_catalog()
}

/// Plugin cards of the MCP capability tab (probes plugin sidecars).
#[tauri::command]
pub async fn list_plugin_mcp_views(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<dbx_core::plugin_mcp::PluginMcpView>, String> {
    dbx_core::plugin_mcp::list_plugin_views(state.inner()).await
}

#[tauri::command]
pub async fn load_plugin_mcp_view(
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
) -> Result<dbx_core::plugin_mcp::PluginMcpView, String> {
    dbx_core::plugin_mcp::plugin_view_for(state.inner(), &plugin_id).await
}

#[tauri::command]
pub async fn list_mcp_plugin_scopes(
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
    connection_id: String,
) -> Result<serde_json::Value, String> {
    let manifest = state
        .plugins
        .list_installed()?
        .into_iter()
        .find(|plugin| plugin.manifest.id == plugin_id)
        .ok_or_else(|| format!("Plugin `{plugin_id}` is not installed."))?
        .manifest;
    let method = manifest
        .mcp_contribution()
        .and_then(|mcp| mcp.scope.as_ref())
        .and_then(|scope| scope.list_method.as_deref())
        .ok_or_else(|| "This plugin does not declare a scope list method.".to_string())?;
    let policy = state.storage.load_enforced_mcp_policy().await?.policy();
    let group_paths = match state.storage.load_sidebar_layout().await? {
        Some(layout) => dbx_core::mcp_policy::connection_group_paths(&layout)
            .map_err(|error| format!("MCP_POLICY_UNAVAILABLE: {error}"))?,
        None => std::collections::HashMap::new(),
    };
    let connection = state
        .storage
        .load_connections()
        .await?
        .into_iter()
        .find(|connection| connection.id == connection_id)
        .ok_or_else(|| "CONNECTION_NOT_FOUND: connection is not available.".to_string())?;
    if connection.plugin_id.as_deref() != Some(plugin_id.as_str()) {
        return Err("CONNECTION_OUT_OF_SCOPE: connection is not owned by this plugin.".to_string());
    }
    if !dbx_core::mcp_policy::policy_allows_connection(&policy, group_paths.get(&connection.id), &connection.id) {
        return Err("CONNECTION_OUT_OF_SCOPE: connection is not allowed by DBX MCP settings.".to_string());
    }
    let value = state
        .plugin_host
        .invoke::<serde_json::Value>(
            &plugin_id,
            method,
            serde_json::json!({ "connectionId": connection.id }),
            None,
            Some(std::time::Duration::from_secs(8)),
        )
        .await?;
    let values: Vec<String> = serde_json::from_value(
        value
            .get("values")
            .cloned()
            .ok_or_else(|| "Plugin scope list must return { values: string[] }.".to_string())?,
    )
    .map_err(|_| "Plugin scope list must return { values: string[] }.".to_string())?;
    Ok(serde_json::json!({ "values": values }))
}

#[tauri::command]
pub async fn save_plugin_mcp_grant(
    state: State<'_, Arc<AppState>>,
    plugin_id: String,
    grant: dbx_core::storage::PluginMcpGrant,
    approve_current: bool,
) -> Result<dbx_core::plugin_mcp::PluginMcpView, String> {
    dbx_core::plugin_mcp::save_plugin_grant(state.inner(), &plugin_id, grant, approve_current).await
}

#[tauri::command]
pub async fn load_mcp_access_policy(
    state: State<'_, Arc<AppState>>,
) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
    state.storage.load_mcp_access_policy().await
}

#[tauri::command]
pub async fn set_mcp_plugin_scope_rule(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    kind: String,
    value: Option<String>,
    rule: Option<dbx_core::mcp_access::McpAccessRule>,
    sub_scope: Option<dbx_core::mcp_access::McpSubScopeMode>,
) -> Result<dbx_core::mcp_access::McpAccessPolicy, String> {
    let access =
        dbx_core::plugin_mcp::set_scope_rule(&state, &connection_id, &kind, value.as_deref(), rule, sub_scope).await?;
    super::mcp_bridge::clear_mcp_sql_approvals();
    Ok(access)
}

#[tauri::command]
pub async fn reset_invalid_mcp_access_policy(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.storage.reset_invalid_mcp_access_policy().await?;
    super::mcp_bridge::clear_mcp_sql_approvals();
    Ok(())
}

#[tauri::command]
pub async fn save_mcp_global_policy(state: State<'_, Arc<AppState>>, policy: McpGlobalPolicy) -> Result<(), String> {
    state.storage.save_mcp_global_policy(&policy).await?;
    super::mcp_bridge::clear_mcp_sql_approvals();
    Ok(())
}

#[tauri::command]
pub async fn load_startup_ssh_forward_ids(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, String> {
    state.storage.load_startup_ssh_forward_ids().await
}

#[tauri::command]
pub async fn set_startup_ssh_forward(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    enabled: bool,
) -> Result<(), String> {
    state.storage.set_startup_ssh_forward(&connection_id, enabled).await
}

#[tauri::command]
pub async fn load_editor_settings(state: State<'_, Arc<AppState>>) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_editor_settings().await
}

#[tauri::command]
pub async fn save_editor_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: serde_json::Value,
    patch: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let _guard = EDITOR_SETTINGS_LOCK.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let settings = if let Some(serde_json::Value::Object(patch)) = patch {
        let mut current = state
            .storage
            .load_editor_settings()
            .await?
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_else(|| settings.as_object().cloned().unwrap_or_default());
        current.extend(patch);
        serde_json::Value::Object(current)
    } else {
        settings
    };
    state.storage.save_editor_settings(&settings).await?;
    let _ = app.emit("dbx:editor-settings-changed", &settings);
    Ok(settings)
}

const GLOBAL_SEARCH_SETTINGS_FILE: &str = "global-search-settings.json";

#[tauri::command]
pub async fn load_global_search_settings(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    let default_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let data_dir = crate::data_dir::resolve_data_dir_with_mode(default_data_dir).data_dir;
    let path = data_dir.join(GLOBAL_SEARCH_SETTINGS_FILE);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("Failed to parse {}: {e}", path.display()))
}

#[tauri::command]
pub async fn save_global_search_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let default_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let data_dir = crate::data_dir::resolve_data_dir_with_mode(default_data_dir).data_dir;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("Failed to create {}: {e}", data_dir.display()))?;
    let path = data_dir.join(GLOBAL_SEARCH_SETTINGS_FILE);
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, bytes).map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

#[tauri::command]
pub async fn load_open_tabs_state(state: State<'_, Arc<AppState>>) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_open_tabs_state_with_key(open_tabs_state_key(cfg!(debug_assertions))).await
}

#[tauri::command]
pub async fn save_open_tabs_state(state: State<'_, Arc<AppState>>, payload: serde_json::Value) -> Result<(), String> {
    state.storage.save_open_tabs_state_with_key(open_tabs_state_key(cfg!(debug_assertions)), &payload).await
}

#[tauri::command]
pub async fn save_detached_tab_handoff(
    app: AppHandle,
    window: Window,
    state: State<'_, Arc<AppState>>,
    tab_id: String,
    handoff: serde_json::Value,
) -> Result<(), String> {
    let _guard = detached_tabs_lock().lock().await;
    if tab_id.starts_with("workspace-window:")
        && (tab_id != workspace_window_snapshot_key(window.label()) || app.get_webview_window(window.label()).is_none())
    {
        return Err("Workspace snapshot does not belong to a live caller window".to_string());
    }
    let mut tabs = load_detached_tabs_map(state.inner()).await?;
    tabs.insert(tab_id, handoff);
    state.storage.save_open_tabs_state_with_key(DETACHED_TABS_STATE_KEY, &serde_json::Value::Object(tabs)).await
}

#[tauri::command]
pub async fn load_detached_tab_handoff(
    state: State<'_, Arc<AppState>>,
    tab_id: String,
) -> Result<Option<serde_json::Value>, String> {
    let _guard = detached_tabs_lock().lock().await;
    Ok(load_detached_tabs_map(state.inner()).await?.remove(&tab_id))
}

#[tauri::command]
pub async fn list_detached_tab_handoffs(state: State<'_, Arc<AppState>>) -> Result<Vec<serde_json::Value>, String> {
    let _guard = detached_tabs_lock().lock().await;
    Ok(load_detached_tabs_map(state.inner()).await?.into_values().collect())
}

#[tauri::command]
pub async fn delete_detached_tab_handoff(state: State<'_, Arc<AppState>>, tab_id: String) -> Result<(), String> {
    let _guard = detached_tabs_lock().lock().await;
    let mut tabs = load_detached_tabs_map(state.inner()).await?;
    tabs.remove(&tab_id);
    state.storage.save_open_tabs_state_with_key(DETACHED_TABS_STATE_KEY, &serde_json::Value::Object(tabs)).await
}

/// Persist this window's workspace snapshot under the backend-owned namespace.
/// The frontend sends only the payload and geometry; the key is derived from the
/// caller window and the build namespace, so it can never drift from the cleanup
/// path in `complete_window_close`.
#[tauri::command]
pub async fn save_workspace_window_snapshot(
    app: AppHandle,
    window: Window,
    state: State<'_, Arc<AppState>>,
    payload: serde_json::Value,
    position: Option<serde_json::Value>,
    size: Option<serde_json::Value>,
    maximized: Option<bool>,
) -> Result<(), String> {
    let _guard = detached_tabs_lock().lock().await;
    if app.get_webview_window(window.label()).is_none() {
        return Err("Workspace snapshot does not belong to a live caller window".to_string());
    }
    let key = workspace_window_snapshot_key(window.label());
    let snapshot = serde_json::json!({
        "kind": "workspace-window",
        "key": key,
        "windowLabel": window.label(),
        "payload": payload,
        "position": position,
        "size": size,
        "maximized": maximized,
    });
    let mut tabs = load_detached_tabs_map(state.inner()).await?;
    tabs.insert(key, snapshot);
    state.storage.save_open_tabs_state_with_key(DETACHED_TABS_STATE_KEY, &serde_json::Value::Object(tabs)).await
}

#[tauri::command]
pub async fn load_workspace_window_snapshot(
    state: State<'_, Arc<AppState>>,
    window: Window,
) -> Result<Option<serde_json::Value>, String> {
    let key = workspace_window_snapshot_key(window.label());
    let _guard = detached_tabs_lock().lock().await;
    let record = load_detached_tabs_map(state.inner()).await?.remove(&key);
    Ok(record
        .filter(|value| value.get("kind").and_then(|kind| kind.as_str()) == Some("workspace-window"))
        .and_then(|value| value.get("payload").cloned()))
}

#[tauri::command]
pub async fn list_workspace_window_snapshots(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<serde_json::Value>, String> {
    let _guard = detached_tabs_lock().lock().await;
    Ok(load_detached_tabs_map(state.inner())
        .await?
        .into_values()
        .filter(is_current_workspace_window_snapshot)
        .collect())
}

#[tauri::command]
pub fn approve_detached_window_close(window: Window) -> Result<(), String> {
    if !window.label().starts_with("detached-tab-") {
        return Err("current window is not a detached tab window".to_string());
    }
    approved_detached_closes()
        .lock()
        .map_err(|_| "detached window close state is unavailable".to_string())?
        .insert(window.label().to_string());
    Ok(())
}

#[tauri::command]
pub async fn load_saved_sql_editor_positions(
    state: State<'_, Arc<AppState>>,
) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_saved_sql_editor_positions().await
}

fn sql_bookmark_document_key(document_key: &str) -> String {
    if cfg!(debug_assertions) {
        format!("development:{document_key}")
    } else {
        document_key.to_string()
    }
}

#[tauri::command]
pub async fn load_sql_document_bookmarks(
    state: State<'_, Arc<AppState>>,
    document_key: String,
) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_sql_document_bookmarks(&sql_bookmark_document_key(&document_key)).await
}

#[tauri::command]
pub async fn save_sql_document_bookmarks(
    state: State<'_, Arc<AppState>>,
    document_key: String,
    bookmarks: serde_json::Value,
) -> Result<(), String> {
    state.storage.save_sql_document_bookmarks(&sql_bookmark_document_key(&document_key), &bookmarks).await
}

#[tauri::command]
pub async fn save_saved_sql_editor_positions(
    state: State<'_, Arc<AppState>>,
    update: SavedSqlEditorPositionsUpdate,
) -> Result<(), String> {
    state.storage.save_saved_sql_editor_positions(update).await
}

#[tauri::command]
pub async fn load_transfer_task_library(state: State<'_, Arc<AppState>>) -> Result<Option<serde_json::Value>, String> {
    state.storage.load_transfer_task_library().await
}

#[tauri::command]
pub async fn save_transfer_task_library(
    state: State<'_, Arc<AppState>>,
    library: serde_json::Value,
) -> Result<(), String> {
    state.storage.save_transfer_task_library(&library).await
}

async fn frontend_log_task<T: Send + 'static>(
    state: State<'_, Arc<AppState>>,
    task: impl FnOnce(&Path) -> std::io::Result<T> + Send + 'static,
) -> Result<T, String> {
    let dir = state.storage.data_dir().join("logs");
    tauri::async_runtime::spawn_blocking(move || task(&dir))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn append_frontend_debug_logs(state: State<'_, Arc<AppState>>, batch: String) -> Result<(), String> {
    frontend_log_task(state, move |dir| crate::frontend_logs::append(dir, &batch)).await
}

#[tauri::command]
pub async fn export_frontend_debug_logs(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    header: String,
    footer: String,
) -> Result<bool, String> {
    use std::io::Write;
    use tauri_plugin_dialog::DialogExt;
    let dir = state.storage.data_dir().join("logs");
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let Some(destination) = app
            .dialog()
            .file()
            .set_file_name(format!("dbx-debug-log-{}.txt", chrono::Local::now().format("%Y%m%d-%H%M%S")))
            .add_filter("Text", &["txt", "log"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = destination.into_path().map_err(|e| e.to_string())?;
        let parent = path.parent().ok_or("Invalid export directory")?;
        let mut output = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        writeln!(output, "{header}").map_err(|e| e.to_string())?;
        crate::frontend_logs::export(&dir, &mut output).map_err(|e| e.to_string())?;
        output.write_all(footer.as_bytes()).map_err(|e| e.to_string())?;
        output.persist(path).map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_frontend_debug_logs(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    frontend_log_task(state, crate::frontend_logs::read).await
}

#[tauri::command]
pub async fn clear_frontend_debug_logs(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    frontend_log_task(state, crate::frontend_logs::clear).await
}

#[tauri::command]
pub async fn load_native_debug_logs(app: AppHandle) -> Result<String, String> {
    let log_dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || load_native_debug_logs_from_dir(log_dir))
        .await
        .map_err(|err| err.to_string())?
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DriverStorePathInfo {
    pub driver_store_dir: Option<String>,
    pub plugin_store_dir: Option<String>,
    pub agent_store_dir: Option<String>,
    pub plugins_dir: String,
    pub agents_dir: String,
}

#[tauri::command]
pub async fn get_driver_store_path(state: State<'_, Arc<AppState>>) -> Result<DriverStorePathInfo, String> {
    let settings = state.storage.load_desktop_settings().await.unwrap_or_default();
    Ok(DriverStorePathInfo {
        driver_store_dir: settings.driver_store_dir,
        plugin_store_dir: settings.plugin_store_dir,
        agent_store_dir: settings.agent_store_dir,
        plugins_dir: state.plugins.root_dir().to_string_lossy().to_string(),
        agents_dir: state.agent_manager.base_dir().to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub async fn set_driver_store_dir(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    new_dir: Option<String>,
) -> Result<DriverStoreMigrationResult, String> {
    let new_dir = normalize_store_dir(new_dir);
    let current_plugins_dir = state.plugins.root_dir().to_path_buf();
    let current_agents_dir = state.agent_manager.base_dir().clone();
    let (target_plugins_dir, target_agents_dir) = match new_dir.as_ref() {
        Some(dir) => {
            let driver_base = PathBuf::from(dir);
            (driver_base.join("plugins"), driver_base.join("agents"))
        }
        None => default_store_dirs(&app)?,
    };

    state.agent_manager.stop_daemons().await;
    let migrated_plugins = migrate_store_directory(&current_plugins_dir, &target_plugins_dir)?;
    let migrated_agents = migrate_store_directory(&current_agents_dir, &target_agents_dir)?;

    let mut settings = state.storage.load_desktop_settings().await.unwrap_or_default();
    settings.driver_store_dir = new_dir.clone();
    settings.plugin_store_dir = None;
    settings.agent_store_dir = None;
    state.storage.save_desktop_settings(&settings).await?;

    Ok(driver_store_migration_result(
        settings,
        &target_plugins_dir,
        &target_agents_dir,
        migrated_plugins,
        migrated_agents,
    ))
}

#[tauri::command]
pub async fn set_plugin_store_dir(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    new_dir: Option<String>,
) -> Result<DriverStoreMigrationResult, String> {
    let new_dir = normalize_store_dir(new_dir);
    let current_plugins_dir = state.plugins.root_dir().to_path_buf();
    let current_agents_dir = state.agent_manager.base_dir().clone();
    let target_plugins_dir = match new_dir.as_ref() {
        Some(dir) => PathBuf::from(dir),
        None => default_plugin_store_dir(&app)?,
    };

    let migrated_plugins = migrate_store_directory(&current_plugins_dir, &target_plugins_dir)?;

    let mut settings = state.storage.load_desktop_settings().await.unwrap_or_default();
    convert_legacy_driver_store(&mut settings, &current_plugins_dir, &current_agents_dir);
    settings.plugin_store_dir = new_dir;
    state.storage.save_desktop_settings(&settings).await?;

    Ok(driver_store_migration_result(settings, &target_plugins_dir, &current_agents_dir, migrated_plugins, false))
}

#[tauri::command]
pub async fn set_agent_store_dir(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    new_dir: Option<String>,
) -> Result<DriverStoreMigrationResult, String> {
    let new_dir = normalize_store_dir(new_dir);
    let current_plugins_dir = state.plugins.root_dir().to_path_buf();
    let current_agents_dir = state.agent_manager.base_dir().clone();
    let target_agents_dir = match new_dir.as_ref() {
        Some(dir) => PathBuf::from(dir),
        None => default_agent_store_dir(&app)?,
    };

    state.agent_manager.stop_daemons().await;
    let migrated_agents = migrate_store_directory(&current_agents_dir, &target_agents_dir)?;

    let mut settings = state.storage.load_desktop_settings().await.unwrap_or_default();
    convert_legacy_driver_store(&mut settings, &current_plugins_dir, &current_agents_dir);
    settings.agent_store_dir = new_dir;
    state.storage.save_desktop_settings(&settings).await?;

    Ok(driver_store_migration_result(settings, &current_plugins_dir, &target_agents_dir, false, migrated_agents))
}

fn normalize_store_dir(dir: Option<String>) -> Option<String> {
    dir.and_then(|value| {
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn default_store_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    Ok((default_plugin_store_dir(app)?, default_agent_store_dir(app)?))
}

fn default_plugin_store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let default_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(crate::data_dir::resolve_data_dir_with_mode(default_data_dir).data_dir.join("plugins"))
}

fn default_agent_store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let default_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let data_dir_resolution = crate::data_dir::resolve_data_dir_with_mode(default_data_dir);
    Ok(if data_dir_resolution.uses_custom_data_dir() {
        data_dir_resolution.data_dir.join("agents")
    } else {
        dbx_core::connection::default_agent_dir()
    })
}

pub(crate) fn resolve_driver_store_dirs_from_settings(
    settings: &DesktopSettings,
    data_dir: &Path,
    default_agent_dir: Option<PathBuf>,
) -> (PathBuf, Option<PathBuf>) {
    let legacy_driver_base =
        settings.driver_store_dir.as_ref().filter(|value| !value.trim().is_empty()).map(PathBuf::from);
    let plugin_dir = settings
        .plugin_store_dir
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| legacy_driver_base.as_ref().map(|base| base.join("plugins")))
        .unwrap_or_else(|| data_dir.join("plugins"));
    let agent_dir = settings
        .agent_store_dir
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| legacy_driver_base.as_ref().map(|base| base.join("agents")))
        .or(default_agent_dir);

    (plugin_dir, agent_dir)
}

fn convert_legacy_driver_store(settings: &mut DesktopSettings, current_plugins_dir: &Path, current_agents_dir: &Path) {
    if settings.driver_store_dir.is_none() {
        return;
    }
    if settings.plugin_store_dir.is_none() {
        settings.plugin_store_dir = Some(current_plugins_dir.to_string_lossy().to_string());
    }
    if settings.agent_store_dir.is_none() {
        settings.agent_store_dir = Some(current_agents_dir.to_string_lossy().to_string());
    }
    settings.driver_store_dir = None;
}

fn driver_store_migration_result(
    settings: DesktopSettings,
    plugins_dir: &Path,
    agents_dir: &Path,
    migrated_plugins: bool,
    migrated_agents: bool,
) -> DriverStoreMigrationResult {
    DriverStoreMigrationResult {
        driver_store_dir: settings.driver_store_dir,
        plugin_store_dir: settings.plugin_store_dir,
        agent_store_dir: settings.agent_store_dir,
        plugins_dir: plugins_dir.to_string_lossy().to_string(),
        agents_dir: agents_dir.to_string_lossy().to_string(),
        migrated_plugins,
        migrated_agents,
    }
}

fn migrate_store_directory(current_dir: &Path, target_dir: &Path) -> Result<bool, String> {
    std::fs::create_dir_all(target_dir)
        .map_err(|e| format!("Failed to create directory {}: {e}", target_dir.display()))?;
    let target_canonical =
        target_dir.canonicalize().map_err(|e| format!("Invalid path {}: {e}", target_dir.display()))?;

    if !current_dir.exists() {
        return Ok(false);
    }

    let current_canonical =
        current_dir.canonicalize().map_err(|e| format!("Invalid path {}: {e}", current_dir.display()))?;
    if current_canonical == target_canonical {
        return Ok(false);
    }
    if target_canonical.starts_with(&current_canonical) {
        return Err(format!(
            "Target directory {} cannot be inside current directory {}",
            target_dir.display(),
            current_dir.display()
        ));
    }
    if target_dir_has_entries(target_dir)? {
        return Err(format!(
            "Target directory {} is not empty. Please choose an empty directory or remove the existing data first.",
            target_dir.display()
        ));
    }

    migrate_directory(current_dir, target_dir)?;
    verify_migration(current_dir, target_dir)?;
    if let Err(err) = std::fs::remove_dir_all(current_dir) {
        log::warn!("Failed to remove old driver store dir {}: {err}", current_dir.display());
    }
    Ok(true)
}

fn target_dir_has_entries(dir: &Path) -> Result<bool, String> {
    let mut entries = std::fs::read_dir(dir).map_err(|e| format!("Failed to read {}: {e}", dir.display()))?;
    Ok(entries.next().transpose().map_err(|e| e.to_string())?.is_some())
}

/// Recursively copy a directory to a new location.
fn migrate_directory(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create {}: {e}", dst.display()))?;
    copy_dir_recursive(src, dst)
}

fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create {}: {e}", dst.display()))?;
    for entry in std::fs::read_dir(src).map_err(|e| format!("Failed to read {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("Failed to copy {} to {}: {e}", src_path.display(), dst_path.display()))?;
        }
    }
    Ok(())
}

/// Verify that the migrated directory has the same file count and total size.
fn verify_migration(src: &Path, dst: &Path) -> Result<(), String> {
    let src_info = count_files_recursive(src)?;
    let dst_info = count_files_recursive(dst)?;
    if src_info.count != dst_info.count || src_info.total_size != dst_info.total_size {
        // Rollback: remove the incomplete destination
        let _ = std::fs::remove_dir_all(dst);
        return Err(format!(
            "Migration verification failed: source had {} files ({} bytes), destination has {} files ({} bytes)",
            src_info.count, src_info.total_size, dst_info.count, dst_info.total_size
        ));
    }
    Ok(())
}

struct DirStats {
    count: usize,
    total_size: u64,
}

fn count_files_recursive(dir: &std::path::Path) -> Result<DirStats, String> {
    let mut count = 0usize;
    let mut total_size = 0u64;
    fn walk(dir: &std::path::Path, count: &mut usize, total_size: &mut u64) -> Result<(), String> {
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.is_dir() {
                walk(&path, count, total_size)?;
            } else {
                *count += 1;
                *total_size += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
        Ok(())
    }
    walk(dir, &mut count, &mut total_size)?;
    Ok(DirStats { count, total_size })
}

fn load_native_debug_logs_from_dir(log_dir: PathBuf) -> Result<String, String> {
    const MAX_FILES: usize = 6;
    const MAX_FILE_BYTES: u64 = 512 * 1024;
    if !log_dir.exists() {
        return Ok(format!("Native log dir does not exist yet: {}", log_dir.display()));
    }
    let mut files = std::fs::read_dir(&log_dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let path = entry.path();
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            let modified = metadata.modified().ok()?;
            Some((path, modified, metadata.len()))
        })
        .collect::<Vec<_>>();
    files.sort_by_key(|(_, modified, _)| *modified);
    files.reverse();

    let mut output = String::new();
    output.push_str(&format!("Native log dir: {}\n", log_dir.display()));
    for (path, _, len) in files.into_iter().take(MAX_FILES) {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("unknown");
        output.push_str(&format!("\n===== {name} =====\n"));
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        let start = if len > MAX_FILE_BYTES { bytes.len().saturating_sub(MAX_FILE_BYTES as usize) } else { 0 };
        if start > 0 {
            output.push_str("[truncated to last 512 KiB]\n");
        }
        output.push_str(&String::from_utf8_lossy(&bytes[start..]));
        output.push('\n');
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::{
        driver_store_migration_result, is_current_workspace_window_snapshot, open_tabs_state_key,
        resolve_driver_store_dirs_from_settings, workspace_window_snapshot_key, DesktopSettings,
        DEVELOPMENT_OPEN_TABS_STATE_KEY,
    };
    use std::path::PathBuf;

    #[test]
    fn plugin_store_result_uses_selected_directory_without_agent_prefix() {
        let settings = DesktopSettings {
            plugin_store_dir: Some(path("D:/develop/DBX")),
            agent_store_dir: Some(path("D:/develop/DBX/agents")),
            ..Default::default()
        };
        let plugins_dir = PathBuf::from(path("D:/develop/DBX"));
        let agents_dir = PathBuf::from(path("D:/develop/DBX/agents"));

        let result = driver_store_migration_result(settings, &plugins_dir, &agents_dir, true, false);

        assert_eq!(result.plugin_store_dir.as_deref(), Some(path("D:/develop/DBX").as_str()));
        assert_eq!(result.plugins_dir, path("D:/develop/DBX"));
        assert_eq!(result.agents_dir, path("D:/develop/DBX/agents"));
        assert!(!result.plugins_dir.contains(&path("agents/com.dbx.app/plugins")));
    }

    #[test]
    fn legacy_driver_store_result_keeps_plugins_and_agents_as_siblings() {
        let settings = DesktopSettings { driver_store_dir: Some(path("D:/develop/DBX")), ..Default::default() };
        let plugins_dir = PathBuf::from(path("D:/develop/DBX/plugins"));
        let agents_dir = PathBuf::from(path("D:/develop/DBX/agents"));

        let result = driver_store_migration_result(settings, &plugins_dir, &agents_dir, true, true);

        assert_eq!(result.driver_store_dir.as_deref(), Some(path("D:/develop/DBX").as_str()));
        assert_eq!(result.plugins_dir, path("D:/develop/DBX/plugins"));
        assert_eq!(result.agents_dir, path("D:/develop/DBX/agents"));
    }

    #[test]
    fn resolves_separate_plugin_store_dir_as_exact_selected_dir() {
        let settings = DesktopSettings {
            driver_store_dir: Some(path("D:/legacy-base")),
            plugin_store_dir: Some(path("D:/develop/DBX")),
            agent_store_dir: Some(path("D:/develop/DBX/agents")),
            ..Default::default()
        };

        let (plugins_dir, agents_dir) = resolve_driver_store_dirs_from_settings(
            &settings,
            &PathBuf::from(path("C:/Users/lenovo/AppData/Roaming/com.dbx.app")),
            Some(PathBuf::from(path("C:/Users/lenovo/.dbx/agents"))),
        );

        assert_eq!(plugins_dir, PathBuf::from(path("D:/develop/DBX")));
        assert_eq!(agents_dir, Some(PathBuf::from(path("D:/develop/DBX/agents"))));
    }

    #[test]
    fn resolves_legacy_driver_store_dir_to_sibling_plugins_and_agents() {
        let settings = DesktopSettings { driver_store_dir: Some(path("D:/develop/DBX")), ..Default::default() };

        let (plugins_dir, agents_dir) = resolve_driver_store_dirs_from_settings(
            &settings,
            &PathBuf::from(path("C:/Users/lenovo/AppData/Roaming/com.dbx.app")),
            Some(PathBuf::from(path("C:/Users/lenovo/.dbx/agents"))),
        );

        assert_eq!(plugins_dir, PathBuf::from(path("D:/develop/DBX/plugins")));
        assert_eq!(agents_dir, Some(PathBuf::from(path("D:/develop/DBX/agents"))));
    }

    #[test]
    fn isolates_open_tabs_for_development_builds() {
        assert_eq!(open_tabs_state_key(true), DEVELOPMENT_OPEN_TABS_STATE_KEY);
        assert_eq!(open_tabs_state_key(false), "open_tabs");
    }

    #[test]
    fn workspace_snapshot_key_uses_debug_namespace() {
        let prefix = if cfg!(debug_assertions) { "workspace-window:development:" } else { "workspace-window:" };
        assert_eq!(workspace_window_snapshot_key("main"), format!("{prefix}main"));
        assert_eq!(workspace_window_snapshot_key("dbx-tab-1"), format!("{prefix}dbx-tab-1"));
    }

    #[test]
    fn workspace_snapshot_filter_rejects_legacy_and_foreign_namespace_records() {
        let key = workspace_window_snapshot_key("dbx-tab-1");
        let current = serde_json::json!({
            "kind": "workspace-window",
            "key": key,
            "windowLabel": "dbx-tab-1",
            "payload": { "tabs": [] },
        });
        assert!(is_current_workspace_window_snapshot(&current));

        let foreign_prefix = if cfg!(debug_assertions) { "workspace-window:" } else { "workspace-window:development:" };
        let foreign = serde_json::json!({
            "kind": "workspace-window",
            "key": format!("{foreign_prefix}dbx-tab-1"),
            "windowLabel": "dbx-tab-1",
            "payload": { "tabs": [] },
        });
        assert!(!is_current_workspace_window_snapshot(&foreign));

        let legacy = serde_json::json!({ "tabId": "dbx-tab-window-transfer:1" });
        assert!(!is_current_workspace_window_snapshot(&legacy));
    }

    fn path(value: &str) -> String {
        value.replace('/', std::path::MAIN_SEPARATOR_STR)
    }
}
